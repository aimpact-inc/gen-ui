//! ADR-068 D3 Host-binding profile: catalog registration, channel allow-list,
//! binding syntax & resolution, text checking, and `admit_model_submission`.

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::pointer::{
    FORBIDDEN_DATA_PATH_SEGMENTS, find_forbidden_data_path_segment, is_strict_json_pointer,
    join_index, join_pointer, unescape_pointer_token,
};
use gen_ui_core::policy::ValidationConfig;
use gen_ui_core::protocol::{COMPONENT_BASE_ENVELOPE_KEYS, COMPONENT_CHECKABLE_ENVELOPE_KEYS};
use gen_ui_core::schema::{
    COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX, validate_closed_object_schema,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::admission::catalog::{
    RegisterCatalogResult, build_core_catalog_registry, register_v1_catalog,
};
use crate::admission::topology::{
    TopologyEntry, collect_template_reachable_ids, validate_surface_topology,
};
use crate::admission::validator::{
    BARE_MIXIN_KEYS, ValidateComponentOptions, validate_v1_component_with_registry,
};
use crate::admission::{
    ComAimpactGenuiDeclaration, ComAimpactGenuiHostBoundDeclaration, ComponentInstance,
    RegisteredCatalog, RegisteredComponent, SchemaEvalStringMatch, TextFormatMap,
    collect_effective_properties, component_id, component_type, describe_untrusted_value,
    resolve_schema_ref, snapshot_digest, validate_payload_depth_and_paths,
};
use crate::error::{AdmissionError, AdmissionErrorCode};
use crate::text::{ModelTextFormat, ParsedText, parse_model_text};

pub const COM_AIMPACT_GENUI_EXTENSION_KEY: &str = "com_aimpact_genui";
const STANDARD_CATALOG_ID: &str = "aimpact-inc/gen-ui/standard/v1";

const HOST_BOUND_DECL_KEYS: &[&str] = &[
    "hostBound",
    "dataProp",
    "evidence",
    "citable",
    "asOf",
    "textFormat",
];
const PLAIN_DECL_KEYS: &[&str] = &["textFormat"];
const DATA_MODEL_WRITER_FN_NAMES: &[&str] = &["updateDataModel", "setDataModel", "writeDataModel"];
const HOST_BOUND_FORBIDDEN_SCHEMA_KEYWORDS: &[&str] = &[
    "patternProperties",
    "if",
    "then",
    "else",
    "dependentSchemas",
    "unevaluatedProperties",
    "oneOf",
    "anyOf",
];
const TYPING_KEYWORDS: &[&str] = &[
    "$ref", "type", "enum", "const", "allOf", "anyOf", "oneOf", "not", "if", "then", "else",
];
const ENVELOPE_OR_PREDICATE_TOP_KEYS: &[&str] = &[
    "id",
    "component",
    "@catalogId",
    "@accessibility",
    "@metadata",
    "@checks",
    "visibleWhen",
];

/// Non-Host-bound standard input components and their two-way binding property name.
#[must_use]
pub fn input_binding_prop_for_component(component_name: &str) -> Option<&'static str> {
    match component_name {
        "ChoicePicker" | "TextField" | "CheckBox" | "Slider" | "DateTimeInput" => Some("value"),
        _ => None,
    }
}

/// Presentation kind (`"card"` vs `"report"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Presentation {
    Card,
    Report,
}

impl Presentation {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Card => "card",
            Self::Report => "report",
        }
    }
}

/// Allowed optional policy members under ADR-068 D3.4.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum AllowedPolicyMember {
    #[serde(rename = "updateDataModel")]
    UpdateDataModel,
    #[serde(rename = "createSurface.dataModel")]
    CreateSurfaceDataModel,
    #[serde(rename = "callRendererFunction")]
    CallRendererFunction,
    #[serde(rename = "agentFunctionResponse")]
    AgentFunctionResponse,
    #[serde(rename = "action.functionCall")]
    ActionFunctionCall,
    #[serde(rename = "@checks")]
    Checks,
    #[serde(rename = "@metadata.extensions")]
    MetadataExtensions,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPolicy {
    #[serde(default)]
    pub allowed_members: BTreeSet<AllowedPolicyMember>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmittedBindingRecord {
    pub binding_name: String,
    pub component_type: String,
    pub catalog_id: String,
    pub source_id: String,
    pub snapshot_root: Value,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostBoundIdentity {
    pub component: String,
    pub catalog_id: String,
    pub binding_name: String,
}

#[derive(Debug, Clone, Default)]
pub struct PriorSurfaceState {
    pub components: Vec<ComponentInstance>,
    pub bindings: BTreeMap<String, AdmittedBindingRecord>,
    pub host_bound_identities: BTreeMap<String, HostBoundIdentity>,
    pub retired_host_bound_ids: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BindingResolveResult {
    Ok {
        snapshot_root: Value,
        source_id: String,
    },
    Err {
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotValidationResult {
    Ok,
    Err { error: Option<String> },
}

#[derive(Debug, Clone, PartialEq)]
pub enum SnapshotProjectionResult {
    Ok { value: Value },
    Err { error: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnBindingContext {
    pub binding_name: String,
    pub component_type: String,
    pub catalog_id: String,
    pub source_id: String,
    pub snapshot_root: Value,
    pub evidence_pointers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckTextInput {
    pub text: String,
    pub pointer: String,
    pub component_id: String,
    pub component_type: String,
    pub presentation: Presentation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_binding: Option<OwnBindingContext>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckTextResult {
    Ok,
    Err { reason: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct CheckedTextField {
    pub pointer: String,
    pub prop_name: String,
    pub value: Value,
    pub is_markdown_subset: bool,
}

#[derive(Debug, Clone)]
pub struct AdmitSuccess {
    pub components: Vec<ComponentInstance>,
    pub bindings: BTreeMap<String, AdmittedBindingRecord>,
    pub host_bound_by_component_id: BTreeMap<String, HostBoundIdentity>,
}

pub type AdmitResult = Result<AdmitSuccess, Vec<AdmissionError>>;

// --- Registration helpers (D3.1 & D3.4) ----------------------------------------------------

fn is_data_binding_ref(r: &str) -> bool {
    r == format!("{COMMON_TYPES_PREFIX}DataBinding")
        || r == format!("{COMMON_TYPES_ABS_PREFIX}DataBinding")
}

fn is_dynamic_string_ref(r: &str) -> bool {
    r == format!("{COMMON_TYPES_PREFIX}DynamicString")
        || r == format!("{COMMON_TYPES_ABS_PREFIX}DynamicString")
}

fn is_numeric_or_function_ref(r: &str) -> bool {
    const NAMES: &[&str] = &[
        "DynamicNumber",
        "FunctionCall",
        "DynamicValue",
        "DynamicString",
        "DynamicBoolean",
        "DynamicStringList",
    ];
    let suffix = r
        .strip_prefix(COMMON_TYPES_PREFIX)
        .or_else(|| r.strip_prefix(COMMON_TYPES_ABS_PREFIX));
    suffix.is_some_and(|n| NAMES.contains(&n))
}

#[must_use]
pub fn is_exact_data_binding_schema(schema: &Value, catalog: &Value) -> bool {
    is_exact_data_binding_schema_with_root(schema, catalog, None)
}

fn is_exact_data_binding_schema_with_root(
    schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
) -> bool {
    is_exact_data_binding_schema_rec(schema, catalog, root_schema, &mut BTreeSet::new())
}

fn is_exact_data_binding_schema_rec(
    schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
    seen: &mut BTreeSet<usize>,
) -> bool {
    let Some(obj) = schema.as_object() else {
        return false;
    };
    let ptr = std::ptr::from_ref(schema) as usize;
    if !seen.insert(ptr) {
        return false;
    }
    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
        if is_data_binding_ref(ref_str) {
            return true;
        }
        return resolve_schema_ref(ref_str, Some(catalog), root_schema)
            .is_some_and(|t| is_exact_data_binding_schema_rec(t, catalog, root_schema, seen));
    }
    if obj.contains_key("oneOf") || obj.contains_key("anyOf") || obj.contains_key("allOf") {
        return false;
    }
    if obj.get("type").and_then(Value::as_str) != Some("object") {
        return false;
    }
    let Some(props) = obj.get("properties").and_then(Value::as_object) else {
        return false;
    };
    let req = obj.get("required").and_then(Value::as_array);
    props.len() == 1
        && props
            .get("@path")
            .and_then(Value::as_object)
            .and_then(|p| p.get("type"))
            .and_then(Value::as_str)
            == Some("string")
        && req.is_some_and(|r| r.len() == 1 && r[0].as_str() == Some("@path"))
        && obj.get("additionalProperties").and_then(Value::as_bool) == Some(false)
}

#[must_use]
pub fn is_exact_visible_when_schema(schema: &Value, catalog: &Value) -> bool {
    is_exact_visible_when_schema_with_root(schema, catalog, None)
}

fn is_exact_visible_when_schema_with_root(
    schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
) -> bool {
    let resolved = match schema
        .as_object()
        .and_then(|o| o.get("$ref"))
        .and_then(Value::as_str)
    {
        Some(ref_str) => match resolve_schema_ref(ref_str, Some(catalog), root_schema) {
            Some(t) => t,
            None => return false,
        },
        None => schema,
    };
    let Some(obj) = resolved.as_object() else {
        return false;
    };
    if obj.get("type").and_then(Value::as_str) != Some("object")
        || obj.get("additionalProperties").and_then(Value::as_bool) != Some(false)
        || obj.contains_key("oneOf")
        || obj.contains_key("anyOf")
        || obj.contains_key("allOf")
    {
        return false;
    }
    let Some(props) = obj.get("properties").and_then(Value::as_object) else {
        return false;
    };
    if props.len() != 2 || !props.contains_key("filter") || !props.contains_key("in") {
        return false;
    }
    let Some(filter_prop) = props.get("filter").and_then(Value::as_object) else {
        return false;
    };
    if filter_prop.get("type").and_then(Value::as_str) != Some("string")
        || filter_prop.contains_key("$ref")
        || filter_prop.contains_key("oneOf")
        || filter_prop.contains_key("anyOf")
        || filter_prop.contains_key("allOf")
    {
        return false;
    }
    let Some(in_prop) = props.get("in").and_then(Value::as_object) else {
        return false;
    };
    let Some(in_items) = in_prop.get("items").and_then(Value::as_object) else {
        return false;
    };
    if in_prop.get("type").and_then(Value::as_str) != Some("array")
        || in_prop.contains_key("prefixItems")
        || in_prop.contains_key("$ref")
        || in_prop.contains_key("oneOf")
        || in_prop.contains_key("anyOf")
        || in_prop.contains_key("allOf")
        || in_items.get("type").and_then(Value::as_str) != Some("string")
        || in_items.contains_key("$ref")
        || in_items.contains_key("oneOf")
        || in_items.contains_key("anyOf")
        || in_items.contains_key("allOf")
    {
        return false;
    }
    let mut req: Vec<&str> = obj
        .get("required")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    req.sort_unstable();
    req == ["filter", "in"]
}

fn contains_numeric_or_function_schema(
    schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
    seen: &mut BTreeSet<usize>,
) -> bool {
    let Some(obj) = schema.as_object() else {
        return false;
    };
    let ptr = std::ptr::from_ref(schema) as usize;
    if !seen.insert(ptr) {
        return false;
    }
    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
        if is_numeric_or_function_ref(ref_str) {
            return true;
        }
        if let Some(target) = resolve_schema_ref(ref_str, Some(catalog), root_schema)
            && contains_numeric_or_function_schema(target, catalog, root_schema, seen)
        {
            return true;
        }
    }
    if let Some(type_val) = obj.get("type") {
        let has_num = match type_val {
            Value::String(s) => s == "number" || s == "integer",
            Value::Array(arr) => arr
                .iter()
                .any(|v| v.as_str() == Some("number") || v.as_str() == Some("integer")),
            _ => false,
        };
        if has_num {
            return true;
        }
    }
    if obj.get("const").is_some_and(Value::is_number) {
        return true;
    }
    if obj
        .get("enum")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(Value::is_number))
    {
        return true;
    }
    if let Some(props) = obj.get("properties").and_then(Value::as_object) {
        if props.contains_key("@call") {
            return true;
        }
        for child in props.values() {
            if contains_numeric_or_function_schema(child, catalog, root_schema, seen) {
                return true;
            }
        }
    }
    if let Some(prefix_items) = obj.get("prefixItems").and_then(Value::as_array) {
        for item in prefix_items {
            if contains_numeric_or_function_schema(item, catalog, root_schema, seen) {
                return true;
            }
        }
    }
    if let Some(items) = obj.get("items")
        && contains_numeric_or_function_schema(items, catalog, root_schema, seen)
    {
        return true;
    }
    for list_key in ["oneOf", "anyOf", "allOf"] {
        if let Some(branches) = obj.get(list_key).and_then(Value::as_array) {
            for b in branches {
                if contains_numeric_or_function_schema(b, catalog, root_schema, seen) {
                    return true;
                }
            }
        }
    }
    false
}

fn is_allowed_auxiliary_prop_for_host_bound(
    prop_name: &str,
    schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
) -> bool {
    if prop_name == "visibleWhen" {
        return is_exact_visible_when_schema_with_root(schema, catalog, root_schema);
    }
    let resolved = match schema
        .as_object()
        .and_then(|o| o.get("$ref"))
        .and_then(Value::as_str)
    {
        Some(ref_str) => match resolve_schema_ref(ref_str, Some(catalog), root_schema) {
            Some(t) => t,
            None => return false,
        },
        None => schema,
    };
    let Some(obj) = resolved.as_object() else {
        return false;
    };
    if obj.contains_key("oneOf") || obj.contains_key("anyOf") || obj.contains_key("allOf") {
        return false;
    }
    match obj.get("type").and_then(Value::as_str) {
        Some("boolean") => true,
        Some("string") => {
            if let Some(arr) = obj.get("enum").and_then(Value::as_array) {
                arr.iter().all(Value::is_string)
            } else {
                true
            }
        }
        Some("array") => {
            !obj.contains_key("prefixItems")
                && obj
                    .get("items")
                    .and_then(Value::as_object)
                    .is_some_and(|items| {
                        !items.contains_key("$ref")
                            && !items.contains_key("oneOf")
                            && !items.contains_key("anyOf")
                            && !items.contains_key("allOf")
                            && items.get("type").and_then(Value::as_str) == Some("string")
                    })
        }
        _ => false,
    }
}

fn is_string_text_prop_schema(
    prop_schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
) -> bool {
    let Some(obj) = prop_schema.as_object() else {
        return false;
    };
    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
        if is_dynamic_string_ref(ref_str) {
            return true;
        }
        if ref_str == format!("{COMMON_TYPES_PREFIX}Child")
            || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}Child")
            || ref_str == format!("{COMMON_TYPES_PREFIX}ComponentId")
            || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}ComponentId")
        {
            return false;
        }
        return resolve_schema_ref(ref_str, Some(catalog), root_schema)
            .is_some_and(|t| is_string_text_prop_schema(t, catalog, root_schema));
    }
    obj.get("type").and_then(Value::as_str) == Some("string")
        && !obj.contains_key("enum")
        && !obj.contains_key("const")
}

fn ref_chain_has_all_of(
    schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
) -> bool {
    let mut seen = BTreeSet::new();
    let mut current = Some(schema);
    while let Some(node) = current {
        let ptr = std::ptr::from_ref(node) as usize;
        if !seen.insert(ptr) {
            break;
        }
        let Some(obj) = node.as_object() else {
            break;
        };
        if obj.contains_key("allOf") {
            return true;
        }
        current = obj
            .get("$ref")
            .and_then(Value::as_str)
            .and_then(|r| resolve_schema_ref(r, Some(catalog), root_schema));
    }
    false
}

fn conjunction_has(fragments: &[&Value], has: impl Fn(&Value) -> bool) -> bool {
    fragments.iter().any(|f| has(f))
        && fragments.iter().all(|f| {
            has(f)
                || f.as_object().is_some_and(|obj| {
                    TYPING_KEYWORDS.iter().all(|k| !obj.contains_key(*k))
                })
        })
}

fn parse_text_format_map(raw: &Value, pointer: &str) -> Result<TextFormatMap, AdmissionError> {
    let Some(obj) = raw.as_object() else {
        return Err(AdmissionError::new(
            AdmissionErrorCode::RegistrationDeclaration,
            pointer,
            "com_aimpact_genui.textFormat must be a non-empty object mapping text prop names to 'markdown-subset'",
        ));
    };
    if obj.is_empty() {
        return Err(AdmissionError::new(
            AdmissionErrorCode::RegistrationDeclaration,
            pointer,
            "com_aimpact_genui.textFormat must declare at least one prop",
        ));
    }
    let mut result = BTreeMap::new();
    for (prop_name, fmt) in obj {
        if prop_name.is_empty() {
            return Err(AdmissionError::new(
                AdmissionErrorCode::RegistrationDeclaration,
                join_pointer(pointer, prop_name),
                "com_aimpact_genui.textFormat key must be a non-empty prop name",
            ));
        }
        if fmt.as_str() != Some("markdown-subset") {
            return Err(AdmissionError::new(
                AdmissionErrorCode::RegistrationDeclaration,
                join_pointer(pointer, prop_name),
                format!(
                    "com_aimpact_genui.textFormat.{prop_name} must be \"markdown-subset\" (plain is the default and has no second spelling)"
                ),
            ));
        }
        result.insert(prop_name.clone(), "markdown-subset".to_owned());
    }
    Ok(result)
}

/// Validates `ComponentDefinition.metadata.extensions.com_aimpact_genui` against the closed
/// `schemas/com_aimpact_genui.json` `oneOf` contract.
pub fn validate_com_aimpact_genui_declaration(
    raw: &Value,
    pointer: &str,
) -> Result<ComAimpactGenuiDeclaration, AdmissionError> {
    let Some(obj) = raw.as_object() else {
        return Err(AdmissionError::new(
            AdmissionErrorCode::RegistrationDeclaration,
            pointer,
            "com_aimpact_genui declaration must be an object",
        ));
    };

    if obj.contains_key("hostBound") {
        for key in obj.keys() {
            if !HOST_BOUND_DECL_KEYS.contains(&key.as_str()) {
                return Err(AdmissionError::new(
                    AdmissionErrorCode::RegistrationDeclaration,
                    join_pointer(pointer, key),
                    format!("Unexpected key \"{key}\" in com_aimpact_genui declaration"),
                ));
            }
        }
        if obj.get("hostBound").and_then(Value::as_bool) != Some(true) {
            return Err(AdmissionError::new(
                AdmissionErrorCode::RegistrationDeclaration,
                join_pointer(pointer, "hostBound"),
                "com_aimpact_genui.hostBound must be true",
            ));
        }
        let data_prop = match obj.get("dataProp").and_then(Value::as_str) {
            Some(s) if !s.is_empty() => s.to_owned(),
            _ => {
                return Err(AdmissionError::new(
                    AdmissionErrorCode::RegistrationDeclaration,
                    join_pointer(pointer, "dataProp"),
                    "com_aimpact_genui.dataProp must be a non-empty string",
                ));
            }
        };
        let Some(ev_arr) = obj.get("evidence").and_then(Value::as_array) else {
            return Err(AdmissionError::new(
                AdmissionErrorCode::RegistrationDeclaration,
                join_pointer(pointer, "evidence"),
                "com_aimpact_genui.evidence must be an array of JSON Pointers",
            ));
        };
        let mut evidence = Vec::with_capacity(ev_arr.len());
        let ev_ptr = join_pointer(pointer, "evidence");
        for (i, item) in ev_arr.iter().enumerate() {
            match item.as_str() {
                Some(p) if is_strict_json_pointer(p, false) => evidence.push(p.to_owned()),
                _ => {
                    return Err(AdmissionError::new(
                        AdmissionErrorCode::RegistrationDeclaration,
                        join_index(&ev_ptr, i),
                        format!(
                            "com_aimpact_genui.evidence[{i}] must be a non-empty RFC 6901 JSON Pointer"
                        ),
                    ));
                }
            }
        }
        let Some(citable) = obj.get("citable").and_then(Value::as_bool) else {
            return Err(AdmissionError::new(
                AdmissionErrorCode::RegistrationDeclaration,
                join_pointer(pointer, "citable"),
                "com_aimpact_genui.citable must be a boolean",
            ));
        };
        let as_of = if let Some(val) = obj.get("asOf") {
            match val.as_str() {
                Some(p) if is_strict_json_pointer(p, false) => Some(p.to_owned()),
                _ => {
                    return Err(AdmissionError::new(
                        AdmissionErrorCode::RegistrationDeclaration,
                        join_pointer(pointer, "asOf"),
                        "com_aimpact_genui.asOf must be a non-empty RFC 6901 JSON Pointer",
                    ));
                }
            }
        } else {
            None
        };
        let text_format = if let Some(tf) = obj.get("textFormat") {
            Some(parse_text_format_map(
                tf,
                &join_pointer(pointer, "textFormat"),
            )?)
        } else {
            None
        };
        return Ok(ComAimpactGenuiDeclaration::HostBound(
            ComAimpactGenuiHostBoundDeclaration {
                host_bound: true,
                data_prop,
                evidence,
                citable,
                as_of,
                text_format,
            },
        ));
    }

    // Branch 2: textFormat-only declaration.
    for key in obj.keys() {
        if !PLAIN_DECL_KEYS.contains(&key.as_str()) {
            return Err(AdmissionError::new(
                AdmissionErrorCode::RegistrationDeclaration,
                join_pointer(pointer, key),
                format!("Unexpected key \"{key}\" in com_aimpact_genui declaration"),
            ));
        }
    }
    let Some(tf) = obj.get("textFormat") else {
        return Err(AdmissionError::new(
            AdmissionErrorCode::RegistrationDeclaration,
            pointer,
            "com_aimpact_genui declaration must specify either hostBound: true or \"textFormat\"",
        ));
    };
    let map = parse_text_format_map(tf, &join_pointer(pointer, "textFormat"))?;
    Ok(ComAimpactGenuiDeclaration::TextFormatOnly(map))
}

fn validate_host_bound_closed_schema(
    schema: &Value,
    catalog: &Value,
    root_schema: &Value,
    pointer: &str,
    errors: &mut Vec<AdmissionError>,
    is_root: bool,
    seen: &mut BTreeSet<usize>,
) {
    let Some(obj) = schema.as_object() else {
        return;
    };
    let ptr = std::ptr::from_ref(schema) as usize;
    if !seen.insert(ptr) {
        return;
    }

    for &kw in HOST_BOUND_FORBIDDEN_SCHEMA_KEYWORDS {
        if obj.contains_key(kw) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::RegistrationPropType,
                join_pointer(pointer, kw),
                format!("Host-bound component schema must not use \"{kw}\""),
            ));
        }
    }

    if is_root {
        if obj.get("additionalProperties").and_then(Value::as_bool) != Some(false) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::RegistrationPropType,
                join_pointer(pointer, "additionalProperties"),
                "Host-bound component schema must be closed with \"additionalProperties\": false",
            ));
        }
    } else if let Some(ap) = obj.get("additionalProperties")
        && ap.as_bool() != Some(false)
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::RegistrationPropType,
            join_pointer(pointer, "additionalProperties"),
            "Host-bound component subschema must not allow non-false \"additionalProperties\"",
        ));
    }

    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str)
        && !is_data_binding_ref(ref_str)
        && let Some(target) = resolve_schema_ref(ref_str, Some(catalog), Some(root_schema))
    {
        if !target.is_object() {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::RegistrationPropType,
                join_pointer(pointer, "$ref"),
                "Host-bound component \"$ref\" target must be an object schema (boolean schemas are forbidden)",
            ));
        } else {
            validate_host_bound_closed_schema(
                target,
                catalog,
                root_schema,
                pointer,
                errors,
                false,
                seen,
            );
        }
    }

    if let Some(props) = obj.get("properties").and_then(Value::as_object) {
        let props_ptr = join_pointer(pointer, "properties");
        for (k, child) in props {
            let child_ptr = join_pointer(&props_ptr, k);
            if !child.is_object() {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationPropType,
                    child_ptr,
                    format!(
                        "Host-bound component property \"{k}\" schema must be an object schema (boolean schemas are forbidden)"
                    ),
                ));
                continue;
            }
            validate_host_bound_closed_schema(
                child,
                catalog,
                root_schema,
                &child_ptr,
                errors,
                false,
                seen,
            );
        }
    }

    for single_slot in ["items", "not", "contains", "propertyNames"] {
        if let Some(slot_val) = obj.get(single_slot) {
            let slot_ptr = join_pointer(pointer, single_slot);
            if !slot_val.is_object() {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationPropType,
                    slot_ptr,
                    format!(
                        "Host-bound component \"{single_slot}\" schema must be an object schema (boolean schemas are forbidden)"
                    ),
                ));
                continue;
            }
            validate_host_bound_closed_schema(
                slot_val,
                catalog,
                root_schema,
                &slot_ptr,
                errors,
                false,
                seen,
            );
        }
    }

    if let Some(prefix_items) = obj.get("prefixItems").and_then(Value::as_array) {
        let prefix_ptr = join_pointer(pointer, "prefixItems");
        for (i, item) in prefix_items.iter().enumerate() {
            let item_ptr = join_index(&prefix_ptr, i);
            if !item.is_object() {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationPropType,
                    item_ptr,
                    "Host-bound component \"prefixItems\" entry must be an object schema (boolean schemas are forbidden)",
                ));
                continue;
            }
            validate_host_bound_closed_schema(
                item,
                catalog,
                root_schema,
                &item_ptr,
                errors,
                false,
                seen,
            );
        }
    }

    if let Some(branches) = obj.get("allOf").and_then(Value::as_array) {
        let all_of_ptr = join_pointer(pointer, "allOf");
        for (i, b) in branches.iter().enumerate() {
            let branch_ptr = join_index(&all_of_ptr, i);
            if !b.is_object() {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationPropType,
                    branch_ptr,
                    "Host-bound component \"allOf\" branch must be an object schema (boolean schemas are forbidden)",
                ));
                continue;
            }
            validate_host_bound_closed_schema(
                b,
                catalog,
                root_schema,
                &branch_ptr,
                errors,
                false,
                seen,
            );
        }
    }
}

fn validate_component_profile_registration(
    comp: RegisteredComponent,
    catalog: &Value,
    errors: &mut Vec<AdmissionError>,
) -> RegisteredComponent {
    let comp_ptr = join_pointer("/components", &comp.name);
    let raw_ext = comp
        .schema
        .as_object()
        .and_then(|o| o.get("metadata"))
        .and_then(Value::as_object)
        .and_then(|m| m.get("extensions"))
        .and_then(Value::as_object)
        .and_then(|e| e.get(COM_AIMPACT_GENUI_EXTENSION_KEY));
    let Some(raw_ext) = raw_ext else {
        return comp;
    };

    let decl_ptr = format!("{comp_ptr}/metadata/extensions/{COM_AIMPACT_GENUI_EXTENSION_KEY}");
    let decl = match validate_com_aimpact_genui_declaration(raw_ext, &decl_ptr) {
        Ok(d) => d,
        Err(err) => {
            errors.push(err);
            return comp;
        }
    };

    let (props, required) = collect_effective_properties(&comp.schema, Some(catalog));
    let (hb_decl, tf_opt) = match &decl {
        ComAimpactGenuiDeclaration::HostBound(hb) => (Some(hb), hb.text_format.as_ref()),
        ComAimpactGenuiDeclaration::TextFormatOnly(tf) => (None, Some(tf)),
    };

    if let Some(tf_map) = tf_opt {
        let tf_ptr = join_pointer(&decl_ptr, "textFormat");
        for prop_name in tf_map.keys() {
            let fragments = props.get(prop_name);
            let is_data_prop = hb_decl.is_some_and(|hb| hb.data_prop == *prop_name);
            let is_child_prop = comp.child_refs.single_refs.contains(prop_name)
                || comp.child_refs.list_refs.contains(prop_name);
            let valid = fragments.is_some_and(|frags| {
                !is_data_prop
                    && !is_child_prop
                    && prop_name != "id"
                    && prop_name != "component"
                    && conjunction_has(frags, |f| {
                        is_string_text_prop_schema(f, catalog, Some(&comp.schema))
                    })
            });
            if !valid {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationDeclaration,
                    join_pointer(&tf_ptr, prop_name),
                    format!(
                        "textFormat key \"{prop_name}\" on component \"{}\" must reference a string text prop of that component",
                        comp.name
                    ),
                ));
            }
        }
    }

    if let Some(hb) = hb_decl {
        validate_host_bound_closed_schema(
            &comp.schema,
            catalog,
            &comp.schema,
            &comp_ptr,
            errors,
            true,
            &mut BTreeSet::new(),
        );

        let props_ptr = join_pointer(&comp_ptr, "properties");
        let data_frags = props.get(&hb.data_prop);
        let data_valid = data_frags.is_some_and(|frags| {
            !frags.iter().any(|f| {
                ref_chain_has_all_of(f, catalog, Some(&comp.schema))
                    || contains_numeric_or_function_schema(
                        f,
                        catalog,
                        Some(&comp.schema),
                        &mut BTreeSet::new(),
                    )
            }) && conjunction_has(frags, |f| {
                is_exact_data_binding_schema_with_root(f, catalog, Some(&comp.schema))
            })
        });
        if !data_valid {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::RegistrationDataProp,
                join_pointer(&props_ptr, &hb.data_prop),
                format!(
                    "Host-bound component \"{}\" dataProp \"{}\" must be typed strictly as DataBinding",
                    comp.name, hb.data_prop
                ),
            ));
        }
        if !required.contains(&hb.data_prop) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::RegistrationDataProp,
                join_pointer(&comp_ptr, "required"),
                format!(
                    "Host-bound component \"{}\" must require dataProp \"{}\"",
                    comp.name, hb.data_prop
                ),
            ));
        }

        for (prop_name, frags) in &props {
            if prop_name == "component" || prop_name == "id" || prop_name == &hb.data_prop {
                continue;
            }
            let prop_ptr = join_pointer(&props_ptr, prop_name);
            if frags
                .iter()
                .any(|f| is_exact_data_binding_schema_with_root(f, catalog, Some(&comp.schema)))
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationDataProp,
                    prop_ptr,
                    format!(
                        "Host-bound component \"{}\" may declare only one DataBinding prop (\"{}\")",
                        comp.name, hb.data_prop
                    ),
                ));
                continue;
            }
            if frags.iter().any(|f| {
                contains_numeric_or_function_schema(
                    f,
                    catalog,
                    Some(&comp.schema),
                    &mut BTreeSet::new(),
                )
            }) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationNumericProp,
                    prop_ptr,
                    format!(
                        "Host-bound component \"{}\" prop \"{prop_name}\" must not allow numbers, DynamicNumber, or function calls",
                        comp.name
                    ),
                ));
                continue;
            }
            if frags
                .iter()
                .any(|f| ref_chain_has_all_of(f, catalog, Some(&comp.schema)))
                || !conjunction_has(frags, |f| {
                    is_allowed_auxiliary_prop_for_host_bound(
                        prop_name,
                        f,
                        catalog,
                        Some(&comp.schema),
                    )
                })
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::RegistrationPropType,
                    prop_ptr,
                    format!(
                        "Host-bound component \"{}\" prop \"{prop_name}\" is not an allowed enum, boolean, identifier array, plain string, or visibleWhen",
                        comp.name
                    ),
                ));
            }
        }
    }

    let mut out = comp;
    match decl {
        ComAimpactGenuiDeclaration::HostBound(hb) => {
            out.text_format = hb.text_format.clone().unwrap_or_default();
            out.host_bound = Some(hb);
        }
        ComAimpactGenuiDeclaration::TextFormatOnly(tf) => {
            out.text_format = tf;
        }
    }
    out
}

/// Registers an A2UI v1.0 catalog for the Host entry, enforcing D3.1 and D3.4 when `profile_enabled` is true.
pub fn register_catalog(raw_catalog: &Value, profile_enabled: bool) -> RegisterCatalogResult {
    let mut catalog = register_v1_catalog(raw_catalog)?;
    let mut errors = Vec::new();

    if profile_enabled {
        for (fn_name, fn_def) in &catalog.functions {
            let writes_flag = fn_def
                .schema
                .as_object()
                .and_then(|o| o.get("metadata"))
                .and_then(Value::as_object)
                .and_then(|m| m.get("extensions"))
                .and_then(Value::as_object)
                .and_then(|e| e.get(COM_AIMPACT_GENUI_EXTENSION_KEY))
                .and_then(Value::as_object)
                .and_then(|d| d.get("writesDataModel"))
                .and_then(Value::as_bool)
                == Some(true);
            if DATA_MODEL_WRITER_FN_NAMES.contains(&fn_name.as_str()) || writes_flag {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::DataModelWrite,
                    join_pointer("/functions", fn_name),
                    format!(
                        "Catalog function \"{fn_name}\" writes to the data model and is forbidden under the host-binding profile"
                    ),
                ));
            }
        }
    }

    let definition_ref = catalog.definition.clone();
    let old_components = std::mem::take(&mut catalog.components);
    let mut enriched = BTreeMap::new();
    for (name, comp) in old_components {
        let updated = validate_component_profile_registration(comp, &definition_ref, &mut errors);
        enriched.insert(name, updated);
    }
    catalog.components = enriched;

    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(catalog)
}

// --- Model channel & input path rules (D3.4) -----------------------------------------------

#[must_use]
pub fn check_model_channel_members(
    raw_payload: &Value,
    policy: Option<&CatalogPolicy>,
) -> Vec<AdmissionError> {
    let Some(obj) = raw_payload.as_object() else {
        return vec![AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            "",
            "Model payload must be an object",
        )];
    };
    let empty = BTreeSet::new();
    let allowed = policy.map_or(&empty, |p| &p.allowed_members);
    let mut errors = Vec::new();

    for (key, value) in obj {
        if key == "components" || key == "bindings" {
            continue;
        }
        if key == "createSurface"
            && value
                .as_object()
                .is_some_and(|cs| cs.contains_key("dataModel"))
        {
            if !allowed.contains(&AllowedPolicyMember::CreateSurfaceDataModel) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::DataModelWrite,
                    "/createSurface/dataModel",
                    "Model channel cannot supply createSurface.dataModel",
                ));
            }
            continue;
        }
        let rule = match key.as_str() {
            "updateDataModel" => Some((
                AllowedPolicyMember::UpdateDataModel,
                AdmissionErrorCode::DataModelWrite,
            )),
            "dataModel" => Some((
                AllowedPolicyMember::CreateSurfaceDataModel,
                AdmissionErrorCode::DataModelWrite,
            )),
            "callRendererFunction" => Some((
                AllowedPolicyMember::CallRendererFunction,
                AdmissionErrorCode::MemberNotAllowed,
            )),
            "agentFunctionResponse" => Some((
                AllowedPolicyMember::AgentFunctionResponse,
                AdmissionErrorCode::MemberNotAllowed,
            )),
            _ => None,
        };
        if let Some((policy_key, code)) = rule {
            if !allowed.contains(&policy_key) {
                errors.push(AdmissionError::new(
                    code,
                    join_pointer("", key),
                    format!("Model channel member \"{key}\" is not allowed by catalog policy"),
                ));
            }
            continue;
        }
        errors.push(AdmissionError::new(
            AdmissionErrorCode::MemberNotAllowed,
            join_pointer("", key),
            format!(
                "Unexpected model channel member \"{key}\" (only components and bindings are allowed)"
            ),
        ));
    }

    errors
}

/// Validates a non-Host-bound input component's two-way binding path under ADR-068 D3.4.
pub fn parse_ui_input_path(path: &str) -> Result<(), (AdmissionErrorCode, String)> {
    if !is_strict_json_pointer(path, false) {
        return Err((
            AdmissionErrorCode::InputPathOutsideUi,
            format!("Input path \"{path}\" must be a valid RFC 6901 JSON Pointer under /ui/"),
        ));
    }
    let segments: Vec<String> = path[1..]
        .split('/')
        .map(|s| unescape_pointer_token(s).unwrap_or_else(|_| s.to_owned()))
        .collect();
    if segments[0] == "bindings" || segments[0] == "status" {
        return Err((
            AdmissionErrorCode::DataModelWrite,
            format!(
                "Input binding \"{path}\" cannot target Host-owned /{} subtree",
                segments[0]
            ),
        ));
    }
    if segments.len() < 2 || segments[0] != "ui" || segments.iter().any(String::is_empty) {
        return Err((
            AdmissionErrorCode::InputPathOutsideUi,
            format!("Input path \"{path}\" must be under /ui/<key>"),
        ));
    }
    if let Some(forbidden) = find_forbidden_data_path_segment(path) {
        return Err((
            AdmissionErrorCode::InputPathOutsideUi,
            format!("Input path \"{path}\" uses forbidden segment \"{forbidden}\""),
        ));
    }
    Ok(())
}

fn holds_data_binding(schema: &Value, catalog: &Value) -> bool {
    if is_exact_data_binding_schema(schema, catalog) {
        return true;
    }
    schema
        .as_object()
        .and_then(|o| o.get("allOf"))
        .and_then(Value::as_array)
        .is_some_and(|branches| {
            branches
                .iter()
                .any(|b| b.is_object() && holds_data_binding(b, catalog))
        })
}

pub fn check_component_channel_rules(
    comp: &ComponentInstance,
    def: Option<&RegisteredComponent>,
    catalog: Option<&Value>,
    comp_ptr: &str,
    policy: Option<&CatalogPolicy>,
    profile_enabled: bool,
    errors: &mut Vec<AdmissionError>,
) {
    let empty = BTreeSet::new();
    let allowed = policy.map_or(&empty, |p| &p.allowed_members);

    for &bare_key in BARE_MIXIN_KEYS {
        if !comp.contains_key(bare_key) {
            continue;
        }
        if bare_key == "accessibility" && def.is_some_and(|d| d.host_bound.is_some()) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::AccessibilityModelText,
                format!("{comp_ptr}/accessibility"),
                "Bare \"accessibility\" is not allowed in strict A2UI v1.0 admission",
            ));
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::MemberNotAllowed,
                format!("{comp_ptr}/{bare_key}"),
                format!("Bare \"{bare_key}\" is not allowed in strict A2UI v1.0; use \"@{bare_key}\""),
            ));
        }
    }

    if comp.contains_key("@checks") && !allowed.contains(&AllowedPolicyMember::Checks) {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::MemberNotAllowed,
            format!("{comp_ptr}/@checks"),
            "\"@checks\" is not allowed by catalog policy",
        ));
    }

    if let Some(meta_val) = comp.get("@metadata") {
        let has_ext = meta_val
            .as_object()
            .is_some_and(|m| m.contains_key("extensions"));
        if !has_ext || !allowed.contains(&AllowedPolicyMember::MetadataExtensions) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::MemberNotAllowed,
                format!("{comp_ptr}/@metadata"),
                "\"@metadata.extensions\" is not allowed by catalog policy",
            ));
        }
    }

    if comp
        .get("action")
        .and_then(Value::as_object)
        .is_some_and(|a| a.contains_key("functionCall"))
        && !allowed.contains(&AllowedPolicyMember::ActionFunctionCall)
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::MemberNotAllowed,
            format!("{comp_ptr}/action/functionCall"),
            "Action \"functionCall\" is not allowed by catalog policy",
        ));
    }

    let Some(def) = def else {
        return;
    };
    if !profile_enabled || def.host_bound.is_some() {
        return;
    }

    let mut input_props = BTreeSet::new();
    if let Some(comp_name) = component_type(comp)
        && let Some(known) = input_binding_prop_for_component(comp_name)
    {
        input_props.insert(known.to_owned());
    }
    if let Some(cat) = catalog {
        let (props, _) = collect_effective_properties(&def.schema, Some(cat));
        for (prop_key, frags) in props {
            if frags.iter().any(|f| holds_data_binding(f, cat)) {
                input_props.insert(prop_key);
            }
        }
    }

    for prop_key in input_props {
        let Some(raw_obj) = comp.get(&prop_key).and_then(Value::as_object) else {
            continue;
        };
        let val_ptr = join_pointer(comp_ptr, &prop_key);
        if raw_obj.contains_key("path") && !raw_obj.contains_key("@path") {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::BindingShape,
                val_ptr,
                "Bare {path} without \"@\" is rejected in strict A2UI v1.0",
            ));
        } else if let Some(path_val) = raw_obj.get("@path") {
            if raw_obj.len() != 1 || !path_val.is_string() {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::BindingShape,
                    val_ptr,
                    "DataBinding must be exactly {\"@path\": string}",
                ));
            } else if let Some(path_str) = path_val.as_str()
                && let Err((code, reason)) = parse_ui_input_path(path_str)
            {
                errors.push(AdmissionError::new(code, format!("{val_ptr}/@path"), reason));
            }
        }
    }
}

// --- Host-bound syntax & binding resolution (D3.2, D3.3, D3.7) -----------------------------

fn is_valid_binding_name(name: &str) -> bool {
    let len = name.len();
    (1..=64).contains(&len)
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && !FORBIDDEN_DATA_PATH_SEGMENTS.contains(&name)
}

/// Parses an ADR-068 D3.2 Host-bound data prop path (`/bindings/<name>`).
pub fn parse_host_binding_path(path: &str) -> Result<String, String> {
    if !is_strict_json_pointer(path, false) {
        return Err(format!(
            "Binding path \"{path}\" must be a valid RFC 6901 JSON Pointer \"/bindings/<name>\""
        ));
    }
    let segments: Vec<String> = path[1..]
        .split('/')
        .map(|s| unescape_pointer_token(s).unwrap_or_else(|_| s.to_owned()))
        .collect();
    if segments.len() != 2 || segments[0] != "bindings" {
        return Err(format!(
            "Binding path \"{path}\" must be exactly /bindings/<name> with no sub-paths"
        ));
    }
    let name = &segments[1];
    if !is_valid_binding_name(name) {
        return Err(format!(
            "Binding name \"{name}\" must match ^[A-Za-z0-9_-]{{1,64}}$ and must not be a reserved segment"
        ));
    }
    Ok(name.clone())
}

pub fn check_host_bound_syntax(
    comp: &ComponentInstance,
    host_bound: &ComAimpactGenuiHostBoundDeclaration,
    comp_ptr: &str,
    errors: &mut Vec<AdmissionError>,
) {
    let data_prop = &host_bound.data_prop;
    let data_val = comp.get(data_prop);
    let data_ptr = join_pointer(comp_ptr, data_prop);

    if let Some(obj) = data_val.and_then(Value::as_object)
        && (obj.contains_key("@call") || obj.contains_key("call"))
    {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::BindingFunction,
            data_ptr,
            format!("Host-bound data prop \"{data_prop}\" cannot use a function call"),
        ));
    } else if let Some(obj) = data_val.and_then(Value::as_object)
        && obj.len() == 1
        && let Some(path_str) = obj.get("@path").and_then(Value::as_str)
    {
        if let Err(reason) = parse_host_binding_path(path_str) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::BindingPath,
                format!("{data_ptr}/@path"),
                reason,
            ));
        }
    } else {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::BindingShape,
            data_ptr,
            format!("Host-bound data prop \"{data_prop}\" must be exactly {{\"@path\": string}}"),
        ));
    }

    if let Some(a11y) = comp.get("@accessibility") {
        if let Some(a11y_obj) = a11y.as_object() {
            if a11y_obj.contains_key("label") {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::AccessibilityModelText,
                    format!("{comp_ptr}/@accessibility/label"),
                    "Model cannot write @accessibility.label on a Host-bound component",
                ));
            }
            if a11y_obj.contains_key("description") {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::AccessibilityModelText,
                    format!("{comp_ptr}/@accessibility/description"),
                    "Model cannot write @accessibility.description on a Host-bound component",
                ));
            }
            if let Some(hidden) = a11y_obj.get("hidden")
                && !hidden.is_boolean()
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::BindingShape,
                    format!("{comp_ptr}/@accessibility/hidden"),
                    "@accessibility.hidden on a Host-bound component must be a literal boolean",
                ));
            }
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                format!("{comp_ptr}/@accessibility"),
                "@accessibility must be an object",
            ));
        }
    }
}

#[must_use]
pub fn snapshot_validator_key(catalog_id: &str, component_name: &str) -> String {
    format!("{catalog_id}#{component_name}")
}

/// Validates a snapshot value as returned, projects it if `project` is supplied, and re-validates
/// the projection with the same closed validator.
pub fn admit_snapshot_value<F, P>(
    mut validator: F,
    snapshot_root: &Value,
    mut project: Option<P>,
) -> Result<Value, Option<String>>
where
    F: FnMut(&Value) -> SnapshotValidationResult,
    P: FnMut(&Value) -> SnapshotProjectionResult,
{
    if let SnapshotValidationResult::Err { error } = validator(snapshot_root) {
        return Err(error);
    }
    let Some(ref mut project_fn) = project else {
        return Ok(snapshot_root.clone());
    };
    let projected = match project_fn(snapshot_root) {
        SnapshotProjectionResult::Ok { value } => value,
        SnapshotProjectionResult::Err { error } => return Err(Some(error)),
    };
    match validator(&projected) {
        SnapshotValidationResult::Ok => Ok(projected),
        SnapshotValidationResult::Err { error } => Err(Some(format!(
            "Snapshot projection: {}",
            error.as_deref().unwrap_or("failed closed validation")
        ))),
    }
}

// --- Text field discovery & checking (D3.5) ------------------------------------------------

#[must_use]
pub fn find_nested_function_call(value: &Value, pointer: &str) -> Option<String> {
    match value {
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                if let Some(hit) = find_nested_function_call(item, &join_index(pointer, i)) {
                    return Some(hit);
                }
            }
            None
        }
        Value::Object(map) => {
            if map.contains_key("@call") || (map.contains_key("call") && map.contains_key("args")) {
                return Some(pointer.to_owned());
            }
            for (k, child) in map {
                if let Some(hit) = find_nested_function_call(child, &join_pointer(pointer, k)) {
                    return Some(hit);
                }
            }
            None
        }
        _ => None,
    }
}

fn is_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_exempt_standard_identifier_path(
    catalog_id: &str,
    comp_type: &str,
    top_key: &str,
    segments: &[String],
) -> bool {
    if catalog_id != STANDARD_CATALOG_ID {
        return false;
    }
    let is_option_value =
        segments.len() == 3 && segments[0] == "options" && is_ascii_digits(&segments[1]) && segments[2] == "value";
    let is_tab_id =
        segments.len() == 3 && segments[0] == "tabs" && is_ascii_digits(&segments[1]) && segments[2] == "id";
    let is_citation_item =
        segments.len() == 2 && segments[0] == "citations" && is_ascii_digits(&segments[1]);

    match comp_type {
        "FilterBar" => top_key == "filterId" || top_key == "defaultValue" || is_option_value,
        "ChoicePicker" => is_option_value,
        "UpgradeRequired" => top_key == "missingCatalogId" || top_key == "missingComponent",
        "Tabs" => is_tab_id,
        "Narrative" | "Callout" => is_citation_item,
        _ => false,
    }
}

fn prop_name_from_segments(segments: &[String]) -> String {
    for seg in segments.iter().rev() {
        if !is_ascii_digits(seg) {
            return seg.clone();
        }
    }
    segments.last().cloned().unwrap_or_default()
}

#[must_use]
pub fn filter_model_text_fields(
    comp: &ComponentInstance,
    def: &RegisteredComponent,
    comp_ptr: &str,
    raw_matches: &[SchemaEvalStringMatch],
) -> Vec<CheckedTextField> {
    let mut order: Vec<String> = Vec::new();
    let mut by_pointer: BTreeMap<String, CheckedTextField> = BTreeMap::new();
    let comp_name = component_type(comp).unwrap_or("");
    let input_binding_prop = if def.host_bound.is_none() {
        input_binding_prop_for_component(comp_name)
    } else {
        None
    };
    let prefix = format!("{comp_ptr}/");

    for m in raw_matches {
        if !m.pointer.starts_with(&prefix) {
            continue;
        }
        let rel_ptr = &m.pointer[comp_ptr.len()..];
        let segments: Vec<String> = rel_ptr[1..]
            .split('/')
            .map(|s| unescape_pointer_token(s).unwrap_or_else(|_| s.to_owned()))
            .collect();
        let top_key = &segments[0];

        if ENVELOPE_OR_PREDICATE_TOP_KEYS.contains(&top_key.as_str()) {
            continue;
        }
        if def
            .host_bound
            .as_ref()
            .is_some_and(|hb| hb.data_prop == *top_key)
        {
            continue;
        }
        if input_binding_prop == Some(top_key.as_str())
            && comp.get(top_key).is_some_and(Value::is_object)
        {
            continue;
        }
        if is_exempt_standard_identifier_path(&def.catalog_id, comp_name, top_key, &segments) {
            continue;
        }

        if let Some(existing) = by_pointer.get(&m.pointer)
            && (!existing.value.is_string() || m.value.is_string())
        {
            continue;
        }

        let is_markdown_subset = segments.len() == 1
            && def
                .text_format
                .get(top_key)
                .is_some_and(|f| f == "markdown-subset");

        if !by_pointer.contains_key(&m.pointer) {
            order.push(m.pointer.clone());
        }
        by_pointer.insert(
            m.pointer.clone(),
            CheckedTextField {
                pointer: m.pointer.clone(),
                prop_name: prop_name_from_segments(&segments),
                value: m.value.clone(),
                is_markdown_subset,
            },
        );
    }

    if def.host_bound.is_none()
        && let Some(a11y) = comp.get("@accessibility").and_then(Value::as_object)
    {
        for (k, prop_label) in [
            ("label", "@accessibility.label"),
            ("description", "@accessibility.description"),
        ] {
            if let Some(v) = a11y.get(k) {
                let ptr = format!("{comp_ptr}/@accessibility/{k}");
                if !by_pointer.contains_key(&ptr) {
                    order.push(ptr.clone());
                    by_pointer.insert(
                        ptr.clone(),
                        CheckedTextField {
                            pointer: ptr,
                            prop_name: prop_label.to_owned(),
                            value: v.clone(),
                            is_markdown_subset: false,
                        },
                    );
                }
            }
        }
    }

    order
        .into_iter()
        .filter_map(|p| by_pointer.remove(&p))
        .collect()
}

#[must_use]
pub fn collect_component_text_fields(
    comp: &ComponentInstance,
    def: &RegisteredComponent,
    catalog: &Value,
    comp_ptr: &str,
) -> Vec<CheckedTextField> {
    let extra_keys = if def.checkable {
        COMPONENT_CHECKABLE_ENVELOPE_KEYS
    } else {
        COMPONENT_BASE_ENVELOPE_KEYS
    };
    let comp_val = Value::Object(comp.clone());
    let (_, matches) = validate_closed_object_schema(
        &comp_val,
        &def.schema,
        Some(catalog),
        comp_ptr,
        extra_keys,
        true,
    );
    filter_model_text_fields(comp, def, comp_ptr, &matches)
}

pub fn check_collected_text_fields_are_strings(
    fields: &[CheckedTextField],
    errors: &mut Vec<AdmissionError>,
    skip_pointers: Option<&BTreeSet<String>>,
) {
    for field in fields {
        if !field.value.is_string()
            && !skip_pointers.is_some_and(|s| s.contains(&field.pointer))
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::TextNotString,
                &field.pointer,
                format!(
                    "Checked text prop \"{}\" must be a plain JSON string (no @path or @call)",
                    field.prop_name
                ),
            ));
        }
    }
}

pub fn run_check_text_for_fields(
    comp: &ComponentInstance,
    fields: &[CheckedTextField],
    presentation: Presentation,
    own_binding: Option<&OwnBindingContext>,
    check_text: &mut dyn FnMut(&CheckTextInput) -> CheckTextResult,
    errors: &mut Vec<AdmissionError>,
) {
    let cid = component_id(comp).unwrap_or("").to_owned();
    let ctype = component_type(comp).unwrap_or("").to_owned();

    for field in fields {
        let Some(raw_str) = field.value.as_str() else {
            continue;
        };
        let text = if field.is_markdown_subset {
            match parse_model_text(raw_str, ModelTextFormat::MarkdownSubset) {
                ParsedText::Ok { plain_text, .. } => plain_text,
                ParsedText::Err(err) => {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::TextMarkup,
                        &field.pointer,
                        format!("{} (offset {})", err.message, err.offset),
                    ));
                    continue;
                }
            }
        } else {
            raw_str.to_owned()
        };

        let input = CheckTextInput {
            text,
            pointer: field.pointer.clone(),
            component_id: cid.clone(),
            component_type: ctype.clone(),
            presentation,
            own_binding: own_binding.cloned(),
        };
        if let CheckTextResult::Err { reason } = check_text(&input) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::TextRejected,
                &field.pointer,
                reason,
            ));
        }
    }
}

// --- Catalog lookup & full `admit_model_submission` ----------------------------------------

pub fn lookup_component_catalog<'a>(
    comp: &ComponentInstance,
    pointer: &str,
    catalogs: &'a BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
) -> Result<&'a RegisteredCatalog, AdmissionError> {
    let raw_catalog_id: Option<&str> = if let Some(val) = comp.get("@catalogId") {
        val.as_str().filter(|s| !s.is_empty())
    } else if !default_catalog_id.is_empty() {
        Some(default_catalog_id)
    } else {
        None
    };

    let Some(cat_id) = raw_catalog_id else {
        let id_desc = comp
            .get("id")
            .map_or_else(|| "undefined".to_owned(), describe_untrusted_value);
        return Err(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            format!("{pointer}/@catalogId"),
            format!("Component {id_desc} has an invalid \"@catalogId\" (must be a non-empty string)"),
        ));
    };

    catalogs.get(cat_id).ok_or_else(|| {
        AdmissionError::new(
            AdmissionErrorCode::CatalogNotInstalled,
            format!("{pointer}/@catalogId"),
            format!("Catalog \"{cat_id}\" is not installed for this item"),
        )
    })
}

pub type BindingResolverFn<'a> = &'a mut dyn FnMut(&Value, &str) -> BindingResolveResult;
pub type SnapshotValidatorFn<'a> = &'a mut dyn FnMut(&str, &Value) -> SnapshotValidationResult;
pub type SnapshotProjectorFn<'a> = &'a mut dyn FnMut(&Value) -> SnapshotProjectionResult;
pub type CheckTextFn<'a> = &'a mut dyn FnMut(&CheckTextInput) -> CheckTextResult;
pub type BeforeTextCheckFn<'a> = &'a mut dyn FnMut(
    &[ComponentInstance],
    &BTreeMap<String, AdmittedBindingRecord>,
    &BTreeMap<String, HostBoundIdentity>,
) -> bool;

/// Callback hooks invoked synchronously during [`admit_model_submission`].
#[derive(Default)]
pub struct AdmitHooks<'a> {
    pub resolver: Option<BindingResolverFn<'a>>,
    pub validate_snapshot: Option<SnapshotValidatorFn<'a>>,
    pub has_snapshot_validator: Option<&'a dyn Fn(&str) -> bool>,
    pub project_snapshot: Option<SnapshotProjectorFn<'a>>,
    pub on_before_text_check: Option<BeforeTextCheckFn<'a>>,
    pub check_text: Option<CheckTextFn<'a>>,
}

pub struct AdmitOptions<'a> {
    pub default_catalog_id: &'a str,
    pub catalogs: &'a BTreeMap<String, RegisteredCatalog>,
    pub presentation: Presentation,
    pub profile_enabled: bool,
    pub policy: Option<&'a CatalogPolicy>,
    pub trusted_sources: Option<&'a BTreeSet<String>>,
    pub prior: Option<&'a PriorSurfaceState>,
    pub validation_config: ValidationConfig,
}

struct ResolvedEntry {
    index: usize,
    comp: ComponentInstance,
    catalog_id: String,
    def: RegisteredComponent,
    text_fields: Vec<CheckedTextField>,
}

/// Strict A2UI v1.0 + ADR-068 D3 Host-binding profile admission.
pub fn admit_model_submission(
    submission: &Value,
    options: &AdmitOptions<'_>,
    hooks: &mut AdmitHooks<'_>,
) -> AdmitResult {
    let profile_enabled = options.profile_enabled;
    let mut errors = Vec::new();

    if profile_enabled && hooks.check_text.is_none() {
        return Err(vec![AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            "",
            "checkText hook is required when the host-binding profile is enabled",
        )]);
    }

    errors.extend(check_model_channel_members(submission, options.policy));
    if !errors.is_empty() {
        return Err(errors);
    }

    if let Some(hit) = validate_payload_depth_and_paths(submission, 0, "", false) {
        return Err(vec![AdmissionError::new(hit.code, hit.pointer, hit.message)]);
    }

    let obj = submission.as_object().unwrap();
    let Some(raw_components) = obj.get("components").and_then(Value::as_array).filter(|a| !a.is_empty()) else {
        return Err(vec![AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            "/components",
            "components must be a non-empty array",
        )]);
    };

    let empty_map = Map::new();
    let submitted_bindings: &Map<String, Value> = match obj.get("bindings") {
        None => &empty_map,
        Some(Value::Object(m)) => m,
        Some(_) => {
            return Err(vec![AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                "/bindings",
                "bindings must be an object map",
            )]);
        }
    };

    if !options.catalogs.contains_key(options.default_catalog_id) {
        return Err(vec![AdmissionError::new(
            AdmissionErrorCode::CatalogNotInstalled,
            "",
            format!(
                "Default catalog \"{}\" is not installed",
                options.default_catalog_id
            ),
        )]);
    }

    let core_registry = build_core_catalog_registry(options.catalogs);
    let mut components = Vec::new();
    let mut resolved_entries: Vec<ResolvedEntry> = Vec::new();
    let mut topology_map: BTreeMap<String, TopologyEntry> = BTreeMap::new();
    let mut seen_ids = BTreeSet::new();

    for (i, raw_comp) in raw_components.iter().enumerate() {
        let ptr = format!("/components/{i}");
        let Some(comp) = raw_comp.as_object() else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                ptr,
                "Component must be an object",
            ));
            continue;
        };

        if let Some(id) = component_id(comp).filter(|s| !s.is_empty())
            && !seen_ids.insert(id.to_owned())
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                format!("{ptr}/id"),
                format!("Duplicate component id \"{id}\""),
            ));
            continue;
        }

        let target_catalog =
            match lookup_component_catalog(comp, &ptr, options.catalogs, options.default_catalog_id)
            {
                Ok(c) => c,
                Err(err) => {
                    errors.push(err);
                    continue;
                }
            };
        let def = component_type(comp).and_then(|ct| target_catalog.components.get(ct));

        let pre_err_count = errors.len();
        check_component_channel_rules(
            comp,
            def,
            Some(&target_catalog.definition),
            &ptr,
            options.policy,
            profile_enabled,
            &mut errors,
        );

        if profile_enabled
            && options.presentation == Presentation::Report
            && let Some(fn_ptr) = find_nested_function_call(raw_comp, &ptr)
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::BindingFunction,
                fn_ptr,
                "Function calls (\"@call\") are forbidden in \"report\" presentation",
            ));
        }

        if profile_enabled
            && let Some(hb) = def.and_then(|d| d.host_bound.as_ref())
        {
            check_host_bound_syntax(comp, hb, &ptr, &mut errors);
        }

        let v1_opts = ValidateComponentOptions {
            catalogs: options.catalogs,
            surface_default_catalog_id: Some(options.default_catalog_id),
            config: options.validation_config,
            surface_id: None,
            pointer: &ptr,
            collect_text: profile_enabled,
        };
        let v1_res = validate_v1_component_with_registry(raw_comp, &v1_opts, &core_registry);

        let raw_matches = match &v1_res {
            Ok(ok) => ok.text_matches.as_deref().unwrap_or(&[]),
            Err(fail) => fail.text_matches.as_deref().unwrap_or(&[]),
        };
        let text_fields = if profile_enabled && let Some(d) = def {
            filter_model_text_fields(comp, d, &ptr, raw_matches)
        } else {
            Vec::new()
        };

        if profile_enabled && def.is_some() {
            let pre_ptrs: BTreeSet<String> = errors[pre_err_count..]
                .iter()
                .map(|e| e.pointer.clone())
                .collect();
            check_collected_text_fields_are_strings(&text_fields, &mut errors, Some(&pre_ptrs));
        }

        let validated = match v1_res {
            Err(fail) => {
                let existing_ptrs: BTreeSet<String> = errors[pre_err_count..]
                    .iter()
                    .map(|e| e.pointer.clone())
                    .collect();
                for err in fail.errors {
                    if !existing_ptrs.contains(&err.pointer) {
                        errors.push(err.into_admission_error());
                    }
                }
                continue;
            }
            Ok(ok) => ok,
        };

        if errors.len() > pre_err_count {
            continue;
        }
        let Some(validated_def) = validated.def else {
            continue;
        };

        let cid = component_id(&validated.component).unwrap().to_owned();
        topology_map.insert(
            cid,
            TopologyEntry {
                comp: validated.component.clone(),
                pointer: ptr,
                def: Some(validated_def.clone()),
            },
        );
        components.push(validated.component.clone());
        resolved_entries.push(ResolvedEntry {
            index: i,
            comp: validated.component,
            catalog_id: validated.catalog_id,
            def: validated_def,
            text_fields,
        });
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    let topo_errors =
        validate_surface_topology(&topology_map, options.validation_config, None, "/components");
    if !topo_errors.is_empty() {
        return Err(topo_errors
            .into_iter()
            .map(crate::error::A2uiMessageValidationError::into_admission_error)
            .collect());
    }

    if profile_enabled {
        let template_reachable = collect_template_reachable_ids(&topology_map);
        for entry in &resolved_entries {
            let cid = component_id(&entry.comp).unwrap();
            if entry.def.host_bound.is_some() && template_reachable.contains(cid) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::BindingTemplate,
                    format!("/components/{}", entry.index),
                    format!("Host-bound component \"{cid}\" cannot appear inside a template"),
                ));
            }
        }
        if !errors.is_empty() {
            return Err(errors);
        }
    }

    let (bindings, host_bound_by_component_id) = if profile_enabled {
        resolve_and_admit_bindings(
            &resolved_entries,
            submitted_bindings,
            options.prior,
            options.trusted_sources,
            hooks,
        )?
    } else {
        (BTreeMap::new(), BTreeMap::new())
    };

    if let Some(on_before) = hooks.on_before_text_check.as_deref_mut()
        && !on_before(&components, &bindings, &host_bound_by_component_id)
    {
        return Err(vec![AdmissionError::new(
            AdmissionErrorCode::TextRejected,
            "",
            "Submission rejected before text check",
        )]);
    }

    if profile_enabled
        && let Some(check_text) = hooks.check_text.as_deref_mut()
    {
        for entry in &resolved_entries {
            let cid = component_id(&entry.comp).unwrap();
            let own_binding = entry.def.host_bound.as_ref().map(|hb| {
                let ident = &host_bound_by_component_id[cid];
                let rec = &bindings[&ident.binding_name];
                OwnBindingContext {
                    binding_name: ident.binding_name.clone(),
                    component_type: ident.component.clone(),
                    catalog_id: ident.catalog_id.clone(),
                    source_id: rec.source_id.clone(),
                    snapshot_root: rec.snapshot_root.clone(),
                    evidence_pointers: hb.evidence.clone(),
                }
            });
            run_check_text_for_fields(
                &entry.comp,
                &entry.text_fields,
                options.presentation,
                own_binding.as_ref(),
                check_text,
                &mut errors,
            );
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(AdmitSuccess {
        components,
        bindings,
        host_bound_by_component_id,
    })
}

#[allow(clippy::type_complexity)]
fn resolve_and_admit_bindings(
    resolved_entries: &[ResolvedEntry],
    submitted_bindings: &Map<String, Value>,
    prior: Option<&PriorSurfaceState>,
    trusted_sources: Option<&BTreeSet<String>>,
    hooks: &mut AdmitHooks<'_>,
) -> Result<
    (
        BTreeMap<String, AdmittedBindingRecord>,
        BTreeMap<String, HostBoundIdentity>,
    ),
    Vec<AdmissionError>,
> {
    let mut errors = Vec::new();
    let mut next_bindings: BTreeMap<String, AdmittedBindingRecord> = BTreeMap::new();
    let mut host_bound_by_comp_id: BTreeMap<String, HostBoundIdentity> = BTreeMap::new();
    let mut binding_owner_in_submit: BTreeMap<String, (String, String, String)> = BTreeMap::new();
    let mut prior_binding_owner: BTreeMap<String, String> = BTreeMap::new();

    let mut has_invalid_submitted_binding = false;
    for (b_name, ref_entry) in submitted_bindings {
        let b_ptr = join_pointer("/bindings", b_name);
        if !is_valid_binding_name(b_name) {
            has_invalid_submitted_binding = true;
            errors.push(AdmissionError::new(
                AdmissionErrorCode::BindingPath,
                b_ptr,
                format!(
                    "Binding name \"{b_name}\" must match ^[A-Za-z0-9_-]{{1,64}}$ and must not be a reserved segment"
                ),
            ));
            continue;
        }
        if !ref_entry.is_object() {
            has_invalid_submitted_binding = true;
            errors.push(AdmissionError::new(
                AdmissionErrorCode::BindingShape,
                b_ptr,
                format!("Binding \"{b_name}\" entry must be an object"),
            ));
        }
    }

    if let Some(p) = prior {
        for (comp_id, ident) in &p.host_bound_identities {
            prior_binding_owner.insert(ident.binding_name.clone(), comp_id.clone());
        }
        for (b_name, record) in &p.bindings {
            if submitted_bindings.contains_key(b_name) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::IdentityImmutable,
                    join_pointer("/bindings", b_name),
                    format!(
                        "Existing binding \"{b_name}\" is immutable and cannot be re-submitted or overwritten"
                    ),
                ));
            }
            next_bindings.insert(b_name.clone(), record.clone());
        }

        for entry in resolved_entries {
            let cid = component_id(&entry.comp).unwrap();
            let ctype = component_type(&entry.comp).unwrap();
            let ptr = format!("/components/{}", entry.index);
            if p.retired_host_bound_ids.contains(cid) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::IdentityImmutable,
                    format!("{ptr}/id"),
                    format!("Host-bound component id \"{cid}\" was previously deleted and cannot be reused"),
                ));
                continue;
            }
            if entry.def.host_bound.is_none() && p.host_bound_identities.contains_key(cid) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::IdentityImmutable,
                    ptr,
                    format!(
                        "Host-bound component \"{cid}\" cannot change type to non-Host-bound \"{ctype}\""
                    ),
                ));
            }
        }
    }

    for entry in resolved_entries {
        let Some(hb) = &entry.def.host_bound else {
            continue;
        };
        let cid = component_id(&entry.comp).unwrap();
        let ctype = component_type(&entry.comp).unwrap();
        let ptr = format!("/components/{}", entry.index);
        let Some(path_str) = entry
            .comp
            .get(&hb.data_prop)
            .and_then(Value::as_object)
            .and_then(|o| o.get("@path"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let Ok(binding_name) = parse_host_binding_path(path_str) else {
            continue;
        };

        if let Some(p) = prior {
            if p.retired_host_bound_ids.contains(cid) {
                continue;
            }
            if let Some(prev_ident) = p.host_bound_identities.get(cid)
                && (prev_ident.component != ctype
                    || prev_ident.catalog_id != entry.catalog_id
                    || prev_ident.binding_name != binding_name)
            {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::IdentityImmutable,
                    ptr,
                    format!(
                        "Host-bound component \"{cid}\" identity (component, catalogId, binding) is immutable after commit"
                    ),
                ));
                continue;
            }
        }

        if let Some((seen_cid, seen_comp, seen_cat)) = binding_owner_in_submit.get(&binding_name) {
            let msg = if seen_comp != ctype || seen_cat != &entry.catalog_id {
                format!(
                    "Binding \"{binding_name}\" cannot be used by mismatched component type \"{ctype}\""
                )
            } else {
                format!(
                    "Binding \"{binding_name}\" cannot be shared across multiple Host-bound blocks (\"{seen_cid}\" and \"{cid}\")"
                )
            };
            errors.push(AdmissionError::new(
                AdmissionErrorCode::BindingShape,
                join_pointer(&ptr, &hb.data_prop),
                msg,
            ));
            continue;
        }

        if let Some(prev_owner) = prior_binding_owner.get(&binding_name)
            && prev_owner != cid
        {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::BindingShape,
                join_pointer(&ptr, &hb.data_prop),
                format!(
                    "Binding \"{binding_name}\" is owned by Host-bound block \"{prev_owner}\" and cannot be shared with \"{cid}\""
                ),
            ));
            continue;
        }

        binding_owner_in_submit.insert(
            binding_name.clone(),
            (cid.to_owned(), ctype.to_owned(), entry.catalog_id.clone()),
        );

        let val_key = snapshot_validator_key(&entry.catalog_id, ctype);
        if let Some(mut existing_rec) = next_bindings.get(&binding_name).cloned() {
            if existing_rec.component_type != ctype || existing_rec.catalog_id != entry.catalog_id {
                let has_val = hooks
                    .has_snapshot_validator
                    .is_none_or(|f| f(&val_key))
                    && hooks.validate_snapshot.is_some();
                if !has_val {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SnapshotInvalid,
                        join_pointer("/bindings", &binding_name),
                        format!("No closed snapshot validator registered for {val_key}"),
                    ));
                    continue;
                }
                let validate_fn = hooks.validate_snapshot.as_deref_mut().unwrap();
                if let SnapshotValidationResult::Err { error } =
                    validate_fn(&val_key, &existing_rec.snapshot_root)
                {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SnapshotInvalid,
                        join_pointer("/bindings", &binding_name),
                        error.unwrap_or_else(|| {
                            format!(
                                "Existing binding \"{binding_name}\" failed snapshot re-admission for {ctype}"
                            )
                        }),
                    ));
                    continue;
                }
                existing_rec.component_type = ctype.to_owned();
                existing_rec.catalog_id = entry.catalog_id.clone();
                next_bindings.insert(binding_name.clone(), existing_rec);
            }
        } else {
            let Some(ref_entry) = submitted_bindings.get(&binding_name) else {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::BindingPath,
                    format!("{}/@path", join_pointer(&ptr, &hb.data_prop)),
                    format!("Binding \"{binding_name}\" is not present in the submitted binding table"),
                ));
                continue;
            };
            if has_invalid_submitted_binding {
                continue;
            }
            let Some(resolver) = hooks.resolver.as_deref_mut() else {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::BindingUnavailable,
                    join_pointer("/bindings", &binding_name),
                    "No binding resolver configured for Host-bound admission",
                ));
                continue;
            };

            let (resolved_root, source_id) = match resolver(ref_entry, &binding_name) {
                BindingResolveResult::Ok {
                    snapshot_root,
                    source_id,
                } => (snapshot_root, source_id),
                BindingResolveResult::Err { reason } => {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::BindingUnavailable,
                        join_pointer("/bindings", &binding_name),
                        reason.unwrap_or_else(|| {
                            format!("Resolver rejected binding \"{binding_name}\"")
                        }),
                    ));
                    continue;
                }
            };

            if !trusted_sources.is_some_and(|s| s.contains(&source_id)) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SourceUntrusted,
                    join_pointer("/bindings", &binding_name),
                    format!("Source \"{source_id}\" is not in the application's trust policy"),
                ));
                continue;
            }

            let has_val = hooks
                .has_snapshot_validator
                .is_none_or(|f| f(&val_key))
                && hooks.validate_snapshot.is_some();
            if !has_val {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SnapshotInvalid,
                    join_pointer("/bindings", &binding_name),
                    format!("No closed snapshot validator registered for {val_key}"),
                ));
                continue;
            }

            let validate_fn = hooks.validate_snapshot.as_deref_mut().unwrap();
            let admitted_snapshot = match hooks.project_snapshot.as_deref_mut() {
                Some(proj_fn) => admit_snapshot_value(
                    |v| validate_fn(&val_key, v),
                    &resolved_root,
                    Some(|v: &Value| proj_fn(v)),
                ),
                None => admit_snapshot_value(
                    |v| validate_fn(&val_key, v),
                    &resolved_root,
                    None::<fn(&Value) -> SnapshotProjectionResult>,
                ),
            };
            let snapshot_root = match admitted_snapshot {
                Ok(v) => v,
                Err(error) => {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SnapshotInvalid,
                        join_pointer("/bindings", &binding_name),
                        error.unwrap_or_else(|| {
                            format!("Snapshot failed closed validation for {ctype}")
                        }),
                    ));
                    continue;
                }
            };

            let digest = snapshot_digest(&snapshot_root);
            next_bindings.insert(
                binding_name.clone(),
                AdmittedBindingRecord {
                    binding_name: binding_name.clone(),
                    component_type: ctype.to_owned(),
                    catalog_id: entry.catalog_id.clone(),
                    source_id,
                    snapshot_root,
                    digest,
                },
            );
        }

        host_bound_by_comp_id.insert(
            cid.to_owned(),
            HostBoundIdentity {
                component: ctype.to_owned(),
                catalog_id: entry.catalog_id.clone(),
                binding_name,
            },
        );
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    let referenced: BTreeSet<String> = host_bound_by_comp_id
        .values()
        .map(|v| v.binding_name.clone())
        .collect();
    next_bindings.retain(|k, _| referenced.contains(k));

    Ok((next_bindings, host_bound_by_comp_id))
}
