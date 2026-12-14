//! A2UI v1.0 expression template parser and built-in basic-catalog expression evaluator.

use std::collections::BTreeMap;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use unicode_ident::{is_xid_continue, is_xid_start};

use crate::binding::is_data_binding;
use crate::data_model::DataModel;
use crate::error::CoreError;
use crate::pointer::resolve_data_path;
use crate::schema::is_valid_email;

/// Maximum input scalar length evaluated by `regex()` to guard against pathological inputs.
pub const MAX_REGEX_VALUE_LENGTH: usize = 4096;
/// Maximum pattern scalar length accepted by `regex()`.
pub const MAX_REGEX_PATTERN_LENGTH: usize = 256;

/// Parsed AST node inside an A2UI v1.0 `formatString` template (`${...}`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ExpressionPart {
    Literal(Value),
    Path(String),
    Call {
        name: String,
        args: BTreeMap<String, ExpressionPart>,
    },
}

/// Evaluation context for A2UI v1.0 expressions and basic catalog functions.
pub struct EvalContext<'a> {
    pub data_model: &'a DataModel,
    pub context_path: &'a str,
    pub index: Option<usize>,
}

/// Coerces a resolved JSON value to boolean per A2UI v1.0 `DynamicBoolean` semantics.
#[must_use]
pub fn coerce_dynamic_boolean(value: Option<&Value>) -> bool {
    let Some(v) = value else {
        return false;
    };
    match v {
        Value::Bool(b) => *b,
        Value::String(s) => s.eq_ignore_ascii_case("true"),
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::Object(map) => map.get("valid").and_then(Value::as_bool).unwrap_or(false),
        _ => false,
    }
}

/// Formats an evaluated value for `formatString` interpolation.
#[must_use]
pub fn stringify_interpolated(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// Returns `true` when `value` is a canonical A2UI v1.0 `{"@call": string, ...}` call.
#[must_use]
pub fn is_function_call(value: &Value) -> bool {
    value
        .as_object()
        .and_then(|m| m.get("@call"))
        .is_some_and(Value::is_string)
}

/// Evaluates any A2UI v1.0 `DynamicValue` (`{"@path": ...}`, `{"@call": ...}`, or literal).
pub fn evaluate_dynamic_value(
    value: &Value,
    ctx: &EvalContext<'_>,
) -> Result<Option<Value>, CoreError> {
    if is_data_binding(value) {
        let raw_path = value["@path"].as_str().unwrap_or("");
        let resolved = resolve_data_path(raw_path, ctx.context_path);
        return Ok(ctx.data_model.get(&resolved)?.cloned());
    }
    if let Some(call) = value
        .as_object()
        .filter(|m| m.get("@call").is_some_and(Value::is_string))
    {
        return evaluate_function_call(call, ctx).map(Some);
    }
    Ok(Some(value.clone()))
}

/// Evaluates a canonical A2UI v1.0 `FunctionCall` object (`@index` and basic catalog functions).
pub fn evaluate_function_call(
    call: &Map<String, Value>,
    ctx: &EvalContext<'_>,
) -> Result<Value, CoreError> {
    let name = call
        .get("@call")
        .and_then(Value::as_str)
        .ok_or_else(|| CoreError::expression("", "FunctionCall missing string '@call'"))?;

    let mut evaluated_args: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(args_obj) = call.get("args").and_then(Value::as_object) {
        for (k, v) in args_obj {
            let val = if let Some(arr) = v.as_array() {
                let mut items = Vec::with_capacity(arr.len());
                for item in arr {
                    items.push(evaluate_dynamic_value(item, ctx)?.unwrap_or(Value::Null));
                }
                Value::Array(items)
            } else {
                evaluate_dynamic_value(v, ctx)?.unwrap_or(Value::Null)
            };
            evaluated_args.insert(k.clone(), val);
        }
    }

    invoke_builtin_function(name, &evaluated_args, ctx)
}

/// Invokes a built-in A2UI v1.0 function by name with already-evaluated arguments.
pub fn invoke_builtin_function(
    name: &str,
    args: &BTreeMap<String, Value>,
    ctx: &EvalContext<'_>,
) -> Result<Value, CoreError> {
    match name {
        "@index" => {
            let base = ctx.index.ok_or_else(|| {
                CoreError::expression("", "@index is only available inside a template scope")
            })? as f64;
            let offset = args.get("offset").and_then(Value::as_f64).unwrap_or(0.0);
            let sum = base + offset;
            if sum.fract() == 0.0 && sum >= 0.0 {
                Ok(json!(sum as u64))
            } else {
                Ok(json!(sum))
            }
        }
        "required" => Ok(validate_required(args.get("value"))),
        "regex" => {
            let pattern = args.get("pattern").and_then(Value::as_str).ok_or_else(|| {
                CoreError::expression("", "regex 'pattern' argument must be a string")
            })?;
            validate_regex(args.get("value"), pattern)
        }
        "length" => Ok(validate_length(
            args.get("value"),
            args.get("min").and_then(Value::as_f64),
            args.get("max").and_then(Value::as_f64),
        )),
        "numeric" => Ok(validate_numeric(
            args.get("value"),
            args.get("min").and_then(Value::as_f64),
            args.get("max").and_then(Value::as_f64),
        )),
        "email" => Ok(validate_email(args.get("value"))),
        "formatString" => {
            let tpl = args.get("value").and_then(Value::as_str).unwrap_or("");
            Ok(Value::String(eval_format_string(tpl, ctx)?))
        }
        "formatNumber" => Ok(Value::String(format_number_value(
            args.get("value"),
            args.get("decimals").and_then(Value::as_u64),
            args.get("grouping"),
        ))),
        "formatCurrency" => Ok(Value::String(format_currency_value(
            args.get("value"),
            args.get("currency").and_then(Value::as_str),
            args.get("decimals").and_then(Value::as_u64),
            args.get("grouping"),
        ))),
        "formatDate" => Ok(Value::String(format_date_value(
            args.get("value").and_then(Value::as_str),
            args.get("format").and_then(Value::as_str),
        ))),
        "pluralize" => Ok(Value::String(eval_pluralize(args))),
        "and" => {
            let vals = args
                .get("values")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            Ok(Value::Bool(
                vals.iter().all(|v| coerce_dynamic_boolean(Some(v))),
            ))
        }
        "or" => {
            let vals = args
                .get("values")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            Ok(Value::Bool(
                vals.iter().any(|v| coerce_dynamic_boolean(Some(v))),
            ))
        }
        "not" => Ok(Value::Bool(!coerce_dynamic_boolean(args.get("value")))),
        other => Err(CoreError::expression(
            "",
            format!("Unknown expression function '{other}'"),
        )),
    }
}

fn validate_required(value: Option<&Value>) -> Value {
    let missing = match value {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.is_empty(),
        Some(Value::Array(a)) => a.is_empty(),
        _ => false,
    };
    if missing {
        json!({
            "valid": false,
            "code": "REQUIRED",
            "message": "This field is required.",
            "severity": "error"
        })
    } else {
        json!({ "valid": true })
    }
}

fn validate_regex(value: Option<&Value>, pattern: &str) -> Result<Value, CoreError> {
    if pattern.chars().count() > MAX_REGEX_PATTERN_LENGTH {
        return Err(CoreError::expression(
            "",
            format!("UNSUPPORTED_SYNTAX: regex exceeds {MAX_REGEX_PATTERN_LENGTH} code points"),
        ));
    }
    let re = Regex::new(pattern)
        .map_err(|e| CoreError::expression("", format!("UNSUPPORTED_SYNTAX: {e}")))?;
    let Some(s) = value.and_then(Value::as_str) else {
        return Ok(json!({
            "valid": false,
            "code": "INVALID_FORMAT",
            "message": "Value does not match the required pattern.",
            "severity": "error"
        }));
    };
    if s.chars().count() > MAX_REGEX_VALUE_LENGTH {
        return Ok(json!({ "valid": false }));
    }
    if re.is_match(s) {
        Ok(json!({ "valid": true }))
    } else {
        Ok(json!({
            "valid": false,
            "code": "INVALID_FORMAT",
            "message": "Value does not match the required pattern.",
            "severity": "error"
        }))
    }
}

fn validate_length(value: Option<&Value>, min: Option<f64>, max: Option<f64>) -> Value {
    let len = match value {
        Some(Value::String(s)) => s.chars().count() as f64,
        Some(Value::Array(a)) => a.len() as f64,
        _ => {
            return json!({
                "valid": false,
                "code": "INVALID_LENGTH",
                "message": "Value length is invalid.",
                "severity": "error"
            });
        }
    };
    if let Some(m) = min
        && len < m
    {
        return json!({
            "valid": false,
            "code": "MIN_LENGTH",
            "message": format!("Must be at least {m} characters."),
            "severity": "error"
        });
    }
    if let Some(m) = max
        && len > m
    {
        return json!({
            "valid": false,
            "code": "MAX_LENGTH",
            "message": format!("Must be at most {m} characters."),
            "severity": "error"
        });
    }
    json!({ "valid": true })
}

fn validate_numeric(value: Option<&Value>, min: Option<f64>, max: Option<f64>) -> Value {
    let Some(n) = value.and_then(Value::as_f64).filter(|f| !f.is_nan()) else {
        return json!({
            "valid": false,
            "code": "INVALID_NUMBER",
            "message": "Value must be a number.",
            "severity": "error"
        });
    };
    if let Some(m) = min
        && n < m
    {
        return json!({
            "valid": false,
            "code": "MIN_VALUE",
            "message": format!("Must be at least {m}."),
            "severity": "error"
        });
    }
    if let Some(m) = max
        && n > m
    {
        return json!({
            "valid": false,
            "code": "MAX_VALUE",
            "message": format!("Must be at most {m}."),
            "severity": "error"
        });
    }
    json!({ "valid": true })
}

fn validate_email(value: Option<&Value>) -> Value {
    if value.and_then(Value::as_str).is_some_and(is_valid_email) {
        json!({ "valid": true })
    } else {
        json!({
            "valid": false,
            "code": "INVALID_EMAIL",
            "message": "Please enter a valid email address (e.g. user@example.com).",
            "severity": "error"
        })
    }
}

fn format_decimal(value: f64, decimals: Option<u64>, grouping: bool) -> String {
    let fixed = match decimals {
        Some(d) => format!("{value:.prec$}", prec = d as usize),
        None => value.to_string(),
    };
    if !grouping {
        return fixed;
    }
    let (sign, rest) = match fixed.strip_prefix('-') {
        Some(r) => ("-", r),
        None => ("", fixed.as_str()),
    };
    let (int_part, frac_part) = match rest.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (rest, None),
    };
    let mut grouped = String::with_capacity(int_part.len() + int_part.len() / 3);
    for (idx, ch) in int_part.chars().enumerate() {
        let remaining = int_part.len() - idx;
        if idx > 0 && remaining.is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    match frac_part {
        Some(f) => format!("{sign}{grouped}.{f}"),
        None => format!("{sign}{grouped}"),
    }
}

fn format_number_value(
    value: Option<&Value>,
    decimals: Option<u64>,
    grouping: Option<&Value>,
) -> String {
    let Some(n) = value.and_then(Value::as_f64).filter(|f| f.is_finite()) else {
        return String::new();
    };
    let use_grouping = grouping.is_none_or(|g| coerce_dynamic_boolean(Some(g)));
    format_decimal(n, decimals, use_grouping)
}

fn format_currency_value(
    value: Option<&Value>,
    currency: Option<&str>,
    decimals: Option<u64>,
    grouping: Option<&Value>,
) -> String {
    let Some(n) = value.and_then(Value::as_f64).filter(|f| f.is_finite()) else {
        return String::new();
    };
    let Some(curr) = currency.filter(|c| !c.is_empty()) else {
        return String::new();
    };
    let use_grouping = grouping.is_none_or(|g| coerce_dynamic_boolean(Some(g)));
    let frac = Some(decimals.unwrap_or(2));
    let sign = if n < 0.0 { "-" } else { "" };
    let sym = match curr.to_ascii_uppercase().as_str() {
        "USD" => "$",
        "EUR" => "€",
        "GBP" => "£",
        "JPY" | "CNY" => "¥",
        "HKD" => "HK$",
        other => {
            return format!(
                "{sign}{other} {}",
                format_decimal(n.abs(), frac, use_grouping)
            );
        }
    };
    format!("{sign}{sym}{}", format_decimal(n.abs(), frac, use_grouping))
}

fn format_date_value(iso: Option<&str>, pattern: Option<&str>) -> String {
    let (Some(iso), Some(pattern)) = (iso, pattern) else {
        return String::new();
    };
    if iso.len() < 10 {
        return String::new();
    }
    let Ok(year) = iso[0..4].parse::<u32>() else {
        return String::new();
    };
    let Ok(month) = iso[5..7].parse::<u32>() else {
        return String::new();
    };
    let Ok(day) = iso[8..10].parse::<u32>() else {
        return String::new();
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return String::new();
    }
    let (h24, min, sec) = if iso.len() >= 19 {
        (
            iso[11..13].parse::<u32>().unwrap_or(0),
            iso[14..16].parse::<u32>().unwrap_or(0),
            iso[17..19].parse::<u32>().unwrap_or(0),
        )
    } else {
        (0, 0, 0)
    };
    let h12 = if h24.is_multiple_of(12) { 12 } else { h24 % 12 };

    const MONTH_SHORT: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    const MONTH_LONG: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];

    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\'' {
            if i + 1 < chars.len() && chars[i + 1] == '\'' {
                out.push('\'');
                i += 2;
                continue;
            }
            i += 1;
            while i < chars.len() {
                if chars[i] == '\'' {
                    if i + 1 < chars.len() && chars[i + 1] == '\'' {
                        out.push('\'');
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    out.push(chars[i]);
                    i += 1;
                }
            }
            continue;
        }
        let mut end = i + 1;
        while end < chars.len() && chars[end] == ch {
            end += 1;
        }
        let tok: String = chars[i..end].iter().collect();
        i = end;
        match tok.as_str() {
            "yyyy" => out.push_str(&format!("{year:04}")),
            "yy" => out.push_str(&format!("{:02}", year % 100)),
            "MMMM" => out.push_str(MONTH_LONG[(month - 1) as usize]),
            "MMM" => out.push_str(MONTH_SHORT[(month - 1) as usize]),
            "MM" => out.push_str(&format!("{month:02}")),
            "M" => out.push_str(&month.to_string()),
            "dd" => out.push_str(&format!("{day:02}")),
            "d" => out.push_str(&day.to_string()),
            "HH" => out.push_str(&format!("{h24:02}")),
            "H" => out.push_str(&h24.to_string()),
            "hh" => out.push_str(&format!("{h12:02}")),
            "h" => out.push_str(&h12.to_string()),
            "mm" => out.push_str(&format!("{min:02}")),
            "ss" => out.push_str(&format!("{sec:02}")),
            "a" => out.push_str(if h24 < 12 { "AM" } else { "PM" }),
            other => out.push_str(other),
        }
    }
    out
}

fn eval_pluralize(args: &BTreeMap<String, Value>) -> String {
    let other = args
        .get("other")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let Some(count) = args
        .get("value")
        .and_then(Value::as_f64)
        .filter(|f| !f.is_nan())
    else {
        return other;
    };
    if count == 0.0
        && let Some(zero) = args.get("zero").and_then(Value::as_str)
    {
        return zero.to_owned();
    }
    let category = if (count - 1.0).abs() < f64::EPSILON {
        "one"
    } else {
        "other"
    };
    args.get(category)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or(other)
}

/// Evaluates an A2UI v1.0 `formatString` template against `ctx`.
pub fn eval_format_string(template: &str, ctx: &EvalContext<'_>) -> Result<String, CoreError> {
    let parts = parse_expression_template(template)?;
    let mut out = String::new();
    for part in &parts {
        let val = eval_parsed_part(part, ctx)?;
        out.push_str(&stringify_interpolated(val.as_ref()));
    }
    Ok(out)
}

fn eval_parsed_part(
    part: &ExpressionPart,
    ctx: &EvalContext<'_>,
) -> Result<Option<Value>, CoreError> {
    match part {
        ExpressionPart::Literal(v) => Ok(Some(v.clone())),
        ExpressionPart::Path(p) => {
            let resolved = resolve_data_path(p, ctx.context_path);
            Ok(ctx.data_model.get(&resolved)?.cloned())
        }
        ExpressionPart::Call { name, args } => {
            let mut evaled = BTreeMap::new();
            for (k, v) in args {
                evaled.insert(k.clone(), eval_parsed_part(v, ctx)?.unwrap_or(Value::Null));
            }
            invoke_builtin_function(name, &evaled, ctx).map(Some)
        }
    }
}

/// Parses an A2UI v1.0 `formatString` template (`${...}` interpolation, `\${` escape,
/// paths, literals, and nested named-argument calls including `@index()`).
pub fn parse_expression_template(template: &str) -> Result<Vec<ExpressionPart>, CoreError> {
    if template.is_empty() {
        return Ok(Vec::new());
    }
    let mut parts = Vec::new();
    let mut literal = String::new();
    let bytes = template.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if i + 2 < bytes.len() && bytes[i] == b'\\' && bytes[i + 1] == b'$' && bytes[i + 2] == b'{'
        {
            literal.push_str("${");
            i += 3;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'$' && bytes[i + 1] == b'{' {
            if !literal.is_empty() {
                parts.push(ExpressionPart::Literal(Value::String(std::mem::take(
                    &mut literal,
                ))));
            }
            let mut cursor = Cursor::new(template, i + 2);
            let expr = cursor.parse_interpolation_body()?;
            parts.push(expr);
            i = cursor.pos;
            continue;
        }
        let ch = template[i..].chars().next().expect("valid utf-8 boundary");
        literal.push(ch);
        i += ch.len_utf8();
    }

    if !literal.is_empty() {
        parts.push(ExpressionPart::Literal(Value::String(literal)));
    }
    Ok(parts)
}

struct Cursor<'a> {
    src: &'a str,
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(src: &'a str, pos: usize) -> Self {
        Self { src, pos }
    }

    fn peek(&self) -> Option<char> {
        self.src[self.pos..].chars().next()
    }

    fn skip_ws(&mut self) {
        while let Some(c) = self.peek() {
            if matches!(c, ' ' | '\t' | '\n' | '\r') {
                self.pos += c.len_utf8();
            } else {
                break;
            }
        }
    }

    fn parse_interpolation_body(&mut self) -> Result<ExpressionPart, CoreError> {
        self.skip_ws();
        if self.pos >= self.src.len() {
            return Err(CoreError::expression("", "Unclosed interpolation"));
        }
        let expr = self.parse_expr()?;
        self.skip_ws();
        match self.peek() {
            Some('}') => {
                self.pos += 1;
                Ok(expr)
            }
            None => Err(CoreError::expression("", "Unclosed interpolation")),
            Some(_) => Err(CoreError::expression(
                "",
                format!("Unexpected characters at offset {}", self.pos),
            )),
        }
    }

    fn parse_expr(&mut self) -> Result<ExpressionPart, CoreError> {
        self.skip_ws();
        if self.pos >= self.src.len() {
            return Err(CoreError::expression("", "Unexpected end of expression"));
        }
        if self.src[self.pos..].starts_with("${") {
            self.pos += 2;
            return self.parse_interpolation_body();
        }
        let ch = self.peek().expect("non-empty");
        if ch == '\'' || ch == '"' {
            return self
                .parse_string(ch)
                .map(|s| ExpressionPart::Literal(Value::String(s)));
        }
        if (ch == '-' || ch.is_ascii_digit())
            && let Some(num) = self.try_parse_number()
        {
            return Ok(ExpressionPart::Literal(num));
        }
        self.parse_ident_path_or_call()
    }

    fn parse_string(&mut self, quote: char) -> Result<String, CoreError> {
        self.pos += quote.len_utf8();
        let mut out = String::new();
        while let Some(ch) = self.peek() {
            self.pos += ch.len_utf8();
            if ch == '\\' {
                let esc = self
                    .peek()
                    .ok_or_else(|| CoreError::expression("", "Unterminated string escape"))?;
                self.pos += esc.len_utf8();
                match esc {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    other => out.push(other),
                }
            } else if ch == quote {
                return Ok(out);
            } else {
                out.push(ch);
            }
        }
        Err(CoreError::expression("", "Unterminated string literal"))
    }

    fn try_parse_number(&mut self) -> Option<Value> {
        let rest = &self.src[self.pos..];
        let bytes = rest.as_bytes();
        let mut i = 0;
        if i < bytes.len() && bytes[i] == b'-' {
            i += 1;
        }
        let digit_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == digit_start {
            return None;
        }
        if i < bytes.len() && bytes[i] == b'.' {
            let dot = i;
            i += 1;
            let frac_start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i == frac_start {
                i = dot;
            }
        }
        if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
            let exp_pos = i;
            i += 1;
            if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
                i += 1;
            }
            let exp_digits = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i == exp_digits {
                i = exp_pos;
            }
        }
        let after = self.pos + i;
        if let Some(next_ch) = self.src[after..].chars().next()
            && is_path_continue(next_ch)
        {
            return None;
        }
        let raw = &rest[..i];
        let parsed: f64 = raw.parse().ok()?;
        self.pos = after;
        if parsed.fract() == 0.0
            && !raw.contains('.')
            && !raw.contains('e')
            && !raw.contains('E')
            && let Ok(iv) = raw.parse::<i64>()
        {
            return Some(json!(iv));
        }
        serde_json::Number::from_f64(parsed).map(Value::Number)
    }

    fn parse_ident_path_or_call(&mut self) -> Result<ExpressionPart, CoreError> {
        let start = self.pos;
        if self.peek() == Some('@') {
            self.pos += 1;
        }
        while let Some(c) = self.peek() {
            if is_path_continue(c) {
                self.pos += c.len_utf8();
            } else {
                break;
            }
        }
        let token = &self.src[start..self.pos];
        if token.is_empty() {
            return Err(CoreError::expression(
                "",
                format!("Unexpected characters at offset {}", self.pos),
            ));
        }

        let saved = self.pos;
        self.skip_ws();
        if self.peek() == Some('(') {
            validate_fn_name(token)?;
            self.pos += 1;
            let args = self.parse_args()?;
            return Ok(ExpressionPart::Call {
                name: token.to_owned(),
                args,
            });
        }
        self.pos = saved;

        match token {
            "true" => Ok(ExpressionPart::Literal(Value::Bool(true))),
            "false" => Ok(ExpressionPart::Literal(Value::Bool(false))),
            "null" => Ok(ExpressionPart::Literal(Value::Null)),
            _ => Ok(ExpressionPart::Path(token.to_owned())),
        }
    }

    fn parse_args(&mut self) -> Result<BTreeMap<String, ExpressionPart>, CoreError> {
        let mut args = BTreeMap::new();
        self.skip_ws();
        if self.peek() == Some(')') {
            self.pos += 1;
            return Ok(args);
        }
        while self.pos < self.src.len() {
            self.skip_ws();
            if self.peek() == Some(':') {
                return Err(CoreError::expression(
                    "",
                    "Expected argument name before ':'",
                ));
            }
            let arg_name = self.parse_arg_name()?;
            self.skip_ws();
            if self.peek() != Some(':') {
                return Err(CoreError::expression(
                    "",
                    format!("Expected ':' after argument name '{arg_name}'"),
                ));
            }
            self.pos += 1;
            let value = self.parse_expr()?;
            args.insert(arg_name, value);
            self.skip_ws();
            match self.peek() {
                Some(',') => {
                    self.pos += 1;
                }
                Some(')') => {
                    self.pos += 1;
                    return Ok(args);
                }
                _ => {
                    return Err(CoreError::expression(
                        "",
                        "Expected ')' or ',' after function arguments",
                    ));
                }
            }
        }
        Err(CoreError::expression(
            "",
            "Expected ')' after function arguments",
        ))
    }

    fn parse_arg_name(&mut self) -> Result<String, CoreError> {
        let start = self.pos;
        let first = self.peek().ok_or_else(|| {
            CoreError::expression("", format!("Expected identifier at offset {}", self.pos))
        })?;
        if !(first == '_' || is_xid_start(first)) {
            return Err(CoreError::expression(
                "",
                format!("Invalid argument identifier at offset {}", self.pos),
            ));
        }
        self.pos += first.len_utf8();
        while let Some(c) = self.peek() {
            if is_xid_continue(c) {
                self.pos += c.len_utf8();
            } else {
                break;
            }
        }
        Ok(self.src[start..self.pos].to_owned())
    }
}

fn is_path_continue(c: char) -> bool {
    is_xid_continue(c) || matches!(c, '-' | '.' | '/' | '~')
}

fn validate_fn_name(name: &str) -> Result<(), CoreError> {
    let target = name.strip_prefix('@').unwrap_or(name);
    let mut chars = target.chars();
    let Some(first) = chars.next() else {
        return Err(CoreError::expression(
            "",
            format!("Invalid function name '{name}'"),
        ));
    };
    if !(first == '_' || is_xid_start(first)) || !chars.all(is_xid_continue) {
        return Err(CoreError::expression(
            "",
            format!("Invalid function name '{name}'"),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_string_interpolates_paths_escapes_and_nested_calls() {
        let mut model = DataModel::new();
        model.set("/user/name", json!("Ada"), false).unwrap();
        model.set("/price", json!(1234.5), false).unwrap();
        let ctx = EvalContext {
            data_model: &model,
            context_path: "/",
            index: Some(2),
        };
        let out = eval_format_string(
            r"Hello ${/user/name}! Total: ${formatCurrency(value: /price, currency: 'USD')}, row #${@index(offset: 1)}, literal \${ok}",
            &ctx,
        )
        .unwrap();
        assert_eq!(out, "Hello Ada! Total: $1,234.50, row #3, literal ${ok}");
    }

    #[test]
    fn boolean_and_validation_builtins() {
        let mut model = DataModel::new();
        model
            .set("/email", json!("ada@example.com"), false)
            .unwrap();
        let ctx = EvalContext {
            data_model: &model,
            context_path: "/",
            index: None,
        };
        let call = json!({
            "@call": "and",
            "args": {
                "values": [
                    { "@call": "required", "args": { "value": { "@path": "/email" } } },
                    { "@call": "email", "args": { "value": { "@path": "/email" } } }
                ]
            }
        });
        assert_eq!(
            evaluate_dynamic_value(&call, &ctx).unwrap(),
            Some(Value::Bool(true))
        );
    }
}
