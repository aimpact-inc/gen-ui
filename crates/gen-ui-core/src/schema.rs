//! Zero-codegen JSON Schema Draft 2020-12 subset interpreter, single-pass text capture,
//! and A2UI v1.0 built-in `common_types`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::net::Ipv6Addr;
use std::sync::OnceLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

use crate::error::{CoreError, ErrorCode};
use crate::identifier::{is_single_at_key, is_valid_uax31_identifier};
use crate::pointer::{
    is_strict_json_pointer, is_valid_pointer_token, join_index, join_pointer, local_def_name,
    unescape_pointer_token,
};

pub const COMMON_TYPES_PREFIX: &str = "common_types.json#/$defs/";
pub const COMMON_TYPES_ABS_PREFIX: &str =
    "https://a2ui.org/specification/v1_0/common_types.json#/$defs/";

/// Closed set of JSON Schema `format` values supported by `gen-ui` at catalog registration and runtime.
pub const SUPPORTED_FORMATS: &[&str] = &["date", "time", "date-time", "uri", "email"];

/// Closed set of JSON Schema Draft 2020-12 and A2UI v1.0 catalog keywords supported by the
/// zero-codegen `gen-ui-core` engine.
pub const SUPPORTED_SCHEMA_KEYWORDS: &[&str] = &[
    "type",
    "const",
    "enum",
    "properties",
    "patternProperties",
    "propertyNames",
    "required",
    "dependentRequired",
    "additionalProperties",
    "unevaluatedProperties",
    "minProperties",
    "maxProperties",
    "prefixItems",
    "items",
    "contains",
    "minContains",
    "maxContains",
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

const NON_NEGATIVE_INT_KEYWORDS: &[&str] = &[
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
    "minContains",
    "maxContains",
];

const FINITE_NUMBER_KEYWORDS: &[&str] = &[
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
];

const UAX31_EXT_PATTERN: &str = r"^[\p{XID_Start}_][\p{XID_Continue}]*$";
const SINGLE_AT_PATTERN: &str = r"^@([^@]|$)";
const STRICT_POINTER_PATTERN: &str = r"^(/([^~/]|~[01])*)+$";

const MAX_SUBSET_DEPTH: usize = 64;
const MAX_SCHEMA_DEPTH: usize = 80;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Classification of a text-position match captured during single-pass schema evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StringMatchKind {
    String,
    NonStringText,
}

/// One string or non-string-in-text-position match captured during single-pass schema evaluation.
#[derive(Debug, Clone, PartialEq)]
pub struct SchemaEvalStringMatch {
    pub pointer: String,
    pub value: Value,
    pub kind: StringMatchKind,
}

/// Property schema fragments and required keys collected across `$ref`, `allOf`, and own `properties`.
#[derive(Debug, Clone, Default)]
pub struct EffectiveProperties<'a> {
    pub properties: BTreeMap<String, Vec<&'a Value>>,
    pub required: BTreeSet<String>,
}

/// Formats an untrusted JSON value for diagnostics without dumping untrusted arrays or objects.
#[must_use]
pub fn describe_untrusted_value(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => format_js_number(n),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\"")),
        Value::Array(_) => "<array>".to_owned(),
        Value::Object(_) => "<object>".to_owned(),
    }
}

/// Formats a `serde_json::Number` matching ECMAScript `JSON.stringify` (`-0.0` -> `"0"`,
/// integer-valued floats without `.0`).
pub(crate) fn format_js_number(n: &Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    if let Some(f) = n.as_f64() {
        if f == 0.0 {
            return "0".to_owned();
        }
        if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e21 {
            return format!("{}", f as i128);
        }
        return serde_json::to_string(n).unwrap_or_else(|_| f.to_string());
    }
    n.to_string()
}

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

fn local_section_name(ref_str: &str, prefix: &str) -> Option<String> {
    let token = ref_str.strip_prefix(prefix)?;
    if !is_valid_pointer_token(token) {
        return None;
    }
    unescape_pointer_token(token).ok()
}

fn is_schema_node(v: &Value) -> bool {
    v.is_object() || v.is_boolean()
}

/// Resolves a `$ref` against built-in common types, catalog `$defs`/`components`/`functions`,
/// or root schema `$defs` (supporting both object and boolean Draft 2020-12 schemas and
/// RFC 6901 unescaping).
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
            .filter(|v| is_schema_node(v))
        {
            return Some(hit);
        }
        if let Some(hit) = root_schema
            .and_then(|r| r.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|defs| defs.get(&def_name))
            .filter(|v| is_schema_node(v))
        {
            return Some(hit);
        }
        if let Some(hit) = builtin_common_defs()
            .get(&def_name)
            .filter(|v| is_schema_node(v))
        {
            return Some(hit);
        }
        return None;
    }
    if let Some(comp_name) = local_section_name(ref_str, "#/components/") {
        return catalog
            .and_then(|c| c.get("components"))
            .and_then(Value::as_object)
            .and_then(|comps| comps.get(&comp_name))
            .filter(|v| is_schema_node(v));
    }
    if let Some(fn_name) = local_section_name(ref_str, "#/functions/") {
        return catalog
            .and_then(|c| c.get("functions"))
            .and_then(Value::as_object)
            .and_then(|fns| fns.get(&fn_name))
            .filter(|v| is_schema_node(v));
    }
    if ref_str == "catalog.json#/$defs/anyComponent" {
        return catalog
            .and_then(|c| c.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|defs| defs.get("anyComponent"))
            .filter(|v| is_schema_node(v));
    }
    if ref_str == "catalog.json#/$defs/anyFunction" {
        return catalog
            .and_then(|c| c.get("$defs"))
            .and_then(Value::as_object)
            .and_then(|defs| defs.get("anyFunction"))
            .filter(|v| is_schema_node(v));
    }
    None
}

/// Extracts a non-negative integer value from JSON `u64`, non-negative `i64`, or exact finite
/// float-encoded safe integers (e.g. `1.0`). Shared across subset checks and runtime evaluation.
fn as_non_negative_u64(v: &Value) -> Option<u64> {
    let n = v.as_number()?;
    if let Some(u) = n.as_u64() {
        Some(u)
    } else if let Some(i) = n.as_i64() {
        u64::try_from(i).ok()
    } else if let Some(f) = n.as_f64() {
        if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (MAX_SAFE_INTEGER as f64) {
            Some(f as u64)
        } else {
            None
        }
    } else {
        None
    }
}

fn is_positive_safe_integer_value(v: &Value) -> bool {
    as_non_negative_u64(v).is_some_and(|u| (1..=MAX_SAFE_INTEGER).contains(&u))
}

/// Validates at catalog registration time that `raw_schema` uses only the supported zero-codegen
/// JSON Schema Draft 2020-12 subset, valid patterns/formats/bounds, and resolvable `$ref`s.
pub fn validate_supported_schema_subset(
    raw_schema: &Value,
    catalog: &Value,
    pointer: &str,
    errors: &mut Vec<CoreError>,
    depth: usize,
    root_schema: Option<&Value>,
) {
    if depth > MAX_SUBSET_DEPTH {
        errors.push(CoreError::recursion(
            pointer,
            "Catalog schema nesting exceeds supported depth limit",
        ));
        return;
    }
    if raw_schema.is_boolean() {
        return;
    }
    let Some(obj) = raw_schema.as_object() else {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            "Schema node must be an object or boolean",
        ));
        return;
    };
    let effective_root = root_schema.unwrap_or(raw_schema);

    for key in obj.keys() {
        if !SUPPORTED_SCHEMA_KEYWORDS.contains(&key.as_str()) {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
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
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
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
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "type"),
                format!(
                    "Invalid JSON Schema type {}",
                    describe_untrusted_value(type_val)
                ),
            ));
        }
    }

    if let Some(pat_val) = obj.get("pattern")
        && !pat_val.as_str().is_some_and(is_valid_schema_pattern)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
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
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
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
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            join_pointer(pointer, "enum"),
            "enum must be a non-empty array",
        ));
    }

    if let Some(req_val) = obj.get("required")
        && !req_val
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string))
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            join_pointer(pointer, "required"),
            "required must be an array of strings",
        ));
    }

    if let Some(dep_req_val) = obj.get("dependentRequired") {
        let dep_ptr = join_pointer(pointer, "dependentRequired");
        if let Some(dep_map) = dep_req_val.as_object() {
            for (trigger, reqs_val) in dep_map {
                if !reqs_val
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_string))
                {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        join_pointer(&dep_ptr, trigger),
                        format!("dependentRequired[\"{trigger}\"] must be an array of strings"),
                    ));
                }
            }
        } else {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                dep_ptr,
                "dependentRequired must be an object",
            ));
        }
    }

    if let Some(unique_val) = obj.get("uniqueItems")
        && !unique_val.is_boolean()
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            join_pointer(pointer, "uniqueItems"),
            "uniqueItems must be a boolean",
        ));
    }

    for &int_key in NON_NEGATIVE_INT_KEYWORDS {
        if let Some(val) = obj.get(int_key)
            && as_non_negative_u64(val).is_none()
        {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, int_key),
                format!("{int_key} must be a non-negative integer"),
            ));
        }
    }

    for &num_key in FINITE_NUMBER_KEYWORDS {
        if let Some(val) = obj.get(num_key)
            && !val.as_f64().is_some_and(f64::is_finite)
        {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, num_key),
                format!("{num_key} must be a finite number"),
            ));
        }
    }

    if let Some(mult_val) = obj.get("multipleOf")
        && !is_positive_safe_integer_value(mult_val)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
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
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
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
                if !is_valid_schema_pattern(pat) {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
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
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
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

    for list_key in ["oneOf", "anyOf", "allOf", "prefixItems"] {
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
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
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
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                defs_ptr,
                "$defs must be an object",
            ));
        }
    }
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
    extra_allowed_keys: Option<&[&str]>,
) -> (Vec<CoreError>, Vec<SchemaEvalStringMatch>) {
    let res = eval_schema(
        value,
        schema,
        catalog,
        pointer,
        extra_allowed_keys,
        0,
        schema,
        true,
        false,
        false,
    );
    (res.errors, res.matches)
}

/// Zero-clone closed component/object evaluation equivalent to
/// `{ "allOf": [schema], "unevaluatedProperties": false }` while keeping `schema` as
/// `root_schema` so component-local `$defs` resolve properly.
#[must_use]
pub fn validate_closed_object_schema(
    value: &Value,
    schema: &Value,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: &[&str],
    collect_text: bool,
) -> (Vec<CoreError>, Vec<SchemaEvalStringMatch>) {
    let mut res = eval_schema(
        value,
        schema,
        catalog,
        pointer,
        Some(extra_allowed_keys),
        0,
        schema,
        collect_text,
        false,
        false,
    );
    let already_closed = schema.as_object().is_some_and(|obj| {
        obj.get("unevaluatedProperties").and_then(Value::as_bool) == Some(false)
            || obj.get("additionalProperties").and_then(Value::as_bool) == Some(false)
    });
    if !already_closed && let Some(map) = value.as_object() {
        for key in map.keys() {
            if res.evaluated_props.contains(key) || extra_allowed_keys.contains(&key.as_str()) {
                continue;
            }
            res.errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, key),
                format!("Unexpected property \"{key}\""),
            ));
        }
    }
    (res.errors, res.matches)
}

/// Validates a JSON value against a named built-in A2UI v1.0 common type.
#[must_use]
pub fn validate_common_type(value: &Value, type_name: &str, pointer: &str) -> Vec<CoreError> {
    validate_common_type_with_catalog(value, type_name, None, pointer)
}

/// Validates a JSON value against a named built-in A2UI v1.0 common type, with optional catalog
/// context for `$ref` resolution.
#[must_use]
pub fn validate_common_type_with_catalog(
    value: &Value,
    type_name: &str,
    catalog: Option<&Value>,
    pointer: &str,
) -> Vec<CoreError> {
    let Some(schema) = builtin_common_defs().get(type_name) else {
        return vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!(
                "Unknown A2UI v1.0 common type definition {}",
                describe_untrusted_value(&Value::String(type_name.to_owned()))
            ),
        )];
    };
    validate_value_against_schema(value, schema, catalog, pointer, None)
}

/// Collects all property schema fragments contributed by `schema` via `$ref` and `allOf`.
#[must_use]
pub fn collect_effective_properties<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
) -> BTreeMap<String, Vec<&'a Value>> {
    collect_effective_properties_and_required(schema, catalog).properties
}

/// Collects all property schema fragments and required keys contributed by `schema` via `$ref`,
/// `allOf`, and own `properties` (passing `Some(schema)` as `root_schema` and deduplicating
/// fragments by pointer identity).
#[must_use]
pub fn collect_effective_properties_and_required<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
) -> EffectiveProperties<'a> {
    collect_effective_properties_with_root(schema, catalog, schema)
}

pub(crate) fn collect_effective_properties_with_root<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    root: &'a Value,
) -> EffectiveProperties<'a> {
    let mut out = EffectiveProperties::default();
    let mut seen: BTreeSet<usize> = BTreeSet::new();
    collect_props_and_req_rec(schema, catalog, root, &mut seen, &mut out, 0);
    out
}

fn collect_props_and_req_rec<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    root: &'a Value,
    seen: &mut BTreeSet<usize>,
    out: &mut EffectiveProperties<'a>,
    depth: usize,
) {
    if depth > 40 {
        return;
    }
    let Some(obj) = schema.as_object() else {
        return;
    };
    let ptr_id = std::ptr::from_ref(schema) as usize;
    if !seen.insert(ptr_id) {
        return;
    }
    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str)
        && let Some(resolved) = resolve_schema_ref(ref_str, catalog, Some(root))
    {
        collect_props_and_req_rec(resolved, catalog, root, seen, out, depth + 1);
    }
    if let Some(all_of) = obj.get("allOf").and_then(Value::as_array) {
        for branch in all_of {
            collect_props_and_req_rec(branch, catalog, root, seen, out, depth + 1);
        }
    }
    if let Some(properties) = obj.get("properties").and_then(Value::as_object) {
        for (k, v) in properties {
            let list = out.properties.entry(k.clone()).or_default();
            if !list.iter().any(|existing| std::ptr::eq(*existing, v)) {
                list.push(v);
            }
        }
    }
    if let Some(req) = obj.get("required").and_then(Value::as_array) {
        for r in req {
            if let Some(s) = r.as_str() {
                out.required.insert(s.to_owned());
            }
        }
    }
}

// --- Schema evaluation + single-pass text capture -----------------------------------------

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

struct EvalResult {
    errors: Vec<CoreError>,
    evaluated_props: BTreeSet<String>,
    matches: Vec<SchemaEvalStringMatch>,
}

#[allow(clippy::too_many_arguments)]
fn eval_schema(
    value: &Value,
    schema: &Value,
    catalog: Option<&Value>,
    pointer: &str,
    extra_allowed_keys: Option<&[&str]>,
    depth: usize,
    root_schema: &Value,
    collect_text: bool,
    in_dynamic_string: bool,
    in_non_text_ref: bool,
) -> EvalResult {
    let mut evaluated_props = BTreeSet::new();
    let mut matches = Vec::new();

    if depth > MAX_SCHEMA_DEPTH {
        return EvalResult {
            errors: vec![CoreError::recursion(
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
                vec![CoreError::validation(
                    ErrorCode::SchemaInvalid,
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
            errors: vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                "Schema node must be an object or boolean",
            )],
            evaluated_props,
            matches,
        };
    };

    let mut errors = Vec::new();
    let has_ref = obj.get("$ref").and_then(Value::as_str);

    if let Some(ref_str) = has_ref {
        match resolve_schema_ref(ref_str, catalog, Some(root_schema)) {
            Some(resolved) => {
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
                    root_schema,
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
            None => {
                return EvalResult {
                    errors: vec![CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        pointer,
                        format!("Unresolved $ref \"{ref_str}\""),
                    )],
                    evaluated_props,
                    matches,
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
            false,
            false,
            false,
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
                collect_text,
                in_dynamic_string,
                in_non_text_ref,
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
            if collect_text {
                matches.extend(only.matches);
            }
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
                collect_text,
                in_dynamic_string,
                in_non_text_ref,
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
            root_schema,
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
                    root_schema,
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
                root_schema,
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

    if let Some(expected) = obj.get("const")
        && !json_deep_equal(value, expected)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Expected const {}", describe_untrusted_value(expected)),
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
        let allowed: Vec<&str> = match type_val {
            Value::String(t) => vec![t.as_str()],
            Value::Array(arr) => arr.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        if !allowed.iter().any(|t| matches_single_type(value, t)) {
            let display_type = allowed.join(" | ");
            let disp_ptr = if pointer.is_empty() { "/" } else { pointer };
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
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
        validate_string_keywords(s, obj, pointer, &mut errors);
    }

    if let Some(num) = value.as_number()
        && value.as_f64().is_some_and(f64::is_finite)
    {
        validate_number_keywords(num, obj, pointer, &mut errors);
    }

    if let Some(arr) = value.as_array() {
        validate_array_keywords(
            arr,
            obj,
            catalog,
            pointer,
            depth,
            root_schema,
            has_ref.is_none(),
            collect_text,
            in_non_text_ref,
            &mut errors,
            &mut matches,
        );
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
            has_ref.is_none(),
            collect_text,
            in_non_text_ref,
            &mut evaluated_props,
            &mut errors,
            &mut matches,
        );
    }

    EvalResult {
        errors,
        evaluated_props,
        matches,
    }
}

fn validate_string_keywords(
    s: &str,
    schema: &Map<String, Value>,
    pointer: &str,
    errors: &mut Vec<CoreError>,
) {
    let min_len = schema.get("minLength").and_then(as_non_negative_u64);
    let max_len = schema.get("maxLength").and_then(as_non_negative_u64);
    if min_len.is_some() || max_len.is_some() {
        let cp_len = s.chars().count() as u64;
        if let Some(min) = min_len
            && cp_len < min
        {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!("String shorter than minLength {min}"),
            ));
        }
        if let Some(max) = max_len
            && cp_len > max
        {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!("String longer than maxLength {max}"),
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
    num: &Number,
    schema: &Map<String, Value>,
    pointer: &str,
    errors: &mut Vec<CoreError>,
) {
    if let Some(min) = schema.get("minimum").and_then(Value::as_number)
        && compare_json_numbers(num, min) == Some(Ordering::Less)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {num} < minimum {min}"),
        ));
    }
    if let Some(max) = schema.get("maximum").and_then(Value::as_number)
        && compare_json_numbers(num, max) == Some(Ordering::Greater)
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {num} > maximum {max}"),
        ));
    }
    if let Some(emin) = schema.get("exclusiveMinimum").and_then(Value::as_number)
        && matches!(
            compare_json_numbers(num, emin),
            Some(Ordering::Less | Ordering::Equal)
        )
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {num} <= exclusiveMinimum {emin}"),
        ));
    }
    if let Some(emax) = schema.get("exclusiveMaximum").and_then(Value::as_number)
        && matches!(
            compare_json_numbers(num, emax),
            Some(Ordering::Greater | Ordering::Equal)
        )
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Number {num} >= exclusiveMaximum {emax}"),
        ));
    }
    if let Some(div_val) = schema.get("multipleOf")
        && !div_val
            .as_number()
            .is_some_and(|div| is_exact_multiple_of(num, div))
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!(
                "Number {num} is not an exact multiple of {}",
                describe_untrusted_value(div_val)
            ),
        ));
    }
}

#[allow(clippy::too_many_arguments)]
fn validate_array_keywords(
    arr: &[Value],
    schema: &Map<String, Value>,
    catalog: Option<&Value>,
    pointer: &str,
    depth: usize,
    root_schema: &Value,
    no_ref: bool,
    collect_text: bool,
    in_non_text_ref: bool,
    errors: &mut Vec<CoreError>,
    matches: &mut Vec<SchemaEvalStringMatch>,
) {
    if let Some(min) = schema.get("minItems").and_then(as_non_negative_u64)
        && (arr.len() as u64) < min
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Array shorter than minItems {min}"),
        ));
    }
    if let Some(max) = schema.get("maxItems").and_then(as_non_negative_u64)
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

    let prefix_len = if let Some(prefix_schemas) =
        schema.get("prefixItems").and_then(Value::as_array)
    {
        for (i, (item, item_schema)) in arr.iter().zip(prefix_schemas.iter()).enumerate() {
            let sub = eval_schema(
                item,
                item_schema,
                catalog,
                &join_index(pointer, i),
                None,
                depth + 1,
                root_schema,
                collect_text,
                false,
                in_non_text_ref,
            );
            errors.extend(sub.errors);
            if collect_text {
                matches.extend(sub.matches);
            }
        }
        prefix_schemas.len()
    } else {
        0
    };

    if let Some(item_schema) = schema.get("items") {
        for (i, item) in arr.iter().enumerate().skip(prefix_len) {
            let sub = eval_schema(
                item,
                item_schema,
                catalog,
                &join_index(pointer, i),
                None,
                depth + 1,
                root_schema,
                collect_text,
                false,
                in_non_text_ref,
            );
            errors.extend(sub.errors);
            if collect_text {
                matches.extend(sub.matches);
            }
        }
    } else if collect_text && !in_non_text_ref && no_ref {
        for (i, item) in arr.iter().enumerate().skip(prefix_len) {
            collect_literal_strings(item, &join_index(pointer, i), matches, 0);
        }
    }

    if let Some(contains_schema) = schema.get("contains") {
        let hits = arr
            .iter()
            .enumerate()
            .filter(|(i, item)| {
                eval_schema(
                    item,
                    contains_schema,
                    catalog,
                    &join_index(pointer, *i),
                    None,
                    depth + 1,
                    root_schema,
                    false,
                    false,
                    false,
                )
                .errors
                .is_empty()
            })
            .count() as u64;
        let min_contains = schema
            .get("minContains")
            .and_then(as_non_negative_u64)
            .unwrap_or(1);
        if hits < min_contains {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                if min_contains == 1 {
                    "Array contains no item matching 'contains' schema".to_owned()
                } else {
                    format!(
                        "Array has {hits} item(s) matching 'contains' schema (minContains {min_contains})"
                    )
                },
            ));
        }
        if let Some(max_contains) = schema.get("maxContains").and_then(as_non_negative_u64)
            && hits > max_contains
        {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!(
                    "Array has {hits} item(s) matching 'contains' schema (maxContains {max_contains})"
                ),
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
    no_ref: bool,
    collect_text: bool,
    in_non_text_ref: bool,
    evaluated_props: &mut BTreeSet<String>,
    errors: &mut Vec<CoreError>,
    matches: &mut Vec<SchemaEvalStringMatch>,
) {
    if let Some(min) = schema.get("minProperties").and_then(as_non_negative_u64)
        && (map.len() as u64) < min
    {
        errors.push(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            format!("Object has fewer than {min} properties"),
        ));
    }
    if let Some(max) = schema.get("maxProperties").and_then(as_non_negative_u64)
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
    if let Some(dep_req) = schema.get("dependentRequired").and_then(Value::as_object) {
        for (trigger, reqs_val) in dep_req {
            if !map.contains_key(trigger) {
                continue;
            }
            if let Some(reqs) = reqs_val.as_array() {
                for req_key in reqs.iter().filter_map(Value::as_str) {
                    if !map.contains_key(req_key) {
                        errors.push(CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            join_pointer(pointer, req_key),
                            format!(
                                "Property \"{trigger}\" requires dependent property \"{req_key}\""
                            ),
                        ));
                    }
                }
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
                false,
                false,
                false,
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
                collect_text,
                false,
                in_non_text_ref,
            );
            errors.extend(sub.errors);
            if collect_text {
                matches.extend(sub.matches);
            }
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
            if extra_allowed_keys.is_some_and(|extra| extra.contains(&key.as_str())) {
                evaluated_props.insert(key.clone());
            } else if let Some(addl_schema) = addl {
                if addl_schema.as_bool() == Some(false) {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        prop_ptr,
                        format!("Unexpected property \"{key}\""),
                    ));
                } else if addl_schema.as_bool() == Some(true) {
                    evaluated_props.insert(key.clone());
                    if collect_text && !in_non_text_ref {
                        collect_literal_strings(prop_val, &prop_ptr, matches, 0);
                    }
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
                    format!("Unexpected property \"{key}\""),
                ));
            } else if uneval.as_bool() == Some(true) {
                // Draft 2020-12 §11.3: unevaluatedProperties: true marks the key evaluated.
                evaluated_props.insert(key.clone());
                if collect_text && !in_non_text_ref {
                    collect_literal_strings(prop_val, &prop_ptr, matches, 0);
                }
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
        && no_ref
        && !schema.contains_key("additionalProperties")
    {
        for (key, prop_val) in map {
            if evaluated_props.contains(key)
                || extra_allowed_keys.is_some_and(|extra| extra.contains(&key.as_str()))
            {
                continue;
            }
            collect_literal_strings(prop_val, &join_pointer(pointer, key), matches, 0);
        }
    }
}

/// Validates whether `pattern` is accepted by [`matches_schema_pattern`] without pulling heavy
/// Unicode regex tables.
#[must_use]
pub fn is_valid_schema_pattern(pattern: &str) -> bool {
    if pattern == UAX31_EXT_PATTERN
        || pattern == SINGLE_AT_PATTERN
        || pattern == STRICT_POINTER_PATTERN
    {
        return true;
    }
    Regex::new(pattern).is_ok()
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
        "number" => value.as_f64().is_some_and(f64::is_finite),
        "integer" => {
            value.is_i64()
                || value.is_u64()
                || value
                    .as_f64()
                    .is_some_and(|f| f.is_finite() && f.fract() == 0.0)
        }
        _ => false,
    }
}

fn number_as_exact_i128(n: &Number) -> Option<i128> {
    if let Some(i) = n.as_i64() {
        Some(i128::from(i))
    } else {
        n.as_u64().map(i128::from)
    }
}

/// Compares an exact `i128` (in `i64::MIN..=u64::MAX`) against an `f64` with zero precision loss.
fn cmp_i128_f64(ix: i128, yf: f64) -> Option<Ordering> {
    if yf.is_nan() {
        return None;
    }
    // Both -2^63 and 2^64 are exact in IEEE-754 binary64.
    const MIN_I64_F64: f64 = -9_223_372_036_854_775_808.0; // -2^63
    const TWO_POW_64_F64: f64 = 18_446_744_073_709_551_616.0; // 2^64
    if yf < MIN_I64_F64 {
        return Some(Ordering::Greater);
    }
    if yf >= TWO_POW_64_F64 {
        return Some(Ordering::Less);
    }
    let iy = yf.trunc() as i128;
    match ix.cmp(&iy) {
        Ordering::Less => Some(Ordering::Less),
        Ordering::Greater => Some(Ordering::Greater),
        Ordering::Equal => {
            let frac = yf.fract();
            if frac == 0.0 {
                Some(Ordering::Equal)
            } else if frac > 0.0 {
                Some(Ordering::Less)
            } else {
                Some(Ordering::Greater)
            }
        }
    }
}

/// Exact JSON Schema numeric comparison preserving precision for integers > 2^53 while keeping
/// `1 == 1.0` and `-0.0 == 0.0`.
fn compare_json_numbers(a: &Number, b: &Number) -> Option<Ordering> {
    match (number_as_exact_i128(a), number_as_exact_i128(b)) {
        (Some(ia), Some(ib)) => Some(ia.cmp(&ib)),
        (Some(ia), None) => cmp_i128_f64(ia, b.as_f64()?),
        (None, Some(ib)) => cmp_i128_f64(ib, a.as_f64()?).map(Ordering::reverse),
        (None, None) => {
            let fa = a.as_f64()?;
            let fb = b.as_f64()?;
            if fa == fb {
                Some(Ordering::Equal)
            } else {
                fa.partial_cmp(&fb)
            }
        }
    }
}

/// Computes `|n| mod divisor` for any exact finite integer `f64` using IEEE-754 binary64
/// mantissa/exponent decomposition (exact for every integer float including `>= 2^127`).
fn exact_f64_int_rem(n: f64, divisor: u64) -> u64 {
    if n == 0.0 {
        return 0;
    }
    let bits = n.abs().to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32 - 1023;
    let mantissa = (bits & ((1u64 << 52) - 1)) | (1u64 << 52);
    if exp < 52 {
        let val = mantissa >> (52 - exp);
        return val % divisor;
    }
    let shift = (exp - 52) as u32;
    let d = u128::from(divisor);
    let mut rem = u128::from(mantissa) % d;
    let mut base: u128 = 2 % d;
    let mut pow: u128 = 1 % d;
    let mut e = shift;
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

fn mul_mod_u128(mut a: u128, mut b: u128, m: u128) -> u128 {
    if m <= 1 {
        return 0;
    }
    a %= m;
    b %= m;
    let mut res = 0u128;
    while b > 0 {
        if b & 1 == 1 {
            res = if res >= m - a { res - (m - a) } else { res + a };
        }
        a = if a >= m - a { a - (m - a) } else { a + a };
        b >>= 1;
    }
    res
}

fn pow_mod_u128(mut base: u128, mut exp: u64, m: u128) -> u128 {
    if m <= 1 {
        return 0;
    }
    let mut res = 1u128;
    base %= m;
    while exp > 0 {
        if exp & 1 == 1 {
            res = mul_mod_u128(res, base, m);
        }
        base = mul_mod_u128(base, base, m);
        exp >>= 1;
    }
    res
}

/// Parses a JSON decimal number string into `(mantissa, exp10)` such that `|n| = mantissa * 10^exp10`,
/// with `mantissa == 0` iff zero and `mantissa % 10 != 0` otherwise.
fn parse_decimal_abs(s: &str) -> Option<(u128, i32)> {
    let s = s
        .strip_prefix('-')
        .or_else(|| s.strip_prefix('+'))
        .unwrap_or(s);
    let (coeff, exp_part) = match s.find(['e', 'E']) {
        Some(idx) => (&s[..idx], Some(&s[idx + 1..])),
        None => (s, None),
    };
    let mut exp10: i32 = match exp_part {
        Some(e) => e.parse::<i32>().ok()?,
        None => 0,
    };
    let (int_part, frac_part) = match coeff.split_once('.') {
        Some((i, f)) => (i, f),
        None => (coeff, ""),
    };
    if (int_part.is_empty() && frac_part.is_empty())
        || !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    exp10 = exp10.checked_sub(i32::try_from(frac_part.len()).ok()?)?;

    let mut digits = String::with_capacity(int_part.len() + frac_part.len());
    for b in int_part.bytes().chain(frac_part.bytes()) {
        if digits.is_empty() && b == b'0' {
            continue;
        }
        digits.push(b as char);
    }
    if digits.is_empty() {
        return Some((0, 0));
    }
    let trimmed_len = digits.trim_end_matches('0').len();
    let trailing_zeros = digits.len() - trimmed_len;
    digits.truncate(trimmed_len);
    exp10 = exp10.checked_add(i32::try_from(trailing_zeros).ok()?)?;

    let mantissa = digits.parse::<u128>().ok()?;
    Some((mantissa, exp10))
}

/// Exact zero-epsilon `multipleOf` check supporting arbitrary integer divisors via IEEE-754
/// mantissa/exponent math and positive fractional divisors via exact decimal rational parsing.
fn is_exact_multiple_of(value: &Number, divisor: &Number) -> bool {
    if !divisor.as_f64().is_some_and(|f| f.is_finite() && f > 0.0) {
        return false;
    }

    const TWO_POW_64_F64: f64 = 18_446_744_073_709_551_616.0;
    let div_u64 = if let Some(u) = divisor.as_u64() {
        (u > 0).then_some(u)
    } else if let Some(i) = divisor.as_i64() {
        u64::try_from(i).ok().filter(|&u| u > 0)
    } else if let Some(f) = divisor.as_f64() {
        if f.is_finite() && f >= 1.0 && f.fract() == 0.0 && f < TWO_POW_64_F64 {
            Some(f as u64)
        } else {
            None
        }
    } else {
        None
    };

    if let Some(d) = div_u64 {
        if let Some(i) = value.as_i64() {
            return i128::from(i) % i128::from(d) == 0;
        }
        if let Some(u) = value.as_u64() {
            return u % d == 0;
        }
        if let Some(n) = value.as_f64() {
            if !n.is_finite() {
                return false;
            }
            if n == 0.0 {
                return true;
            }
            if n.fract() != 0.0 {
                return false;
            }
            return exact_f64_int_rem(n, d) == 0;
        }
        return false;
    }

    // Positive fractional (or >= 2^64) divisor: exact base-10 rational check, zero epsilon.
    let Some((m_v, e_v)) = parse_decimal_abs(&value.to_string()) else {
        return false;
    };
    let Some((m_d, e_d)) = parse_decimal_abs(&divisor.to_string()) else {
        return false;
    };
    if m_d == 0 {
        return false;
    }
    if m_v == 0 {
        return true;
    }
    let delta = i64::from(e_v) - i64::from(e_d);
    if delta < 0 {
        // Since m_v has no trailing decimal zeros, 10^(-delta) can never divide m_v.
        return false;
    }
    let pow10 = pow_mod_u128(10, delta as u64, m_d);
    mul_mod_u128(m_v, pow10, m_d) == 0
}

/// JSON value deep equality matching JSON Schema semantics (`1 == 1.0`, `-0.0 == 0.0`, exact > 2^53).
#[must_use]
pub fn json_deep_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => {
            compare_json_numbers(x, y) == Some(Ordering::Equal)
        }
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
    if bytes.len() != 10
        || !bytes.is_ascii()
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes[0..4].iter().all(u8::is_ascii_digit)
        || !bytes[5..7].iter().all(u8::is_ascii_digit)
        || !bytes[8..10].iter().all(u8::is_ascii_digit)
    {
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
    let bytes = s.as_bytes();
    if bytes.len() < 8
        || !bytes.is_ascii()
        || bytes[2] != b':'
        || bytes[5] != b':'
        || !bytes[0..2].iter().all(u8::is_ascii_digit)
        || !bytes[3..5].iter().all(u8::is_ascii_digit)
        || !bytes[6..8].iter().all(u8::is_ascii_digit)
    {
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
    if rb.len() == 6
        && (rb[0] == b'+' || rb[0] == b'-')
        && rb[3] == b':'
        && rb[1..3].iter().all(u8::is_ascii_digit)
        && rb[4..6].iter().all(u8::is_ascii_digit)
    {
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

/// Validates an RFC 3986 §3.2.2 `IPvFuture` host literal (`"v" 1*HEXDIG "." 1*( unreserved / sub-delims / ":" )`).
#[must_use]
pub fn is_valid_rfc3986_ipvfuture(literal: &str) -> bool {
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
        && rest
            .bytes()
            .all(|b| is_unreserved(b) || is_sub_delim(b) || b == b':')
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
            return literal.parse::<Ipv6Addr>().is_ok() || is_valid_rfc3986_ipvfuture(literal);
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

    #[test]
    fn format_uri_ipvfuture_ipv6_and_ascii_safe_date_time() {
        // RFC 3986 §3.2.2 IPvFuture and IPv6 literals
        for good in [
            "https://[v1.foo]/",
            "https://[V1.foo]/",
            "https://[v1.a+b]/",
            "https://[v1a.foo:bar]/",
            "https://[::1]:8080/a",
            "https://[::ffff:192.0.2.128]/test",
            "https://example.com/%20ok?q=1&b=%2F#f%201",
        ] {
            assert!(is_valid_format(good, "uri"), "expected valid URI: {good}");
        }
        for bad in [
            "https://[::1::2]/",
            "https://[---]/",
            "https://[v]/",
            "https://[v1.]/",
            "https://[v.foo]/",
            "https://[1:2:3:4:5:6:7:8:9]/",
            "https://[bad::ipv6::1]/",
        ] {
            assert!(!is_valid_format(bad, "uri"), "expected invalid URI: {bad}");
        }

        // UTF-8 panic regression and leading '+' rejection in date/time
        assert!(!is_valid_iso_time("12:34:€"));
        assert!(!is_valid_iso_date("2026-01-€"));
        assert!(!is_valid_iso_date("+026-+5-+1"));
        assert!(!is_valid_iso_time("+1:+2:+3"));
        assert!(!is_valid_iso_time("12:34:56++1:+2"));
        assert!(is_valid_iso_time("12:34:56"));
        assert!(is_valid_iso_time("12:34:56.789+05:30"));

        // Unsupported format "uuid" rejected by subset validator
        let mut errs = Vec::new();
        let cat = json!({});
        validate_supported_schema_subset(
            &json!({"type": "string", "format": "uuid"}),
            &cat,
            "/x",
            &mut errs,
            0,
            None,
        );
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].pointer, "/x/format");
    }

    #[test]
    fn dependent_required_subset_and_runtime() {
        let cat = json!({});
        let schema = json!({
            "type": "object",
            "properties": {
                "credit_card": { "type": "string" },
                "billing_address": { "type": "string" },
                "cvv": { "type": "string" }
            },
            "dependentRequired": {
                "credit_card": ["billing_address", "cvv"]
            }
        });
        let mut errs = Vec::new();
        validate_supported_schema_subset(&schema, &cat, "", &mut errs, 0, None);
        assert!(errs.is_empty());

        // Trigger absent -> ok
        assert!(validate_value_against_schema(&json!({}), &schema, None, "", None).is_empty());
        // Trigger present, all required present -> ok
        assert!(
            validate_value_against_schema(
                &json!({"credit_card": "4111", "billing_address": "1 Main", "cvv": "123"}),
                &schema,
                None,
                "",
                None
            )
            .is_empty()
        );
        // Trigger present, dependent keys missing -> reported at dependent key pointers
        let run_errs = validate_value_against_schema(
            &json!({"credit_card": "4111"}),
            &schema,
            None,
            "/form",
            None,
        );
        assert_eq!(run_errs.len(), 2);
        assert_eq!(run_errs[0].pointer, "/form/billing_address");
        assert_eq!(run_errs[1].pointer, "/form/cvv");

        // Invalid dependentRequired shapes rejected at subset validation
        let mut bad_errs = Vec::new();
        validate_supported_schema_subset(
            &json!({"dependentRequired": {"a": [123]}}),
            &cat,
            "",
            &mut bad_errs,
            0,
            None,
        );
        assert_eq!(bad_errs.len(), 1);
        assert_eq!(bad_errs[0].pointer, "/dependentRequired/a");

        // dependentSchemas MUST remain rejected
        let mut ds_errs = Vec::new();
        validate_supported_schema_subset(
            &json!({"dependentSchemas": {"a": {"required": ["b"]}}}),
            &cat,
            "",
            &mut ds_errs,
            0,
            None,
        );
        assert_eq!(ds_errs.len(), 1);
        assert_eq!(ds_errs[0].pointer, "/dependentSchemas");
    }

    #[test]
    fn prefix_items_and_items_offset_with_text_capture() {
        let cat = json!({});
        let schema = json!({
            "type": "array",
            "prefixItems": [
                { "type": "string" },
                { "type": "number" }
            ],
            "items": { "type": "boolean" }
        });
        let mut sub_errs = Vec::new();
        validate_supported_schema_subset(&schema, &cat, "", &mut sub_errs, 0, None);
        assert!(sub_errs.is_empty());

        // Shorter than prefix, exact prefix, and tail matching items
        assert!(validate_value_against_schema(&json!(["hi"]), &schema, None, "", None).is_empty());
        assert!(
            validate_value_against_schema(&json!(["hi", 42]), &schema, None, "", None).is_empty()
        );
        assert!(
            validate_value_against_schema(&json!(["hi", 42, true, false]), &schema, None, "", None)
                .is_empty()
        );

        // Wrong prefix item
        let e0 = validate_value_against_schema(&json!([123, 42]), &schema, None, "/arr", None);
        assert_eq!(e0.len(), 1);
        assert_eq!(e0[0].pointer, "/arr/0");

        // Wrong tail item (index >= prefix_len)
        let e2 = validate_value_against_schema(
            &json!(["hi", 42, "not-bool"]),
            &schema,
            None,
            "/arr",
            None,
        );
        assert_eq!(e2.len(), 1);
        assert_eq!(e2[0].pointer, "/arr/2");

        // Closed tuple (items: false)
        let tuple_schema = json!({
            "type": "array",
            "prefixItems": [{ "type": "string" }, { "type": "number" }],
            "items": false
        });
        assert!(
            validate_value_against_schema(&json!(["ok", 1]), &tuple_schema, None, "", None)
                .is_empty()
        );
        let extra =
            validate_value_against_schema(&json!(["ok", 1, "extra"]), &tuple_schema, None, "/t", None);
        assert_eq!(extra.len(), 1);
        assert_eq!(extra[0].pointer, "/t/2");

        // Single-pass text capture on prefixItems + omitted items fallback
        let open_tuple = json!({
            "type": "array",
            "prefixItems": [
                { "$ref": "common_types.json#/$defs/DynamicString" },
                { "$ref": "common_types.json#/$defs/ComponentId" }
            ]
        });
        let (errs, matches) = validate_value_against_schema_with_text(
            &json!(["lead", "cid_1", "tail_str"]),
            &open_tuple,
            None,
            "/tup",
            None,
        );
        assert!(errs.is_empty());
        let captured: BTreeMap<&str, StringMatchKind> = matches
            .iter()
            .map(|m| (m.pointer.as_str(), m.kind))
            .collect();
        assert_eq!(captured.len(), 2);
        assert_eq!(captured.get("/tup/0"), Some(&StringMatchKind::String));
        assert!(!captured.contains_key("/tup/1"));
        assert_eq!(captured.get("/tup/2"), Some(&StringMatchKind::String));

        // Empty prefixItems rejected by subset check
        let mut empty_errs = Vec::new();
        validate_supported_schema_subset(
            &json!({"prefixItems": []}),
            &cat,
            "",
            &mut empty_errs,
            0,
            None,
        );
        assert_eq!(empty_errs.len(), 1);
        assert_eq!(empty_errs[0].pointer, "/prefixItems");
    }

    #[test]
    fn contains_min_contains_and_max_contains() {
        // minContains/maxContains are no-ops when contains is absent
        let no_contains = json!({"type": "array", "minContains": 3, "maxContains": 0});
        assert!(
            validate_value_against_schema(&json!([]), &no_contains, None, "", None).is_empty()
        );

        // Default minContains = 1
        let default_min = json!({"type": "array", "contains": {"type": "number"}});
        assert!(!validate_value_against_schema(&json!([]), &default_min, None, "", None).is_empty());
        assert!(
            validate_value_against_schema(&json!(["a", 1]), &default_min, None, "", None)
                .is_empty()
        );

        // minContains: 0 allows 0 matches and empty array; maxContains caps matches
        let zero_min = json!({
            "type": "array",
            "contains": {"type": "number"},
            "minContains": 0,
            "maxContains": 1
        });
        assert!(validate_value_against_schema(&json!([]), &zero_min, None, "", None).is_empty());
        assert!(validate_value_against_schema(&json!(["a"]), &zero_min, None, "", None).is_empty());
        assert!(
            validate_value_against_schema(&json!(["a", 1]), &zero_min, None, "", None).is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!([1, 2]), &zero_min, None, "", None).is_empty()
        );

        // minContains: 2, maxContains: 3
        let bounded = json!({
            "type": "array",
            "contains": {"type": "string"},
            "minContains": 2,
            "maxContains": 3
        });
        assert!(!validate_value_against_schema(&json!(["a"]), &bounded, None, "", None).is_empty());
        assert!(
            validate_value_against_schema(&json!(["a", "b"]), &bounded, None, "", None).is_empty()
        );
        assert!(
            validate_value_against_schema(&json!(["a", "b", "c"]), &bounded, None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!(["a", "b", "c", "d"]), &bounded, None, "", None)
                .is_empty()
        );
    }

    #[test]
    fn multiple_of_exact_precision_and_registration_guards() {
        let cat = json!({});
        // Registration accepts positive safe ints (including float-int 1.0), rejects 0, -1, 0.5, > MAX_SAFE_INTEGER
        for good in [json!(1), json!(1.0), json!(MAX_SAFE_INTEGER)] {
            let mut errs = Vec::new();
            validate_supported_schema_subset(
                &json!({"type": "number", "multipleOf": good}),
                &cat,
                "",
                &mut errs,
                0,
                None,
            );
            assert!(errs.is_empty(), "expected {good} valid at registration");
        }
        for bad in [json!(0), json!(-2), json!(0.5), json!(MAX_SAFE_INTEGER + 1)] {
            let mut errs = Vec::new();
            validate_supported_schema_subset(
                &json!({"type": "number", "multipleOf": bad}),
                &cat,
                "",
                &mut errs,
                0,
                None,
            );
            assert!(!errs.is_empty(), "expected {bad} rejected at registration");
        }

        // Runtime exact integer divisors (including 2^127 saturation fix, 1e20, 1e-13, u64::MAX, float 1.0)
        let two_pow_127 = Value::Number(Number::from_f64(2.0_f64.powi(127)).unwrap());
        assert!(
            validate_value_against_schema(&two_pow_127, &json!({"multipleOf": 2}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&two_pow_127, &json!({"multipleOf": 3}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!(1e20), &json!({"multipleOf": 3}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(
                &json!(1e-13),
                &json!({"multipleOf": 1}),
                None,
                "",
                None
            )
            .is_empty()
        );
        assert!(
            validate_value_against_schema(
                &json!(u64::MAX),
                &json!({"multipleOf": 3}),
                None,
                "",
                None
            )
            .is_empty()
        );
        assert!(
            !validate_value_against_schema(
                &json!(u64::MAX),
                &json!({"multipleOf": 2}),
                None,
                "",
                None
            )
            .is_empty()
        );
        assert!(
            validate_value_against_schema(&json!(5), &json!({"multipleOf": 1.0}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!(5.5), &json!({"multipleOf": 1.0}), None, "", None)
                .is_empty()
        );

        // Runtime exact decimal rational fractional divisors (no epsilon)
        assert!(
            validate_value_against_schema(&json!(0.3), &json!({"multipleOf": 0.1}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!(0.3), &json!({"multipleOf": 0.2}), None, "", None)
                .is_empty()
        );
        assert!(
            validate_value_against_schema(&json!(1.0), &json!({"multipleOf": 0.25}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!(0.7), &json!({"multipleOf": 0.25}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!(0), &json!({"multipleOf": 0}), None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!(4), &json!({"multipleOf": -2}), None, "", None)
                .is_empty()
        );
    }

    #[test]
    fn float_encoded_integer_bounds_enforced_at_registration_and_runtime() {
        let cat = json!({});
        let schema = json!({
            "type": "object",
            "minProperties": 1.0,
            "maxProperties": 2.0,
            "properties": {
                "s": { "type": "string", "minLength": 2.0, "maxLength": 3.0 },
                "a": { "type": "array", "minItems": 1.0, "maxItems": 2.0 }
            }
        });
        let mut errs = Vec::new();
        validate_supported_schema_subset(&schema, &cat, "", &mut errs, 0, None);
        assert!(errs.is_empty());

        assert!(!validate_value_against_schema(&json!({}), &schema, None, "", None).is_empty());
        assert!(
            !validate_value_against_schema(&json!({"s": "x"}), &schema, None, "", None).is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!({"s": "abcd"}), &schema, None, "", None)
                .is_empty()
        );
        assert!(
            !validate_value_against_schema(&json!({"a": []}), &schema, None, "", None).is_empty()
        );
        assert!(
            validate_value_against_schema(&json!({"s": "ok", "a": [1]}), &schema, None, "", None)
                .is_empty()
        );
    }

    #[test]
    fn unevaluated_properties_true_marks_evaluated_and_captures_text() {
        let schema = json!({
            "allOf": [
                {
                    "type": "object",
                    "properties": { "a": { "type": "string" } },
                    "unevaluatedProperties": true
                }
            ],
            "unevaluatedProperties": false
        });
        let (errs, matches) = validate_value_against_schema_with_text(
            &json!({"a": "hello", "extra": "world"}),
            &schema,
            None,
            "",
            None,
        );
        assert!(errs.is_empty(), "inner unevaluatedProperties:true must satisfy outer false");
        let ptrs: Vec<&str> = matches.iter().map(|m| m.pointer.as_str()).collect();
        assert!(ptrs.contains(&"/a"));
        assert!(ptrs.contains(&"/extra"));
    }

    #[test]
    fn exact_numeric_comparison_and_deep_equal_above_2_53() {
        let a = json!(9_007_199_254_740_992_u64); // 2^53
        let b = json!(9_007_199_254_740_993_u64); // 2^53 + 1
        assert!(!json_deep_equal(&a, &b));
        assert!(json_deep_equal(&json!(1), &json!(1.0)));
        assert!(json_deep_equal(&json!(-0.0), &json!(0.0)));

        let min_schema = json!({"type": "integer", "minimum": 9_007_199_254_740_993_u64});
        assert!(!validate_value_against_schema(&a, &min_schema, None, "", None).is_empty());
        assert!(validate_value_against_schema(&b, &min_schema, None, "", None).is_empty());
    }

    #[test]
    fn boolean_defs_and_local_defs_in_closed_object_schema() {
        let comp_schema = json!({
            "$defs": {
                "AllowAll": true,
                "DenyAll": false,
                "LocalTitle": { "type": "string", "minLength": 1 }
            },
            "type": "object",
            "properties": {
                "component": { "const": "Card" },
                "title": { "$ref": "#/$defs/LocalTitle" },
                "anyVal": { "$ref": "#/$defs/AllowAll" },
                "neverVal": { "$ref": "#/$defs/DenyAll" }
            },
            "required": ["component", "title"]
        });

        let eff = collect_effective_properties_and_required(&comp_schema, None);
        assert!(eff.properties.contains_key("title"));
        assert!(eff.required.contains("title"));

        let (ok_errs, matches) = validate_closed_object_schema(
            &json!({"id": "c1", "component": "Card", "title": "Hello", "anyVal": "note"}),
            &comp_schema,
            None,
            "/c",
            &["id"],
            true,
        );
        assert!(ok_errs.is_empty());
        assert!(matches.iter().any(|m| m.pointer == "/c/title"));
        assert!(matches.iter().any(|m| m.pointer == "/c/anyVal"));

        let (bad_errs, _) = validate_closed_object_schema(
            &json!({"id": "c1", "component": "Card", "title": "Hi", "neverVal": 1, "extra": 2}),
            &comp_schema,
            None,
            "/c",
            &["id"],
            false,
        );
        assert!(bad_errs.iter().any(|e| e.pointer == "/c/neverVal"));
        assert!(bad_errs.iter().any(|e| e.pointer == "/c/extra"));
    }

    #[test]
    fn single_pass_text_capture_rules() {
        let schema = json!({
            "type": "object",
            "properties": {
                "title": { "$ref": "common_types.json#/$defs/DynamicString" },
                "bound": { "$ref": "common_types.json#/$defs/DynamicString" },
                "badDyn": { "$ref": "common_types.json#/$defs/DynamicString" },
                "plain": { "type": "string" },
                "child": { "$ref": "common_types.json#/$defs/Child" },
                "action": { "$ref": "common_types.json#/$defs/Action" },
                "choice": {
                    "oneOf": [
                        { "type": "object", "properties": { "a": { "type": "string" } }, "required": ["a"], "additionalProperties": false },
                        { "type": "object", "properties": { "b": { "type": "number" } }, "required": ["b"], "additionalProperties": false }
                    ]
                }
            },
            "not": { "required": ["forbidden"] }
        });

        let (errs, matches) = validate_value_against_schema_with_text(
            &json!({
                "title": "Summary",
                "bound": { "@path": "/x" },
                "badDyn": 42,
                "plain": 99,
                "child": "child_id_ignored",
                "action": { "event": { "name": "click" } },
                "choice": { "a": "picked" }
            }),
            &schema,
            None,
            "/c",
            None,
        );
        assert!(!errs.is_empty());

        let by_ptr: BTreeMap<&str, StringMatchKind> = matches
            .iter()
            .map(|m| (m.pointer.as_str(), m.kind))
            .collect();
        assert_eq!(by_ptr.get("/c/title"), Some(&StringMatchKind::String));
        assert_eq!(by_ptr.get("/c/bound"), Some(&StringMatchKind::NonStringText));
        assert_eq!(by_ptr.get("/c/badDyn"), Some(&StringMatchKind::NonStringText));
        assert_eq!(by_ptr.get("/c/plain"), Some(&StringMatchKind::NonStringText));
        assert_eq!(by_ptr.get("/c/choice/a"), Some(&StringMatchKind::String));
        assert!(!by_ptr.contains_key("/c/child"));
        assert!(!by_ptr.contains_key("/c/action/event/name"));
    }
}
