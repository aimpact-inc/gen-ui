//! Strict A2UI v1.0 catalog registration, schema-with-text evaluation, topology, and message validation.

pub mod catalog;
pub mod schema;
pub mod topology;
pub mod validator;

use std::cmp::Ordering;
use std::collections::BTreeMap;

use gen_ui_core::pointer::{
    MAX_GLOBAL_DEPTH, find_forbidden_data_path_segment, is_relaxed_data_path, join_index,
    join_pointer,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{A2uiErrorCategory, AdmissionErrorCode};

pub use catalog::{RegisterCatalogResult, register_v1_catalog};
pub use gen_ui_core::catalog::{AllowedCallers, ComponentChildRefs};
pub use gen_ui_core::identifier::is_valid_uax31_identifier;
pub use gen_ui_core::pointer::{
    FORBIDDEN_DATA_PATH_SEGMENTS, escape_pointer_token, is_strict_json_pointer, local_def_name,
    unescape_pointer_token,
};
pub use gen_ui_core::policy::ValidationConfig;
pub use gen_ui_core::schema::{
    COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX, builtin_common_defs, is_valid_format,
    json_deep_equal, resolve_common_type_ref,
};
pub use schema::{
    SUPPORTED_FORMATS, SchemaEvalStringMatch, StringMatchKind, collect_effective_properties,
    resolve_schema_ref, validate_common_type, validate_supported_schema_subset,
    validate_value_against_schema, validate_value_against_schema_with_text,
};
pub use topology::{
    ExtractedChildRef, TopologyEntry, collect_reachable_component_ids,
    collect_template_reachable_ids, extract_component_child_refs, extract_component_children,
    validate_surface_topology,
};
pub use validator::{
    A2uiV1MessageValidator, CallerRole, PrepareResult, ValidateComponentOptions,
    ValidateComponentResult, ValidateFunctionCallOptions, validate_a2ui_messages,
    validate_v1_component, validate_v1_function_call,
};

/// Allowed `textFormat` map value (`"markdown-subset"`).
pub type TextFormatMap = BTreeMap<String, String>;

/// Validated `metadata.extensions.com_aimpact_genui` Host-bound declaration (ADR-068 D3.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComAimpactGenuiHostBoundDeclaration {
    pub host_bound: bool,
    pub data_prop: String,
    pub evidence: Vec<String>,
    pub citable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_format: Option<TextFormatMap>,
}

/// Validated `metadata.extensions.com_aimpact_genui` declaration (Host-bound OR textFormat-only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComAimpactGenuiDeclaration {
    HostBound(ComAimpactGenuiHostBoundDeclaration),
    TextFormatOnly(TextFormatMap),
}

/// Compiled component definition inside a [`RegisteredCatalog`].
#[derive(Debug, Clone, PartialEq)]
pub struct RegisteredComponent {
    pub catalog_id: String,
    pub name: String,
    pub schema: Value,
    pub host_bound: Option<ComAimpactGenuiHostBoundDeclaration>,
    pub text_format: TextFormatMap,
    pub checkable: bool,
    pub child_refs: ComponentChildRefs,
    pub allowed_parents: Option<Vec<String>>,
    pub allowed_children: Option<Vec<String>>,
}

/// Compiled function definition inside a [`RegisteredCatalog`].
#[derive(Debug, Clone, PartialEq)]
pub struct RegisteredFunction {
    pub catalog_id: String,
    pub name: String,
    pub schema: Value,
    pub return_type: String,
    pub allowed_callers: AllowedCallers,
    pub requires_user_activation: bool,
}

/// Validated A2UI v1.0 catalog for Host admission and message validation.
#[derive(Debug, Clone, PartialEq)]
pub struct RegisteredCatalog {
    pub catalog_id: String,
    pub protocol_version: String,
    pub definition: Value,
    pub components: BTreeMap<String, RegisteredComponent>,
    pub functions: BTreeMap<String, RegisteredFunction>,
}

/// Component instance JSON object map (mirrors JS `ComponentInstance`).
pub type ComponentInstance = Map<String, Value>;

/// Extracts the component `id` string if present.
#[must_use]
pub fn component_id(comp: &ComponentInstance) -> Option<&str> {
    comp.get("id").and_then(Value::as_str)
}

/// Extracts the component `component` type name string if present.
#[must_use]
pub fn component_type(comp: &ComponentInstance) -> Option<&str> {
    comp.get("component").and_then(Value::as_str)
}

/// Extracts `@catalogId` if present as a string.
#[must_use]
pub fn component_catalog_id<'a>(
    comp: &'a ComponentInstance,
    default_catalog_id: &'a str,
) -> &'a str {
    comp.get("@catalogId")
        .and_then(Value::as_str)
        .unwrap_or(default_catalog_id)
}

/// Compares two strings by UTF-16 code units, matching JavaScript `Array.prototype.sort()`.
#[must_use]
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Formats an untrusted JSON value for diagnostics matching TS `describeUntrustedValue`.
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
pub(crate) fn format_js_number(n: &serde_json::Number) -> String {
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
            // Exact integer representation up to 1e20 (within i128 range).
            if f >= (i128::MIN as f64) && f <= (i128::MAX as f64) {
                return format!("{}", f as i128);
            }
        }
        return serde_json::to_string(n).unwrap_or_else(|_| f.to_string());
    }
    n.to_string()
}

/// Deterministic canonical JSON serializer (keys sorted by UTF-16 code units, identical across
/// Rust, Node, Bun, and `workerd`).
#[must_use]
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical_json(value, &mut out);
    out
}

fn write_canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => out.push_str(&format_js_number(n)),
        Value::String(s) => {
            if let Ok(encoded) = serde_json::to_string(s) {
                out.push_str(&encoded);
            }
        }
        Value::Array(arr) => {
            out.push('[');
            for (idx, item) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_by(|a, b| cmp_utf16(a, b));
            out.push('{');
            for (idx, key) in keys.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                if let Ok(encoded_k) = serde_json::to_string(key) {
                    out.push_str(&encoded_k);
                }
                out.push(':');
                write_canonical_json(&map[key], out);
            }
            out.push('}');
        }
    }
}

/// Deterministic FNV-1a 64-bit hex digest over UTF-16 code units of [`canonical_json`].
/// Matches TS `snapshotDigest` bit-for-bit across all Unicode inputs.
#[must_use]
pub fn snapshot_digest(value: &Value) -> String {
    let input = canonical_json(value);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    for unit in input.encode_utf16() {
        hash ^= u64::from(unit);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("fnv1a64:{hash:016x}")
}

/// Depth or `@path` violation returned by [`validate_payload_depth_and_paths`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepthOrPathViolation {
    pub code: AdmissionErrorCode,
    pub category: A2uiErrorCategory,
    pub pointer: String,
    pub message: String,
}

/// Checks global JSON nesting depth (`<= MAX_GLOBAL_DEPTH` = 50) and optionally validates
/// `@path` escape sequences and forbidden segments.
#[must_use]
pub fn validate_payload_depth_and_paths(
    value: &Value,
    start_depth: usize,
    base_pointer: &str,
    check_binding_paths: bool,
) -> Option<DepthOrPathViolation> {
    if start_depth > MAX_GLOBAL_DEPTH {
        return Some(DepthOrPathViolation {
            code: AdmissionErrorCode::SchemaInvalid,
            category: A2uiErrorCategory::RecursionError,
            pointer: base_pointer.to_owned(),
            message: format!("Global recursion limit exceeded: Depth > {MAX_GLOBAL_DEPTH}"),
        });
    }
    match value {
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                if let Some(hit) = validate_payload_depth_and_paths(
                    item,
                    start_depth + 1,
                    &join_index(base_pointer, i),
                    check_binding_paths,
                ) {
                    return Some(hit);
                }
            }
            None
        }
        Value::Object(map) => {
            if check_binding_paths
                && let Some(Value::String(raw)) = map.get("@path")
            {
                if !is_relaxed_data_path(raw) {
                    return Some(DepthOrPathViolation {
                        code: AdmissionErrorCode::SchemaInvalid,
                        category: A2uiErrorCategory::ValidationError,
                        pointer: join_pointer(base_pointer, "@path"),
                        message: format!("Invalid path syntax: '{raw}'"),
                    });
                }
                if let Some(forbidden) = find_forbidden_data_path_segment(raw) {
                    return Some(DepthOrPathViolation {
                        code: AdmissionErrorCode::SchemaInvalid,
                        category: A2uiErrorCategory::ValidationError,
                        pointer: join_pointer(base_pointer, "@path"),
                        message: format!("Forbidden path segment '{forbidden}' in path '{raw}'"),
                    });
                }
            }
            for (k, child) in map {
                if let Some(hit) = validate_payload_depth_and_paths(
                    child,
                    start_depth + 1,
                    &join_pointer(base_pointer, k),
                    check_binding_paths,
                ) {
                    return Some(hit);
                }
            }
            None
        }
        _ => None,
    }
}
