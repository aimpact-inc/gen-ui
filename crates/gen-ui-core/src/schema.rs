//! Zero-codegen JSON Schema Draft 2020-12 subset interpreter and A2UI v1.0 built-in `common_types`.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use regex_lite::Regex;
use serde_json::{Map, Value};

use crate::error::{CoreError, ErrorCode};
use crate::identifier::{is_single_at_key, is_valid_uax31_identifier};
use crate::pointer::{is_strict_json_pointer, join_index, join_pointer, local_def_name};

pub const COMMON_TYPES_PREFIX: &str = "common_types.json#/$defs/";
pub const COMMON_TYPES_ABS_PREFIX: &str =
    "https://a2ui.org/specification/v1_0/common_types.json#/$defs/";

const UAX31_EXT_PATTERN: &str = r"^[\p{XID_Start}_][\p{XID_Continue}]*$";
const SINGLE_AT_PATTERN: &str = r"^@([^@]|$)";
const STRICT_POINTER_PATTERN: &str = r"^(/([^~/]|~[01])*)+$";

const MAX_SCHEMA_DEPTH: usize = 80;

const BUILTIN_COMMON_DEFS_JSON: &str = r#"{
  "ComponentId": { "type": "string", "minLength": 1 },
  "CallId": { "type": "string", "minLength": 1 },
  "Extensions": {
    "type": "object",
    "patternProperties": { "^[\\p{XID_Start}_][\\p{XID_Continue}]*$": {} },
    "additionalProperties": false
  },
  "AccessibilityAttributes": {
    "type": "object",
    "properties": {
      "label": { "$ref": "common_types.json#/$defs/DynamicString" },
      "description": { "$ref": "common_types.json#/$defs/DynamicString" },
      "live": { "type": "string", "enum": ["off", "polite", "assertive"] },
      "hidden": { "$ref": "common_types.json#/$defs/DynamicBoolean" }
    },
    "additionalProperties": false
  },
  "ComponentCommon": {
    "type": "object",
    "properties": {
      "id": { "$ref": "common_types.json#/$defs/ComponentId" },
      "@catalogId": { "type": "string" },
      "@accessibility": { "$ref": "common_types.json#/$defs/AccessibilityAttributes" },
      "@metadata": {
        "type": "object",
        "properties": {
          "extensions": { "$ref": "common_types.json#/$defs/Extensions" }
        },
        "additionalProperties": false
      }
    },
    "required": ["id"]
  },
  "Child": { "$ref": "common_types.json#/$defs/ComponentId" },
  "ChildList": {
    "oneOf": [
      { "type": "array", "items": { "$ref": "common_types.json#/$defs/ComponentId" } },
      {
        "type": "object",
        "properties": {
          "componentId": { "$ref": "common_types.json#/$defs/ComponentId" },
          "path": { "type": "string" }
        },
        "required": ["componentId", "path"],
        "additionalProperties": false
      }
    ]
  },
  "DataBinding": {
    "type": "object",
    "properties": { "@path": { "type": "string" } },
    "required": ["@path"],
    "additionalProperties": false
  },
  "DynamicValue": {
    "oneOf": [
      { "type": "string" },
      { "type": "number" },
      { "type": "boolean" },
      { "type": "array" },
      {
        "type": "object",
        "propertyNames": { "not": { "pattern": "^@([^@]|$)" } },
        "not": { "anyOf": [{ "required": ["@path"] }, { "required": ["@call"] }] }
      },
      { "$ref": "common_types.json#/$defs/DataBinding" },
      { "$ref": "common_types.json#/$defs/FunctionCall" }
    ]
  },
  "DynamicString": {
    "oneOf": [
      { "type": "string" },
      { "$ref": "common_types.json#/$defs/DataBinding" },
      { "$ref": "common_types.json#/$defs/FunctionCall" }
    ]
  },
  "DynamicNumber": {
    "oneOf": [
      { "type": "number" },
      { "$ref": "common_types.json#/$defs/DataBinding" },
      { "$ref": "common_types.json#/$defs/FunctionCall" }
    ]
  },
  "DynamicBoolean": {
    "oneOf": [
      { "type": "boolean" },
      { "$ref": "common_types.json#/$defs/DataBinding" },
      { "$ref": "common_types.json#/$defs/FunctionCall" }
    ]
  },
  "DynamicStringList": {
    "oneOf": [
      { "type": "array", "items": { "type": "string" } },
      { "$ref": "common_types.json#/$defs/DataBinding" },
      { "$ref": "common_types.json#/$defs/FunctionCall" }
    ]
  },
  "FunctionCommon": {
    "type": "object",
    "properties": {
      "@call": { "type": "string" },
      "catalogId": { "type": "string" }
    },
    "required": ["@call"]
  },
  "IndexSystemFunction": {
    "type": "object",
    "properties": {
      "@call": { "const": "@index" },
      "args": {
        "type": "object",
        "properties": {
          "offset": { "$ref": "common_types.json#/$defs/DynamicNumber" }
        },
        "unevaluatedProperties": false
      }
    },
    "required": ["@call"],
    "unevaluatedProperties": false,
    "returnType": "number"
  },
  "FunctionCall": {
    "type": "object",
    "properties": {
      "@call": { "type": "string" },
      "catalogId": { "type": "string" },
      "args": { "type": "object" }
    },
    "required": ["@call"],
    "additionalProperties": false
  },
  "CheckRule": {
    "type": "object",
    "properties": {
      "condition": {
        "oneOf": [
          { "$ref": "common_types.json#/$defs/DataBinding" },
          { "$ref": "common_types.json#/$defs/FunctionCall" }
        ]
      },
      "message": { "type": "string" }
    },
    "required": ["condition"],
    "additionalProperties": false
  },
  "Checkable": {
    "type": "object",
    "properties": {
      "@checks": {
        "type": "array",
        "items": { "$ref": "common_types.json#/$defs/CheckRule" }
      }
    }
  },
  "Action": {
    "oneOf": [
      {
        "type": "object",
        "properties": {
          "event": {
            "type": "object",
            "properties": {
              "name": { "type": "string" },
              "userMessage": { "$ref": "common_types.json#/$defs/DynamicString" },
              "context": {
                "type": "object",
                "additionalProperties": { "$ref": "common_types.json#/$defs/DynamicValue" }
              }
            },
            "required": ["name"],
            "additionalProperties": false
          }
        },
        "required": ["event"],
        "additionalProperties": false
      },
      {
        "type": "object",
        "properties": {
          "functionCall": { "$ref": "common_types.json#/$defs/FunctionCall" }
        },
        "required": ["functionCall"],
        "additionalProperties": false
      }
    ]
  },
  "Surface": {
    "type": "object",
    "allowedParents": [],
    "properties": {
      "component": { "const": "Surface" },
      "child": { "const": "root" }
    },
    "additionalProperties": false
  },
  "FunctionResponse": {
    "type": "object",
    "properties": {
      "functionCallId": { "$ref": "common_types.json#/$defs/CallId" },
      "value": {},
      "error": {
        "type": "object",
        "properties": {
          "code": { "type": "string" },
          "message": { "type": "string" }
        },
        "required": ["code", "message"],
        "additionalProperties": false
      }
    },
    "required": ["functionCallId"],
    "oneOf": [{ "required": ["value"] }, { "required": ["error"] }],
    "additionalProperties": false
  }
}"#;

/// Returns the built-in A2UI v1.0 `common_types.json` `$defs` map (pinned to `a2ui@5086aa3`).
#[must_use]
pub fn builtin_common_defs() -> &'static Map<String, Value> {
    static DEFS: OnceLock<Map<String, Value>> = OnceLock::new();
    DEFS.get_or_init(|| {
        let val: Value = serde_json::from_str(BUILTIN_COMMON_DEFS_JSON)
            .expect("BUILTIN_COMMON_DEFS_JSON must be valid JSON");
        match val {
            Value::Object(map) => map,
            _ => unreachable!("builtin_common_defs is an object"),
        }
    })
}

/// Resolves a `common_types.json#/$defs/<name>` or absolute A2UI URI reference.
#[must_use]
pub fn resolve_common_type_ref(ref_str: &str) -> Option<&'static Value> {
    let name = ref_str
        .strip_prefix(COMMON_TYPES_PREFIX)
        .or_else(|| ref_str.strip_prefix(COMMON_TYPES_ABS_PREFIX))?;
    builtin_common_defs().get(name)
}

/// Resolves a `$ref` against built-in common types, catalog `$defs`/`components`/`functions`, or root schema `$defs`.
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
            .and_then(|defs| defs.get(&def_name))
        {
            return Some(hit);
        }
        if let Some(hit) = root_schema
            .and_then(|r| r.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|defs| defs.get(&def_name))
        {
            return Some(hit);
        }
        if let Some(hit) = builtin_common_defs().get(&def_name) {
            return Some(hit);
        }
        return None;
    }
    if let Some(comp_name) = ref_str.strip_prefix("#/components/") {
        return catalog
            .and_then(|c| c.get("components"))
            .and_then(Value::as_object)
            .and_then(|comps| comps.get(comp_name));
    }
    if let Some(fn_name) = ref_str.strip_prefix("#/functions/") {
        return catalog
            .and_then(|c| c.get("functions"))
            .and_then(Value::as_object)
            .and_then(|fns| fns.get(fn_name));
    }
    if ref_str == "catalog.json#/$defs/anyComponent" {
        return catalog
            .and_then(|c| c.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|defs| defs.get("anyComponent"));
    }
    if ref_str == "catalog.json#/$defs/anyFunction" {
        return catalog
            .and_then(|c| c.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|defs| defs.get("anyFunction"));
    }
    None
}

/// Validates a JSON value against a JSON Schema node (object or boolean).
#[must_use]
pub fn validate_value_against_schema(
    value: &Value,
    schema: &Value,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: Option<&[&str]>,
) -> Vec<CoreError> {
    eval_schema(
        value,
        schema,
        catalog,
        pointer,
        extra_allowed_keys,
        0,
        schema,
    )
    .errors
}

/// Validates a JSON value against a named built-in A2UI v1.0 common type.
#[must_use]
pub fn validate_common_type(value: &Value, type_name: &str, pointer: &str) -> Vec<CoreError> {
    let Some(schema) = builtin_common_defs().get(type_name) else {
        return vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Unknown common type '{type_name}'"),
        )];
    };
    validate_value_against_schema(value, schema, None, pointer, None)
}

/// Collects all property schema fragments contributed by `schema` via `$ref` and `allOf`.
pub fn collect_effective_properties<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
) -> std::collections::BTreeMap<String, Vec<&'a Value>> {
    let mut props: std::collections::BTreeMap<String, Vec<&'a Value>> =
        std::collections::BTreeMap::new();
    let mut visited_refs: BTreeSet<String> = BTreeSet::new();
    collect_props_rec(schema, catalog, schema, &mut props, &mut visited_refs, 0);
    props
}

fn collect_props_rec<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    root: &'a Value,
    out: &mut std::collections::BTreeMap<String, Vec<&'a Value>>,
    visited_refs: &mut BTreeSet<String>,
    depth: usize,
) {
    if depth > 40 {
        return;
    }
    let Some(obj) = schema.as_object() else {
        return;
    };
    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str)
        && visited_refs.insert(ref_str.to_owned())
        && let Some(resolved) = resolve_schema_ref(ref_str, catalog, Some(root))
    {
        collect_props_rec(resolved, catalog, root, out, visited_refs, depth + 1);
    }
    if let Some(all_of) = obj.get("allOf").and_then(Value::as_array) {
        for branch in all_of {
            collect_props_rec(branch, catalog, root, out, visited_refs, depth + 1);
        }
    }
    if let Some(properties) = obj.get("properties").and_then(Value::as_object) {
        for (k, v) in properties {
            out.entry(k.clone()).or_default().push(v);
        }
    }
}

struct EvalResult {
    errors: Vec<CoreError>,
    evaluated_props: BTreeSet<String>,
}

fn eval_schema(
    value: &Value,
    schema: &Value,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: Option<&[&str]>,
    depth: usize,
    root_schema: &Value,
) -> EvalResult {
    let mut evaluated_props = BTreeSet::new();
    if depth > MAX_SCHEMA_DEPTH {
        return EvalResult {
            errors: vec![CoreError::recursion(
                pointer,
                "Schema evaluation depth exceeded",
            )],
            evaluated_props,
        };
    }

    if let Some(b) = schema.as_bool() {
        return EvalResult {
            errors: if b {
                Vec::new()
            } else {
                vec![CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    pointer,
                    "Value rejected by false schema",
                )]
            },
            evaluated_props,
        };
    }

    let Some(obj) = schema.as_object() else {
        return EvalResult {
            errors: vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                "Schema node must be an object or boolean",
            )],
            evaluated_props,
        };
    };

    let mut errors = Vec::new();

    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
        match resolve_schema_ref(ref_str, catalog, Some(root_schema)) {
            Some(resolved) => {
                let sub = eval_schema(
                    value,
                    resolved,
                    catalog,
                    pointer,
                    extra_allowed_keys,
                    depth + 1,
                    root_schema,
                );
                errors.extend(sub.errors);
                evaluated_props.extend(sub.evaluated_props);
            }
            None => {
                return EvalResult {
                    errors: vec![CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        pointer,
                        format!("Unresolved $ref \"{ref_str}\""),
                    )],
                    evaluated_props,
                };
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
            root_schema,
        );
        if sub.errors.is_empty() {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                "Value matched forbidden 'not' schema",
            ));
        }
    }

    if let Some(all_of) = obj.get("allOf").and_then(Value::as_array) {
        for branch in all_of {
            let sub = eval_schema(
                value,
                branch,
                catalog,
                pointer,
                extra_allowed_keys,
                depth + 1,
                root_schema,
            );
            errors.extend(sub.errors);
            evaluated_props.extend(sub.evaluated_props);
        }
    }

    if let Some(one_of) = obj.get("oneOf").and_then(Value::as_array) {
        let mut matched: Vec<EvalResult> = Vec::new();
        for branch in one_of {
            let sub = eval_schema(
                value,
                branch,
                catalog,
                pointer,
                None,
                depth + 1,
                root_schema,
            );
            if sub.errors.is_empty() {
                matched.push(sub);
            }
        }
        if matched.len() != 1 {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!(
                    "Value matched {} branches of oneOf (expected exactly 1)",
                    matched.len()
                ),
            ));
        } else if let Some(only) = matched.into_iter().next() {
            evaluated_props.extend(only.evaluated_props);
        }
    }

    if let Some(any_of) = obj.get("anyOf").and_then(Value::as_array) {
        let mut matched: Vec<EvalResult> = Vec::new();
        for branch in any_of {
            let sub = eval_schema(
                value,
                branch,
                catalog,
                pointer,
                None,
                depth + 1,
                root_schema,
            );
            if sub.errors.is_empty() {
                matched.push(sub);
            }
        }
        if matched.is_empty() {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                "Value matched no branch of anyOf",
            ));
        } else {
            for m in matched {
                evaluated_props.extend(m.evaluated_props);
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
            root_schema,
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
                    root_schema,
                );
                errors.extend(then_res.errors);
                evaluated_props.extend(then_res.evaluated_props);
            }
        } else if let Some(else_schema) = obj.get("else") {
            let else_res = eval_schema(
                value,
                else_schema,
                catalog,
                pointer,
                extra_allowed_keys,
                depth + 1,
                root_schema,
            );
            errors.extend(else_res.errors);
            evaluated_props.extend(else_res.evaluated_props);
        }
    }

    if let Some(expected) = obj.get("const")
        && !json_deep_equal(value, expected)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Expected const {expected}"),
        ));
    }

    if let Some(enum_vals) = obj.get("enum").and_then(Value::as_array)
        && !enum_vals.iter().any(|item| json_deep_equal(value, item))
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Expected one of ({} allowed values)", enum_vals.len()),
        ));
    }

    if let Some(type_val) = obj.get("type") {
        let type_matches = match type_val {
            Value::String(t) => matches_single_type(value, t),
            Value::Array(arr) => arr
                .iter()
                .filter_map(Value::as_str)
                .any(|t| matches_single_type(value, t)),
            _ => false,
        };
        if !type_matches {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!(
                    "Expected type {type_val} at \"{}\"",
                    if pointer.is_empty() { "/" } else { pointer }
                ),
            ));
            return EvalResult {
                errors,
                evaluated_props,
            };
        }
    }

    if let Some(s) = value.as_str() {
        validate_string_keywords(s, obj, pointer, &mut errors);
    }

    if let Some(n) = value.as_f64() {
        validate_number_keywords(n, value, obj, pointer, &mut errors);
    }

    if let Some(arr) = value.as_array() {
        validate_array_keywords(arr, obj, catalog, pointer, depth, root_schema, &mut errors);
    }

    if let Some(map) = value.as_object() {
        validate_object_keywords(
            map,
            obj,
            catalog,
            pointer,
            extra_allowed_keys,
            depth,
            root_schema,
            &mut evaluated_props,
            &mut errors,
        );
    }

    EvalResult {
        errors,
        evaluated_props,
    }
}

fn validate_string_keywords(
    s: &str,
    schema: &Map<String, Value>,
    pointer: &str,
    errors: &mut Vec<CoreError>,
) {
    if schema.contains_key("minLength") || schema.contains_key("maxLength") {
        let cp_len = s.chars().count();
        if let Some(min_len) = schema.get("minLength").and_then(Value::as_u64)
            && (cp_len as u64) < min_len
        {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!("String shorter than minLength {min_len}"),
            ));
        }
        if let Some(max_len) = schema.get("maxLength").and_then(Value::as_u64)
            && (cp_len as u64) > max_len
        {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!("String longer than maxLength {max_len}"),
            ));
        }
    }

    if let Some(pattern) = schema.get("pattern").and_then(Value::as_str)
        && !matches_schema_pattern(pattern, s)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("String does not match pattern {pattern}"),
        ));
    }

    if let Some(format) = schema.get("format").and_then(Value::as_str)
        && !is_valid_format(s, format)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("String does not satisfy format \"{format}\""),
        ));
    }
}

fn validate_number_keywords(
    n: f64,
    raw: &Value,
    schema: &Map<String, Value>,
    pointer: &str,
    errors: &mut Vec<CoreError>,
) {
    if let Some(min) = schema.get("minimum").and_then(Value::as_f64)
        && n < min
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {n} < minimum {min}"),
        ));
    }
    if let Some(max) = schema.get("maximum").and_then(Value::as_f64)
        && n > max
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {n} > maximum {max}"),
        ));
    }
    if let Some(emin) = schema.get("exclusiveMinimum").and_then(Value::as_f64)
        && n <= emin
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {n} <= exclusiveMinimum {emin}"),
        ));
    }
    if let Some(emax) = schema.get("exclusiveMaximum").and_then(Value::as_f64)
        && n >= emax
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {n} >= exclusiveMaximum {emax}"),
        ));
    }
    if let Some(mult) = schema.get("multipleOf").and_then(Value::as_f64) {
        let ok = if let (Some(i_val), Some(i_div)) = (
            raw.as_i64(),
            schema.get("multipleOf").and_then(Value::as_i64),
        ) {
            i_div > 0 && i_val % i_div == 0
        } else {
            mult > 0.0 && (n / mult - (n / mult).round()).abs() < 1e-12
        };
        if !ok {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!("Number {n} is not a multiple of {mult}"),
            ));
        }
    }
}

fn validate_array_keywords(
    arr: &[Value],
    schema: &Map<String, Value>,
    catalog: Option<&Value>,
    pointer: &str,
    depth: usize,
    root_schema: &Value,
    errors: &mut Vec<CoreError>,
) {
    if let Some(min) = schema.get("minItems").and_then(Value::as_u64)
        && (arr.len() as u64) < min
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Array shorter than minItems {min}"),
        ));
    }
    if let Some(max) = schema.get("maxItems").and_then(Value::as_u64)
        && (arr.len() as u64) > max
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Array longer than maxItems {max}"),
        ));
    }
    if schema.get("uniqueItems").and_then(Value::as_bool) == Some(true) {
        for i in 0..arr.len() {
            for j in (i + 1)..arr.len() {
                if json_deep_equal(&arr[i], &arr[j]) {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        join_index(pointer, j),
                        "Array items must be unique",
                    ));
                    break;
                }
            }
        }
    }
    if let Some(item_schema) = schema.get("items") {
        for (i, item) in arr.iter().enumerate() {
            let sub = eval_schema(
                item,
                item_schema,
                catalog,
                &join_index(pointer, i),
                None,
                depth + 1,
                root_schema,
            );
            errors.extend(sub.errors);
        }
    }
    if let Some(contains_schema) = schema.get("contains") {
        let any_hit = arr.iter().enumerate().any(|(i, item)| {
            eval_schema(
                item,
                contains_schema,
                catalog,
                &join_index(pointer, i),
                None,
                depth + 1,
                root_schema,
            )
            .errors
            .is_empty()
        });
        if !any_hit {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                "Array contains no item matching 'contains' schema",
            ));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn validate_object_keywords(
    map: &Map<String, Value>,
    schema: &Map<String, Value>,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: Option<&[&str]>,
    depth: usize,
    root_schema: &Value,
    evaluated_props: &mut BTreeSet<String>,
    errors: &mut Vec<CoreError>,
) {
    if let Some(min) = schema.get("minProperties").and_then(Value::as_u64)
        && (map.len() as u64) < min
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Object has fewer than {min} properties"),
        ));
    }
    if let Some(max) = schema.get("maxProperties").and_then(Value::as_u64)
        && (map.len() as u64) > max
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Object has more than {max} properties"),
        ));
    }
    if let Some(req) = schema.get("required").and_then(Value::as_array) {
        for req_key in req.iter().filter_map(Value::as_str) {
            if !map.contains_key(req_key) {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, req_key),
                    format!("Missing required property \"{req_key}\""),
                ));
            }
        }
    }
    if let Some(pn_schema) = schema.get("propertyNames") {
        for key in map.keys() {
            let key_val = Value::String(key.clone());
            let sub = eval_schema(
                &key_val,
                pn_schema,
                catalog,
                &join_pointer(pointer, key),
                None,
                depth + 1,
                root_schema,
            );
            errors.extend(sub.errors);
        }
    }

    let props = schema.get("properties").and_then(Value::as_object);
    let pat_props = schema.get("patternProperties").and_then(Value::as_object);
    let addl = schema.get("additionalProperties");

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
                root_schema,
            );
            errors.extend(sub.errors);
        }

        if let Some(patterns) = pat_props {
            for (pat, pat_schema) in patterns {
                if matches_schema_pattern(pat, key) {
                    matched_here = true;
                    evaluated_props.insert(key.clone());
                    let sub = eval_schema(
                        prop_val,
                        pat_schema,
                        catalog,
                        &prop_ptr,
                        None,
                        depth + 1,
                        root_schema,
                    );
                    errors.extend(sub.errors);
                }
            }
        }

        if !matched_here {
            if extra_allowed_keys.is_some_and(|extra| extra.contains(&key.as_str())) {
                evaluated_props.insert(key.clone());
            } else if let Some(addl_schema) = addl {
                if addl_schema.as_bool() == Some(false) {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        prop_ptr,
                        format!("Additional property \"{key}\" is not allowed"),
                    ));
                } else {
                    evaluated_props.insert(key.clone());
                    let sub = eval_schema(
                        prop_val,
                        addl_schema,
                        catalog,
                        &prop_ptr,
                        None,
                        depth + 1,
                        root_schema,
                    );
                    errors.extend(sub.errors);
                }
            }
        }
    }

    if let Some(uneval) = schema.get("unevaluatedProperties") {
        for (key, prop_val) in map {
            if evaluated_props.contains(key) {
                continue;
            }
            if extra_allowed_keys.is_some_and(|extra| extra.contains(&key.as_str())) {
                evaluated_props.insert(key.clone());
                continue;
            }
            let prop_ptr = join_pointer(pointer, key);
            if uneval.as_bool() == Some(false) {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    prop_ptr,
                    format!("Unevaluated property \"{key}\" is not allowed"),
                ));
            } else {
                evaluated_props.insert(key.clone());
                let sub = eval_schema(
                    prop_val,
                    uneval,
                    catalog,
                    &prop_ptr,
                    None,
                    depth + 1,
                    root_schema,
                );
                errors.extend(sub.errors);
            }
        }
    }
}

/// Evaluates JSON Schema `pattern` / `patternProperties` without pulling heavy Unicode regex tables.
#[must_use]
pub fn matches_schema_pattern(pattern: &str, input: &str) -> bool {
    if pattern == UAX31_EXT_PATTERN {
        return is_valid_uax31_identifier(input);
    }
    if pattern == SINGLE_AT_PATTERN {
        return is_single_at_key(input);
    }
    if pattern == STRICT_POINTER_PATTERN {
        return is_strict_json_pointer(input, false);
    }
    Regex::new(pattern).is_ok_and(|re| re.is_match(input))
}

fn matches_single_type(value: &Value, ty: &str) -> bool {
    match ty {
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        "number" => value.is_number(),
        "integer" => {
            if value.is_i64() || value.is_u64() {
                true
            } else if let Some(f) = value.as_f64() {
                f.is_finite() && f.fract() == 0.0
            } else {
                false
            }
        }
        _ => false,
    }
}

/// JSON value deep equality matching JSON Schema semantics (`1 == 1.0`).
#[must_use]
pub fn json_deep_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(xf), Some(yf)) => xf == yf,
            _ => x == y,
        },
        (Value::Array(xs), Value::Array(ys)) => {
            xs.len() == ys.len() && xs.iter().zip(ys.iter()).all(|(x, y)| json_deep_equal(x, y))
        }
        (Value::Object(xm), Value::Object(ym)) => {
            xm.len() == ym.len()
                && xm
                    .iter()
                    .all(|(k, xv)| ym.get(k).is_some_and(|yv| json_deep_equal(xv, yv)))
        }
        _ => false,
    }
}

/// Validates JSON Schema `format` values supported by A2UI v1.0 (`date`, `time`, `date-time`, `uri`, `email`).
#[must_use]
pub fn is_valid_format(value: &str, format: &str) -> bool {
    match format {
        "date" => is_valid_iso_date(value),
        "time" => is_valid_iso_time(value),
        "date-time" => {
            let Some(idx) = value.find(['T', 't', ' ']) else {
                return false;
            };
            is_valid_iso_date(&value[..idx]) && is_valid_iso_time(&value[idx + 1..])
        }
        "uri" => is_valid_rfc3986_uri(value),
        "email" => is_valid_email(value),
        _ => false,
    }
}

#[must_use]
pub fn is_valid_email(value: &str) -> bool {
    if value.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return false;
    }
    let Some((host, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !host.is_empty() && !tld.is_empty()
}

fn is_leap_year(year: u32) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

#[must_use]
pub fn is_valid_iso_date(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let Ok(year) = s[0..4].parse::<u32>() else {
        return false;
    };
    let Ok(month) = s[5..7].parse::<u32>() else {
        return false;
    };
    let Ok(day) = s[8..10].parse::<u32>() else {
        return false;
    };
    (1..=12).contains(&month) && day >= 1 && day <= days_in_month(year, month)
}

#[must_use]
pub fn is_valid_iso_time(s: &str) -> bool {
    if s.len() < 8 {
        return false;
    }
    let bytes = s.as_bytes();
    if bytes[2] != b':' || bytes[5] != b':' {
        return false;
    }
    let Ok(hour) = s[0..2].parse::<u32>() else {
        return false;
    };
    let Ok(min) = s[3..5].parse::<u32>() else {
        return false;
    };
    let Ok(sec) = s[6..8].parse::<u32>() else {
        return false;
    };
    if hour > 23 || min > 59 || sec > 60 {
        return false;
    }
    let mut rest = &s[8..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return false;
        }
        rest = &after_dot[digits..];
    }
    if rest.is_empty() || rest == "Z" || rest == "z" {
        return true;
    }
    let rb = rest.as_bytes();
    if rb.len() == 6 && (rb[0] == b'+' || rb[0] == b'-') && rb[3] == b':' {
        let Ok(oh) = rest[1..3].parse::<u32>() else {
            return false;
        };
        let Ok(om) = rest[4..6].parse::<u32>() else {
            return false;
        };
        return oh <= 23 && om <= 59;
    }
    false
}

fn is_unreserved(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~')
}

fn is_sub_delim(b: u8) -> bool {
    matches!(
        b,
        b'!' | b'$' | b'&' | b'\'' | b'(' | b')' | b'*' | b'+' | b',' | b';' | b'='
    )
}

fn check_pct_encoded_chars(s: &str, allow: impl Fn(u8) -> bool) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return false;
            }
            i += 3;
        } else if allow(b) {
            i += 1;
        } else {
            return false;
        }
    }
    true
}

fn is_valid_rfc3986_uri(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once(':') else {
        return false;
    };
    let sb = scheme.as_bytes();
    if sb.is_empty()
        || !sb[0].is_ascii_alphabetic()
        || !sb[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return false;
    }

    let (before_hash, fragment) = match rest.split_once('#') {
        Some((b, f)) => (b, Some(f)),
        None => (rest, None),
    };
    if let Some(f) = fragment
        && !check_pct_encoded_chars(f, |b| {
            is_unreserved(b) || is_sub_delim(b) || matches!(b, b':' | b'@' | b'/' | b'?')
        })
    {
        return false;
    }

    let (hier_part, query) = match before_hash.split_once('?') {
        Some((h, q)) => (h, Some(q)),
        None => (before_hash, None),
    };
    if let Some(q) = query
        && !check_pct_encoded_chars(q, |b| {
            is_unreserved(b) || is_sub_delim(b) || matches!(b, b':' | b'@' | b'/' | b'?')
        })
    {
        return false;
    }

    if let Some(after_slashes) = hier_part.strip_prefix("//") {
        let (authority, path) = match after_slashes.find('/') {
            Some(idx) => (&after_slashes[..idx], &after_slashes[idx..]),
            None => (after_slashes, ""),
        };
        if !check_pct_encoded_chars(path, |b| {
            is_unreserved(b) || is_sub_delim(b) || matches!(b, b':' | b'@' | b'/')
        }) {
            return false;
        }
        let host_port = match authority.split_once('@') {
            Some((userinfo, hp)) => {
                if !check_pct_encoded_chars(userinfo, |b| {
                    is_unreserved(b) || is_sub_delim(b) || b == b':'
                }) {
                    return false;
                }
                hp
            }
            None => authority,
        };
        if let Some(rest_bracket) = host_port.strip_prefix('[') {
            let Some((literal, after)) = rest_bracket.split_once(']') else {
                return false;
            };
            if !after.is_empty()
                && !after
                    .strip_prefix(':')
                    .is_some_and(|p| p.bytes().all(|b| b.is_ascii_digit()))
            {
                return false;
            }
            return !literal.is_empty()
                && literal.bytes().all(|b| {
                    b.is_ascii_hexdigit()
                        || matches!(b, b':' | b'.' | b'v' | b'V' | b'-' | b'_' | b'~')
                });
        }
        let host = match host_port.split_once(':') {
            Some((h, port)) => {
                if !port.bytes().all(|b| b.is_ascii_digit()) {
                    return false;
                }
                h
            }
            None => host_port,
        };
        return check_pct_encoded_chars(host, |b| is_unreserved(b) || is_sub_delim(b));
    }

    check_pct_encoded_chars(hier_part, |b| {
        is_unreserved(b) || is_sub_delim(b) || matches!(b, b':' | b'@' | b'/')
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn common_types_reject_legacy_path_binding() {
        let ok = validate_common_type(&json!({"@path": "/user/name"}), "DataBinding", "");
        assert!(ok.is_empty());

        let bad = validate_common_type(&json!({"path": "/user/name"}), "DataBinding", "");
        assert!(!bad.is_empty());
    }

    #[test]
    fn formats_validate_uri_date_email() {
        assert!(is_valid_format("https://example.com/a?b=1#c", "uri"));
        assert!(!is_valid_format("not a uri", "uri"));
        assert!(is_valid_format("2026-12-14", "date"));
        assert!(!is_valid_format("2026-02-30", "date"));
        assert!(is_valid_format("2026-12-14T10:20:30Z", "date-time"));
        assert!(is_valid_format("user@example.com", "email"));
        assert!(!is_valid_format("bad@", "email"));
    }
}
