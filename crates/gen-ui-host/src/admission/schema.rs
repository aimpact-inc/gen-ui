//! Zero-codegen JSON Schema Draft 2020-12 subset validation and single-pass text capture.

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::identifier::{is_single_at_key, is_valid_uax31_identifier};
use gen_ui_core::pointer::{is_strict_json_pointer, join_index, join_pointer, local_def_name};
use gen_ui_core::schema::{
    COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX, builtin_common_defs, is_valid_format,
    json_deep_equal, resolve_common_type_ref,
};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::admission::describe_untrusted_value;
use crate::error::{AdmissionError, AdmissionErrorCode};

const UAX31_EXT_PATTERN: &str = r"^[\p{XID_Start}_][\p{XID_Continue}]*$";
const SINGLE_AT_PATTERN: &str = r"^@([^@]|$)";
const STRICT_POINTER_PATTERN: &str = r"^(/([^~/]|~[01])*)+$";

const MAX_SUBSET_DEPTH: usize = 64;
const MAX_EVAL_DEPTH: usize = 80;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Supported JSON Schema keywords in the zero-codegen Host subset.
const SUPPORTED_SCHEMA_KEYWORDS: &[&str] = &[
    "type",
    "const",
    "enum",
    "properties",
    "patternProperties",
    "propertyNames",
    "required",
    "additionalProperties",
    "unevaluatedProperties",
    "minProperties",
    "maxProperties",
    "items",
    "contains",
    "minItems",
    "maxItems",
    "uniqueItems",
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "oneOf",
    "anyOf",
    "allOf",
    "not",
    "if",
    "then",
    "else",
    "$ref",
    "$schema",
    "$id",
    "$defs",
    "$comment",
    "title",
    "description",
    "default",
    "examples",
    "discriminator",
    "metadata",
    "allowedParents",
    "allowedChildren",
    "allowedCallers",
    "requiresUserActivation",
    "returnType",
];

const VALID_JSON_TYPES: &[&str] = &[
    "string", "number", "integer", "boolean", "null", "array", "object",
];

/// Supported JSON Schema `format` values.
pub const SUPPORTED_FORMATS: &[&str] = &["date", "time", "date-time", "uri", "email"];

const NON_NEGATIVE_INT_KEYWORDS: &[&str] = &[
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
];

const FINITE_NUMBER_KEYWORDS: &[&str] = &[
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
];

fn is_valid_pattern(pattern: &str) -> bool {
    if pattern == UAX31_EXT_PATTERN
        || pattern == SINGLE_AT_PATTERN
        || pattern == STRICT_POINTER_PATTERN
    {
        return true;
    }
    Regex::new(pattern).is_ok()
}

fn is_valid_rfc3986_ipvfuture(literal: &str) -> bool {
    let bytes = literal.as_bytes();
    if bytes.len() < 4 || !matches!(bytes[0], b'v' | b'V') {
        return false;
    }
    let Some(dot) = literal.find('.') else {
        return false;
    };
    if dot <= 1 || dot + 1 >= literal.len() {
        return false;
    }
    let ver = &literal[1..dot];
    let rest = &literal[dot + 1..];
    ver.bytes().all(|b| b.is_ascii_hexdigit())
        && rest.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'-' | b'.' | b'_' | b'~' | b'!' | b'$' | b'&' | b'\'' | b'(' | b')'
                        | b'*' | b'+' | b',' | b';' | b'=' | b':'
                )
        })
}

fn is_valid_host_format(value: &str, format: &str) -> bool {
    if format == "uri" {
        if is_valid_format(value, "uri") {
            return true;
        }
        // RFC 3986 IPvFuture bracketed authority (e.g. `https://[v1.foo]/`)
        if let Some(colon) = value.find(':') {
            let after_scheme = &value[colon + 1..];
            if let Some(after_slashes) = after_scheme.strip_prefix("//") {
                let auth_end = after_slashes
                    .find(['/', '?', '#'])
                    .unwrap_or(after_slashes.len());
                let authority = &after_slashes[..auth_end];
                let host_port = authority
                    .rfind('@')
                    .map_or(authority, |at| &authority[at + 1..]);
                if let Some(rest) = host_port.strip_prefix('[')
                    && let Some(close) = rest.find(']')
                {
                    let literal = &rest[..close];
                    if is_valid_rfc3986_ipvfuture(literal) {
                        // Validate the rest of the URI by substituting a valid IPv6 literal.
                        let prefix = &value[..=colon];
                        let userinfo = authority.rfind('@').map_or("", |at| &authority[..=at]);
                        let after_bracket = &rest[close + 1..];
                        let tail = &after_slashes[auth_end..];
                        let synthetic =
                            format!("{prefix}//{userinfo}[::1]{after_bracket}{tail}");
                        return is_valid_format(&synthetic, "uri");
                    }
                }
            }
        }
        return false;
    }
    is_valid_format(value, format)
}

fn pattern_matches(pattern: &str, text: &str) -> bool {
    if pattern == UAX31_EXT_PATTERN {
        return is_valid_uax31_identifier(text);
    }
    if pattern == SINGLE_AT_PATTERN {
        return is_single_at_key(text);
    }
    if pattern == STRICT_POINTER_PATTERN {
        return is_strict_json_pointer(text, false);
    }
    Regex::new(pattern).is_ok_and(|re| re.is_match(text))
}

/// Resolves a `$ref` against built-in common types, catalog `$defs`/`components`/`functions`,
/// and root schema `$defs`.
#[must_use]
pub fn resolve_schema_ref<'a>(
    ref_str: &str,
    catalog: Option<&'a Value>,
    root_schema: Option<&'a Value>,
) -> Option<&'a Value> {
    if let Some(common) = resolve_common_type_ref(ref_str) {
        return Some(common);
    }
    if let Some(def_name) = local_def_name(ref_str) {
        if let Some(hit) = catalog
            .and_then(|c| c.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|m| m.get(&def_name))
            .filter(|v| v.is_object())
        {
            return Some(hit);
        }
        if let Some(hit) = root_schema
            .and_then(|r| r.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|m| m.get(&def_name))
            .filter(|v| v.is_object())
        {
            return Some(hit);
        }
        if let Some(hit) = builtin_common_defs()
            .get(&def_name)
            .filter(|v| v.is_object())
        {
            return Some(hit);
        }
        return None;
    }
    if let Some(comp_name) = ref_str.strip_prefix("#/components/") {
        return catalog
            .and_then(|c| c.get("components"))
            .and_then(Value::as_object)
            .and_then(|m| m.get(comp_name))
            .filter(|v| v.is_object());
    }
    if let Some(fn_name) = ref_str.strip_prefix("#/functions/") {
        return catalog
            .and_then(|c| c.get("functions"))
            .and_then(Value::as_object)
            .and_then(|m| m.get(fn_name))
            .filter(|v| v.is_object());
    }
    if ref_str == "catalog.json#/$defs/anyComponent" {
        return catalog
            .and_then(|c| c.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|m| m.get("anyComponent"))
            .filter(|v| v.is_object());
    }
    if ref_str == "catalog.json#/$defs/anyFunction" {
        return catalog
            .and_then(|c| c.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|m| m.get("anyFunction"))
            .filter(|v| v.is_object());
    }
    None
}

fn is_non_negative_integer_value(v: &Value) -> bool {
    match v {
        Value::Number(n) => {
            if n.as_u64().is_some() {
                true
            } else if let Some(i) = n.as_i64() {
                i >= 0
            } else if let Some(f) = n.as_f64() {
                f.is_finite() && f >= 0.0 && f.fract() == 0.0
            } else {
                false
            }
        }
        _ => false,
    }
}

fn is_positive_safe_integer_value(v: &Value) -> bool {
    match v {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                (1..=MAX_SAFE_INTEGER).contains(&u)
            } else if let Some(i) = n.as_i64() {
                i >= 1 && (i as u64) <= MAX_SAFE_INTEGER
            } else if let Some(f) = n.as_f64() {
                f.is_finite() && f >= 1.0 && f <= (MAX_SAFE_INTEGER as f64) && f.fract() == 0.0
            } else {
                false
            }
        }
        _ => false,
    }
}

/// Validates at catalog registration time that `raw_schema` uses only the supported zero-codegen
/// JSON Schema Draft 2020-12 subset and resolvable `$ref`s.
pub fn validate_supported_schema_subset(
    raw_schema: &Value,
    catalog: &Value,
    pointer: &str,
    errors: &mut Vec<AdmissionError>,
    depth: usize,
    root_schema: Option<&Value>,
) {
    if depth > MAX_SUBSET_DEPTH {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            pointer,
            "Catalog schema nesting exceeds supported depth limit",
        ));
        return;
    }
    if raw_schema.is_boolean() {
        return;
    }
    let Some(obj) = raw_schema.as_object() else {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            pointer,
            "Schema node must be an object or boolean",
        ));
        return;
    };
    let effective_root = root_schema.unwrap_or(raw_schema);

    for key in obj.keys() {
        if !SUPPORTED_SCHEMA_KEYWORDS.contains(&key.as_str()) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, key),
                format!("Unsupported JSON Schema keyword \"{key}\" in gen-ui supported subset"),
            ));
        }
    }

    if let Some(ref_val) = obj.get("$ref") {
        let resolved = ref_val
            .as_str()
            .and_then(|s| resolve_schema_ref(s, Some(catalog), Some(effective_root)));
        if resolved.is_none() {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, "$ref"),
                format!(
                    "Unsupported or unresolved $ref {}",
                    describe_untrusted_value(ref_val)
                ),
            ));
        }
    }

    if let Some(type_val) = obj.get("type") {
        let valid = match type_val {
            Value::String(s) => VALID_JSON_TYPES.contains(&s.as_str()),
            Value::Array(arr) => {
                !arr.is_empty()
                    && arr
                        .iter()
                        .all(|t| t.as_str().is_some_and(|s| VALID_JSON_TYPES.contains(&s)))
            }
            _ => false,
        };
        if !valid {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, "type"),
                format!(
                    "Invalid JSON Schema type {}",
                    describe_untrusted_value(type_val)
                ),
            ));
        }
    }

    if let Some(pat_val) = obj.get("pattern")
        && !pat_val.as_str().is_some_and(is_valid_pattern)
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            join_pointer(pointer, "pattern"),
            format!(
                "Invalid regular expression pattern {}",
                describe_untrusted_value(pat_val)
            ),
        ));
    }

    if let Some(fmt_val) = obj.get("format")
        && !fmt_val
            .as_str()
            .is_some_and(|s| SUPPORTED_FORMATS.contains(&s))
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            join_pointer(pointer, "format"),
            format!(
                "Unsupported JSON Schema format {} in gen-ui supported subset",
                describe_untrusted_value(fmt_val)
            ),
        ));
    }

    if let Some(enum_val) = obj.get("enum")
        && !enum_val.as_array().is_some_and(|a| !a.is_empty())
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            join_pointer(pointer, "enum"),
            "enum must be a non-empty array",
        ));
    }

    if let Some(req_val) = obj.get("required")
        && !req_val
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string))
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            join_pointer(pointer, "required"),
            "required must be an array of strings",
        ));
    }

    if let Some(unique_val) = obj.get("uniqueItems")
        && !unique_val.is_boolean()
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            join_pointer(pointer, "uniqueItems"),
            "uniqueItems must be a boolean",
        ));
    }

    for &int_key in NON_NEGATIVE_INT_KEYWORDS {
        if let Some(val) = obj.get(int_key)
            && !is_non_negative_integer_value(val)
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, int_key),
                format!("{int_key} must be a non-negative integer"),
            ));
        }
    }

    for &num_key in FINITE_NUMBER_KEYWORDS {
        if let Some(val) = obj.get(num_key)
            && !val.as_f64().is_some_and(f64::is_finite)
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, num_key),
                format!("{num_key} must be a finite number"),
            ));
        }
    }

    if let Some(mult_val) = obj.get("multipleOf")
        && !is_positive_safe_integer_value(mult_val)
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            join_pointer(pointer, "multipleOf"),
            "multipleOf must be a positive safe integer in gen-ui supported subset",
        ));
    }

    if let Some(props_val) = obj.get("properties") {
        if let Some(props_map) = props_val.as_object() {
            let props_ptr = join_pointer(pointer, "properties");
            for (k, child) in props_map {
                validate_supported_schema_subset(
                    child,
                    catalog,
                    &join_pointer(&props_ptr, k),
                    errors,
                    depth + 1,
                    Some(effective_root),
                );
            }
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, "properties"),
                "properties must be an object",
            ));
        }
    }

    if let Some(pat_props_val) = obj.get("patternProperties") {
        if let Some(pat_map) = pat_props_val.as_object() {
            let pp_ptr = join_pointer(pointer, "patternProperties");
            for (pat, child) in pat_map {
                let pat_ptr = join_pointer(&pp_ptr, pat);
                if !is_valid_pattern(pat) {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        pat_ptr,
                        format!("Invalid patternProperties regex \"{pat}\""),
                    ));
                } else {
                    validate_supported_schema_subset(
                        child,
                        catalog,
                        &pat_ptr,
                        errors,
                        depth + 1,
                        Some(effective_root),
                    );
                }
            }
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, "patternProperties"),
                "patternProperties must be an object",
            ));
        }
    }

    if let Some(ap_val) = obj.get("additionalProperties")
        && !ap_val.is_boolean()
    {
        validate_supported_schema_subset(
            ap_val,
            catalog,
            &join_pointer(pointer, "additionalProperties"),
            errors,
            depth + 1,
            Some(effective_root),
        );
    }

    if let Some(up_val) = obj.get("unevaluatedProperties")
        && !up_val.is_boolean()
    {
        validate_supported_schema_subset(
            up_val,
            catalog,
            &join_pointer(pointer, "unevaluatedProperties"),
            errors,
            depth + 1,
            Some(effective_root),
        );
    }

    for single_key in [
        "items",
        "contains",
        "not",
        "if",
        "then",
        "else",
        "propertyNames",
    ] {
        if let Some(child) = obj.get(single_key) {
            validate_supported_schema_subset(
                child,
                catalog,
                &join_pointer(pointer, single_key),
                errors,
                depth + 1,
                Some(effective_root),
            );
        }
    }

    for list_key in ["oneOf", "anyOf", "allOf"] {
        if let Some(branches_val) = obj.get(list_key) {
            let list_ptr = join_pointer(pointer, list_key);
            if let Some(branches) = branches_val.as_array()
                && !branches.is_empty()
            {
                for (i, branch) in branches.iter().enumerate() {
                    validate_supported_schema_subset(
                        branch,
                        catalog,
                        &join_index(&list_ptr, i),
                        errors,
                        depth + 1,
                        Some(effective_root),
                    );
                }
            } else {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    list_ptr,
                    format!("{list_key} must be a non-empty array"),
                ));
            }
        }
    }

    if let Some(defs_val) = obj.get("$defs") {
        let defs_ptr = join_pointer(pointer, "$defs");
        if let Some(defs_map) = defs_val.as_object() {
            for (k, def) in defs_map {
                validate_supported_schema_subset(
                    def,
                    catalog,
                    &join_pointer(&defs_ptr, k),
                    errors,
                    depth + 1,
                    Some(effective_root),
                );
            }
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                defs_ptr,
                "$defs must be an object",
            ));
        }
    }
}

// --- Schema evaluation + single-pass text capture -----------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StringMatchKind {
    String,
    NonStringText,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SchemaEvalStringMatch {
    pub pointer: String,
    pub value: Value,
    pub kind: StringMatchKind,
}

fn is_dynamic_string_ref(r: &str) -> bool {
    r == format!("{COMMON_TYPES_PREFIX}DynamicString")
        || r == format!("{COMMON_TYPES_ABS_PREFIX}DynamicString")
}

fn is_action_ref(r: &str) -> bool {
    r == format!("{COMMON_TYPES_PREFIX}Action") || r == format!("{COMMON_TYPES_ABS_PREFIX}Action")
}

fn is_non_text_common_ref(r: &str) -> bool {
    const NAMES: &[&str] = &[
        "Child",
        "ComponentId",
        "ChildList",
        "DataBinding",
        "FunctionCall",
        "CheckRule",
        "Checkable",
        "IndexSystemFunction",
        "CallId",
    ];
    let suffix = r
        .strip_prefix(COMMON_TYPES_PREFIX)
        .or_else(|| r.strip_prefix(COMMON_TYPES_ABS_PREFIX));
    suffix.is_some_and(|n| NAMES.contains(&n))
}

fn collect_literal_strings(
    value: &Value,
    pointer: &str,
    out: &mut Vec<SchemaEvalStringMatch>,
    depth: usize,
) {
    if depth > 64 {
        return;
    }
    match value {
        Value::String(_) => {
            out.push(SchemaEvalStringMatch {
                pointer: pointer.to_owned(),
                value: value.clone(),
                kind: StringMatchKind::String,
            });
        }
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                collect_literal_strings(item, &join_index(pointer, i), out, depth + 1);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                collect_literal_strings(v, &join_pointer(pointer, k), out, depth + 1);
            }
        }
        _ => {}
    }
}

fn matches_single_type(value: &Value, expected: &str) -> bool {
    match expected {
        "string" => value.is_string(),
        "number" => value.as_f64().is_some_and(f64::is_finite),
        "integer" => {
            value.is_i64()
                || value.is_u64()
                || value
                    .as_f64()
                    .is_some_and(|f| f.is_finite() && f.fract() == 0.0)
        }
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        _ => false,
    }
}

struct EvalResult {
    errors: Vec<AdmissionError>,
    evaluated_props: BTreeSet<String>,
    matches: Vec<SchemaEvalStringMatch>,
}

#[allow(clippy::too_many_arguments)]
fn eval_schema(
    value: &Value,
    schema: &Value,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: Option<&BTreeSet<String>>,
    depth: usize,
    root_schema: Option<&Value>,
    collect_text: bool,
    in_dynamic_string: bool,
    in_non_text_ref: bool,
) -> EvalResult {
    let mut evaluated_props = BTreeSet::new();
    let mut matches = Vec::new();

    if depth > MAX_EVAL_DEPTH {
        return EvalResult {
            errors: vec![AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                "Schema evaluation depth exceeded",
            )],
            evaluated_props,
            matches,
        };
    }

    if let Some(b) = schema.as_bool() {
        if b && collect_text && !in_non_text_ref {
            collect_literal_strings(value, pointer, &mut matches, 0);
        }
        return EvalResult {
            errors: if b {
                Vec::new()
            } else {
                vec![AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    "Value rejected by false schema",
                )]
            },
            evaluated_props,
            matches,
        };
    }

    let Some(obj) = schema.as_object() else {
        return EvalResult {
            errors: vec![AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                "Schema node must be an object or boolean",
            )],
            evaluated_props,
            matches,
        };
    };

    let effective_root = root_schema.unwrap_or(schema);
    let mut errors = Vec::new();
    let has_ref = obj.get("$ref").and_then(Value::as_str);

    if let Some(ref_str) = has_ref {
        let Some(resolved) = resolve_schema_ref(ref_str, catalog, Some(effective_root)) else {
            return EvalResult {
                errors: vec![AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    format!("Unresolved $ref \"{ref_str}\""),
                )],
                evaluated_props,
                matches,
            };
        };

        let mut next_in_dyn = in_dynamic_string;
        let mut next_in_non_text = in_non_text_ref;
        let mut is_dyn_ref = false;
        let mut is_non_text = false;
        if collect_text {
            if is_dynamic_string_ref(ref_str) {
                is_dyn_ref = true;
                next_in_dyn = true;
                next_in_non_text = false;
            } else if is_action_ref(ref_str) {
                next_in_dyn = false;
                next_in_non_text = true;
            } else if is_non_text_common_ref(ref_str) {
                is_non_text = true;
                next_in_dyn = false;
                next_in_non_text = true;
            }
        }

        let sub = eval_schema(
            value,
            resolved,
            catalog,
            pointer,
            extra_allowed_keys,
            depth + 1,
            Some(effective_root),
            collect_text,
            next_in_dyn,
            next_in_non_text,
        );
        let sub_ok = sub.errors.is_empty();
        errors.extend(sub.errors);
        evaluated_props.extend(sub.evaluated_props);
        if collect_text {
            matches.extend(sub.matches);
            if (is_non_text && in_dynamic_string && sub_ok)
                || (is_dyn_ref
                    && !sub_ok
                    && !value.is_string()
                    && !matches.iter().any(|m| m.pointer == pointer))
            {
                matches.push(SchemaEvalStringMatch {
                    pointer: pointer.to_owned(),
                    value: value.clone(),
                    kind: StringMatchKind::NonStringText,
                });
            }
        }
    }

    if let Some(not_schema) = obj.get("not") {
        let sub = eval_schema(
            value,
            not_schema,
            catalog,
            pointer,
            None,
            depth + 1,
            Some(effective_root),
            false,
            false,
            false,
        );
        if sub.errors.is_empty() {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                "Value matched forbidden 'not' schema",
            ));
        }
    }

    if let Some(Value::Array(branches)) = obj.get("allOf") {
        for branch in branches {
            let sub = eval_schema(
                value,
                branch,
                catalog,
                pointer,
                extra_allowed_keys,
                depth + 1,
                Some(effective_root),
                collect_text,
                in_dynamic_string,
                in_non_text_ref,
            );
            errors.extend(sub.errors);
            evaluated_props.extend(sub.evaluated_props);
            if collect_text {
                matches.extend(sub.matches);
            }
        }
    }

    if let Some(Value::Array(branches)) = obj.get("oneOf") {
        let mut matched = Vec::new();
        for branch in branches {
            let sub = eval_schema(
                value,
                branch,
                catalog,
                pointer,
                None,
                depth + 1,
                Some(effective_root),
                collect_text,
                in_dynamic_string,
                in_non_text_ref,
            );
            if sub.errors.is_empty() {
                matched.push(sub);
            }
        }
        if matched.len() != 1 {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!(
                    "Value matched {} branches of oneOf (expected exactly 1)",
                    matched.len()
                ),
            ));
        } else {
            let winner = matched.pop().unwrap();
            evaluated_props.extend(winner.evaluated_props);
            if collect_text {
                matches.extend(winner.matches);
            }
        }
    }

    if let Some(Value::Array(branches)) = obj.get("anyOf") {
        let mut matched = Vec::new();
        for branch in branches {
            let sub = eval_schema(
                value,
                branch,
                catalog,
                pointer,
                None,
                depth + 1,
                Some(effective_root),
                collect_text,
                in_dynamic_string,
                in_non_text_ref,
            );
            if sub.errors.is_empty() {
                matched.push(sub);
            }
        }
        if matched.is_empty() {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                "Value matched no branch of anyOf",
            ));
        } else {
            for m in matched {
                evaluated_props.extend(m.evaluated_props);
                if collect_text {
                    matches.extend(m.matches);
                }
            }
        }
    }

    if let Some(if_schema) = obj.get("if") {
        let if_res = eval_schema(
            value,
            if_schema,
            catalog,
            pointer,
            None,
            depth + 1,
            Some(effective_root),
            false,
            false,
            false,
        );
        if if_res.errors.is_empty() {
            evaluated_props.extend(if_res.evaluated_props);
            if let Some(then_schema) = obj.get("then") {
                let then_res = eval_schema(
                    value,
                    then_schema,
                    catalog,
                    pointer,
                    extra_allowed_keys,
                    depth + 1,
                    Some(effective_root),
                    collect_text,
                    in_dynamic_string,
                    in_non_text_ref,
                );
                errors.extend(then_res.errors);
                evaluated_props.extend(then_res.evaluated_props);
                if collect_text {
                    matches.extend(then_res.matches);
                }
            }
        } else if let Some(else_schema) = obj.get("else") {
            let else_res = eval_schema(
                value,
                else_schema,
                catalog,
                pointer,
                extra_allowed_keys,
                depth + 1,
                Some(effective_root),
                collect_text,
                in_dynamic_string,
                in_non_text_ref,
            );
            errors.extend(else_res.errors);
            evaluated_props.extend(else_res.evaluated_props);
            if collect_text {
                matches.extend(else_res.matches);
            }
        }
    }

    if let Some(const_val) = obj.get("const")
        && !json_deep_equal(value, const_val)
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            pointer,
            format!("Expected const {}", describe_untrusted_value(const_val)),
        ));
    }

    if let Some(Value::Array(enum_vals)) = obj.get("enum")
        && !enum_vals.iter().any(|item| json_deep_equal(value, item))
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            pointer,
            format!("Expected one of ({} allowed values)", enum_vals.len()),
        ));
    }

    if let Some(type_val) = obj.get("type") {
        let allowed: Vec<&str> = match type_val {
            Value::String(s) => vec![s.as_str()],
            Value::Array(arr) => arr.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        if !allowed.iter().any(|t| matches_single_type(value, t)) {
            let display_type = allowed.join(" | ");
            let disp_ptr = if pointer.is_empty() { "/" } else { pointer };
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!("Expected type {display_type} at \"{disp_ptr}\""),
            ));
            if collect_text
                && !in_non_text_ref
                && type_val.as_str() == Some("string")
                && !value.is_string()
            {
                matches.push(SchemaEvalStringMatch {
                    pointer: pointer.to_owned(),
                    value: value.clone(),
                    kind: StringMatchKind::NonStringText,
                });
            }
            return EvalResult {
                errors,
                evaluated_props,
                matches,
            };
        }
    }

    if let Some(s) = value.as_str() {
        if collect_text && !in_non_text_ref && has_ref.is_none() {
            matches.push(SchemaEvalStringMatch {
                pointer: pointer.to_owned(),
                value: value.clone(),
                kind: StringMatchKind::String,
            });
        }
        let min_len = obj.get("minLength").and_then(Value::as_u64);
        let max_len = obj.get("maxLength").and_then(Value::as_u64);
        if min_len.is_some() || max_len.is_some() {
            let cp_len = s.chars().count() as u64;
            if let Some(min) = min_len
                && cp_len < min
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    format!("String shorter than minLength {min}"),
                ));
            }
            if let Some(max) = max_len
                && cp_len > max
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    format!("String longer than maxLength {max}"),
                ));
            }
        }
        if let Some(pat) = obj.get("pattern").and_then(Value::as_str)
            && !pattern_matches(pat, s)
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!("String does not match pattern {pat}"),
            ));
        }
        if let Some(fmt) = obj.get("format").and_then(Value::as_str)
            && !is_valid_host_format(s, fmt)
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!("String does not satisfy format \"{fmt}\""),
            ));
        }
    }

    if let Some(n) = value.as_f64()
        && n.is_finite()
    {
            if let Some(min) = obj.get("minimum").and_then(Value::as_f64)
                && n < min
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    format!("Number {n} < minimum {min}"),
                ));
            }
            if let Some(max) = obj.get("maximum").and_then(Value::as_f64)
                && n > max
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    format!("Number {n} > maximum {max}"),
                ));
            }
            if let Some(ex_min) = obj.get("exclusiveMinimum").and_then(Value::as_f64)
                && n <= ex_min
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    format!("Number {n} <= exclusiveMinimum {ex_min}"),
                ));
            }
            if let Some(ex_max) = obj.get("exclusiveMaximum").and_then(Value::as_f64)
                && n >= ex_max
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    format!("Number {n} >= exclusiveMaximum {ex_max}"),
                ));
            }
            if let Some(div_val) = obj.get("multipleOf") {
                let div = div_val.as_u64().or_else(|| {
                    div_val.as_f64().and_then(|f| {
                        if f.is_finite() && f >= 1.0 && f.fract() == 0.0 {
                            Some(f as u64)
                        } else {
                            None
                        }
                    })
                });
                let is_exact = match div {
                    Some(divisor) if (1..=MAX_SAFE_INTEGER).contains(&divisor) => {
                        if let Some(i) = value.as_i64() {
                            i128::from(i) % i128::from(divisor) == 0
                        } else if let Some(u) = value.as_u64() {
                            u % divisor == 0
                        } else if n.fract() == 0.0 {
                            // Exact finite f64 integer: test modulo divisor using exact i128 if in range,
                            // else compute remainder of integer f64 accurately.
                            if n.abs() <= (i128::MAX as f64) {
                                (n as i128) % i128::from(divisor) == 0
                            } else {
                                exact_f64_int_rem(n, divisor) == 0
                            }
                        } else {
                            false
                        }
                    }
                    _ => false,
                };
                if !is_exact {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        pointer,
                        format!("Number {n} is not an exact multiple of {div_val}"),
                    ));
                }
            }
    }

    if let Some(arr) = value.as_array() {
        if let Some(min_items) = obj.get("minItems").and_then(Value::as_u64)
            && (arr.len() as u64) < min_items
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!("Array shorter than minItems {min_items}"),
            ));
        }
        if let Some(max_items) = obj.get("maxItems").and_then(Value::as_u64)
            && (arr.len() as u64) > max_items
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!("Array longer than maxItems {max_items}"),
            ));
        }
        if obj.get("uniqueItems").and_then(Value::as_bool) == Some(true) {
            for i in 0..arr.len() {
                for j in (i + 1)..arr.len() {
                    if json_deep_equal(&arr[i], &arr[j]) {
                        errors.push(AdmissionError::new(
                            AdmissionErrorCode::SchemaInvalid,
                            join_index(pointer, j),
                            "Array items must be unique",
                        ));
                        break;
                    }
                }
            }
        }
        if let Some(items_schema) = obj.get("items") {
            for (i, item) in arr.iter().enumerate() {
                let item_res = eval_schema(
                    item,
                    items_schema,
                    catalog,
                    &join_index(pointer, i),
                    None,
                    depth + 1,
                    Some(effective_root),
                    collect_text,
                    false,
                    in_non_text_ref,
                );
                errors.extend(item_res.errors);
                if collect_text {
                    matches.extend(item_res.matches);
                }
            }
        } else if collect_text && !in_non_text_ref && has_ref.is_none() {
            for (i, item) in arr.iter().enumerate() {
                collect_literal_strings(item, &join_index(pointer, i), &mut matches, 0);
            }
        }
        if let Some(contains_schema) = obj.get("contains") {
            let any_hit = arr.iter().enumerate().any(|(idx, item)| {
                eval_schema(
                    item,
                    contains_schema,
                    catalog,
                    &join_index(pointer, idx),
                    None,
                    depth + 1,
                    Some(effective_root),
                    false,
                    false,
                    false,
                )
                .errors
                .is_empty()
            });
            if !any_hit {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    pointer,
                    "Array contains no item matching 'contains' schema",
                ));
            }
        }
    }

    if let Some(map) = value.as_object() {
        if let Some(min_p) = obj.get("minProperties").and_then(Value::as_u64)
            && (map.len() as u64) < min_p
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!("Object has fewer than {min_p} properties"),
            ));
        }
        if let Some(max_p) = obj.get("maxProperties").and_then(Value::as_u64)
            && (map.len() as u64) > max_p
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                format!("Object has more than {max_p} properties"),
            ));
        }

        if let Some(Value::Array(req_keys)) = obj.get("required") {
            for req in req_keys {
                if let Some(req_key) = req.as_str()
                    && !map.contains_key(req_key)
                {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        join_pointer(pointer, req_key),
                        format!("Missing required property \"{req_key}\""),
                    ));
                }
            }
        }

        if let Some(pn_schema) = obj.get("propertyNames") {
            for key in map.keys() {
                let key_val = Value::String(key.clone());
                let pn_res = eval_schema(
                    &key_val,
                    pn_schema,
                    catalog,
                    &join_pointer(pointer, key),
                    None,
                    depth + 1,
                    Some(effective_root),
                    false,
                    false,
                    false,
                );
                errors.extend(pn_res.errors);
            }
        }

        let props: Option<&Map<String, Value>> = obj.get("properties").and_then(Value::as_object);
        let pat_props: Option<&Map<String, Value>> =
            obj.get("patternProperties").and_then(Value::as_object);

        for (key, prop_val) in map {
            let prop_ptr = join_pointer(pointer, key);
            let mut matched_here = false;

            if let Some(prop_schema) = props.and_then(|p| p.get(key)) {
                matched_here = true;
                evaluated_props.insert(key.clone());
                let sub = eval_schema(
                    prop_val,
                    prop_schema,
                    catalog,
                    &prop_ptr,
                    None,
                    depth + 1,
                    Some(effective_root),
                    collect_text,
                    false,
                    in_non_text_ref,
                );
                errors.extend(sub.errors);
                if collect_text {
                    matches.extend(sub.matches);
                }
            }

            if let Some(pp) = pat_props {
                for (pat, pat_schema) in pp {
                    if pattern_matches(pat, key) {
                        matched_here = true;
                        evaluated_props.insert(key.clone());
                        let sub = eval_schema(
                            prop_val,
                            pat_schema,
                            catalog,
                            &prop_ptr,
                            None,
                            depth + 1,
                            Some(effective_root),
                            collect_text,
                            false,
                            in_non_text_ref,
                        );
                        errors.extend(sub.errors);
                        if collect_text {
                            matches.extend(sub.matches);
                        }
                    }
                }
            }

            if !matched_here {
                if extra_allowed_keys.is_some_and(|s| s.contains(key)) {
                    evaluated_props.insert(key.clone());
                    continue;
                }
                if let Some(ap) = obj.get("additionalProperties") {
                    if ap.as_bool() == Some(false) {
                        errors.push(AdmissionError::new(
                            AdmissionErrorCode::SchemaInvalid,
                            prop_ptr,
                            format!("Unexpected property \"{key}\""),
                        ));
                    } else if ap.as_bool() == Some(true) {
                        evaluated_props.insert(key.clone());
                        if collect_text && !in_non_text_ref {
                            collect_literal_strings(prop_val, &prop_ptr, &mut matches, 0);
                        }
                    } else {
                        evaluated_props.insert(key.clone());
                        let sub = eval_schema(
                            prop_val,
                            ap,
                            catalog,
                            &prop_ptr,
                            None,
                            depth + 1,
                            Some(effective_root),
                            collect_text,
                            false,
                            in_non_text_ref,
                        );
                        errors.extend(sub.errors);
                        if collect_text {
                            matches.extend(sub.matches);
                        }
                    }
                }
            }
        }

        if let Some(up) = obj.get("unevaluatedProperties") {
            for (key, prop_val) in map {
                if evaluated_props.contains(key)
                    || extra_allowed_keys.is_some_and(|s| s.contains(key))
                {
                    continue;
                }
                let prop_ptr = join_pointer(pointer, key);
                if up.as_bool() == Some(false) {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        prop_ptr,
                        format!("Unexpected property \"{key}\""),
                    ));
                } else if up.as_bool() == Some(true) {
                    if collect_text && !in_non_text_ref {
                        collect_literal_strings(prop_val, &prop_ptr, &mut matches, 0);
                    }
                } else {
                    evaluated_props.insert(key.clone());
                    let sub = eval_schema(
                        prop_val,
                        up,
                        catalog,
                        &prop_ptr,
                        None,
                        depth + 1,
                        Some(effective_root),
                        collect_text,
                        false,
                        in_non_text_ref,
                    );
                    errors.extend(sub.errors);
                    if collect_text {
                        matches.extend(sub.matches);
                    }
                }
            }
        } else if collect_text
            && !in_non_text_ref
            && has_ref.is_none()
            && !obj.contains_key("additionalProperties")
        {
            for (key, prop_val) in map {
                if evaluated_props.contains(key)
                    || extra_allowed_keys.is_some_and(|s| s.contains(key))
                {
                    continue;
                }
                collect_literal_strings(prop_val, &join_pointer(pointer, key), &mut matches, 0);
            }
        }
    }

    EvalResult {
        errors,
        evaluated_props,
        matches,
    }
}

/// Computes `|n| mod divisor` for an exact huge finite integer `f64` beyond `i128::MAX` using IEEE-754 mantissa/exponent.
fn exact_f64_int_rem(n: f64, divisor: u64) -> u64 {
    let bits = n.abs().to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32 - 1023;
    let mantissa = (bits & ((1u64 << 52) - 1)) | (1u64 << 52);
    let shift = (exp - 52) as u32;
    let d = u128::from(divisor);
    let mut rem = u128::from(mantissa) % d;
    // Multiply by 2^shift mod d using binary exponentiation.
    let mut base: u128 = 2 % d;
    let mut e = shift;
    let mut pow: u128 = 1;
    while e > 0 {
        if e & 1 == 1 {
            pow = (pow * base) % d;
        }
        base = (base * base) % d;
        e >>= 1;
    }
    rem = (rem * pow) % d;
    rem as u64
}

/// Validates a JSON value against a schema using the zero-codegen Draft 2020-12 subset.
#[must_use]
pub fn validate_value_against_schema(
    value: &Value,
    schema: &Value,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: Option<&BTreeSet<String>>,
) -> Vec<AdmissionError> {
    eval_schema(
        value,
        schema,
        catalog,
        pointer,
        extra_allowed_keys,
        0,
        Some(schema),
        false,
        false,
        false,
    )
    .errors
}

/// Evaluates `value` against `schema` in a single pass, returning both validation errors
/// and all captured string / non-string-text matches from winning branches.
#[must_use]
pub fn validate_value_against_schema_with_text(
    value: &Value,
    schema: &Value,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: Option<&BTreeSet<String>>,
) -> (Vec<AdmissionError>, Vec<SchemaEvalStringMatch>) {
    let res = eval_schema(
        value,
        schema,
        catalog,
        pointer,
        extra_allowed_keys,
        0,
        Some(schema),
        true,
        false,
        false,
    );
    (res.errors, res.matches)
}

/// Evaluates `value` directly against an A2UI v1.0 `common_types.json` `$defs` definition.
#[must_use]
pub fn validate_common_type(
    definition_name: &str,
    value: &Value,
    catalog: Option<&Value>,
    pointer: &str,
) -> Vec<AdmissionError> {
    let Some(schema) = builtin_common_defs().get(definition_name) else {
        return vec![AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            pointer,
            format!(
                "Unknown A2UI v1.0 common type definition {}",
                describe_untrusted_value(&Value::String(definition_name.to_owned()))
            ),
        )];
    };
    validate_value_against_schema(value, schema, catalog, pointer, None)
}

/// Collects the required keys and, for each property, every schema fragment that declares it
/// across `$ref`, `allOf`, and own `properties` (in that order).
#[must_use]
pub fn collect_effective_properties<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
) -> (BTreeMap<String, Vec<&'a Value>>, BTreeSet<String>) {
    let mut fragments: BTreeMap<String, Vec<&'a Value>> = BTreeMap::new();
    let mut required = BTreeSet::new();
    let mut seen: BTreeSet<usize> = BTreeSet::new();
    collect_property_fragments(schema, catalog, &mut seen, &mut fragments, &mut required);
    (fragments, required)
}

fn collect_property_fragments<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    seen: &mut BTreeSet<usize>,
    fragments: &mut BTreeMap<String, Vec<&'a Value>>,
    required: &mut BTreeSet<String>,
) {
    let ptr_id = std::ptr::from_ref(schema) as usize;
    let Some(obj) = schema.as_object() else {
        return;
    };
    if !seen.insert(ptr_id) {
        return;
    }

    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str)
        && let Some(target) = resolve_schema_ref(ref_str, catalog, None)
    {
        collect_property_fragments(target, catalog, seen, fragments, required);
    }
    if let Some(Value::Array(branches)) = obj.get("allOf") {
        for branch in branches {
            collect_property_fragments(branch, catalog, seen, fragments, required);
        }
    }
    if let Some(Value::Object(props)) = obj.get("properties") {
        for (k, v) in props {
            if !v.is_object() {
                continue;
            }
            let list = fragments.entry(k.clone()).or_default();
            if !list.iter().any(|existing| std::ptr::eq(*existing, v)) {
                list.push(v);
            }
        }
    }
    if let Some(Value::Array(req)) = obj.get("required") {
        for r in req {
            if let Some(s) = r.as_str() {
                required.insert(s.to_owned());
            }
        }
    }
}
