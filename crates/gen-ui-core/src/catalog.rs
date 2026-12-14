//! A2UI v1.0 catalog registration, child-reference extraction, and component/function metadata.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{CoreError, ErrorCode};
use crate::identifier::is_valid_uax31_identifier;
use crate::pointer::{join_index, join_pointer};
use crate::protocol::{PROTOCOL_VERSION, validate_envelope_metadata};
use crate::schema::{
    COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX, collect_effective_properties, resolve_schema_ref,
};

const ALLOWED_CATALOG_KEYS: &[&str] = &[
    "$schema",
    "$id",
    "protocolVersion",
    "$defs",
    "title",
    "description",
    "catalogId",
    "metadata",
    "instructions",
    "components",
    "functions",
];

const VALID_RETURN_TYPES: &[&str] = &[
    "string",
    "number",
    "boolean",
    "array",
    "object",
    "validationResult",
    "any",
    "void",
];

const VALID_ALLOWED_CALLERS: &[&str] = &["rendererOnly", "agentOnly", "rendererOrAgent"];

/// Schema-derived child reference slots on a component definition.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentChildRefs {
    pub single_refs: BTreeSet<String>,
    pub list_refs: BTreeSet<String>,
    pub nested_refs: BTreeMap<String, BTreeSet<String>>,
}

/// Registered component definition compiled from a catalog JSON document.
#[derive(Debug, Clone, PartialEq)]
pub struct RegisteredComponent {
    pub catalog_id: String,
    pub name: String,
    pub schema: Value,
    pub checkable: bool,
    pub child_refs: ComponentChildRefs,
    pub data_binding_props: BTreeSet<String>,
    pub uri_props: BTreeSet<String>,
    pub markdown_props: BTreeSet<String>,
    pub host_bound_data_prop: Option<String>,
    pub allowed_parents: Option<Vec<String>>,
    pub allowed_children: Option<Vec<String>>,
}

/// Caller restriction for a catalog function.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AllowedCallers {
    RendererOnly,
    AgentOnly,
    RendererOrAgent,
}

/// Registered function definition compiled from a catalog JSON document.
#[derive(Debug, Clone, PartialEq)]
pub struct RegisteredFunction {
    pub catalog_id: String,
    pub name: String,
    pub schema: Value,
    pub return_type: String,
    pub allowed_callers: AllowedCallers,
    pub requires_user_activation: bool,
}

/// A validated, registered A2UI v1.0 catalog.
#[derive(Debug, Clone, PartialEq)]
pub struct RegisteredCatalog {
    pub catalog_id: String,
    pub protocol_version: String,
    pub definition: Value,
    pub components: BTreeMap<String, RegisteredComponent>,
    pub functions: BTreeMap<String, RegisteredFunction>,
}

/// Registry holding installed A2UI v1.0 catalogs keyed by `catalogId`.
#[derive(Debug, Clone, Default)]
pub struct CatalogRegistry {
    catalogs: BTreeMap<String, RegisteredCatalog>,
}

impl CatalogRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a raw catalog JSON object, validating it first.
    pub fn register_json(&mut self, raw: &Value) -> Result<&RegisteredCatalog, Vec<CoreError>> {
        let catalog = register_v1_catalog(raw)?;
        let id = catalog.catalog_id.clone();
        self.catalogs.insert(id.clone(), catalog);
        Ok(&self.catalogs[&id])
    }

    /// Inserts an already-registered catalog.
    pub fn insert(&mut self, catalog: RegisteredCatalog) {
        self.catalogs.insert(catalog.catalog_id.clone(), catalog);
    }

    #[must_use]
    pub fn get(&self, catalog_id: &str) -> Option<&RegisteredCatalog> {
        self.catalogs.get(catalog_id)
    }

    #[must_use]
    pub fn contains(&self, catalog_id: &str) -> bool {
        self.catalogs.contains_key(catalog_id)
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.catalogs.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.catalogs.is_empty()
    }
}

/// Validates and compiles an A2UI v1.0 `catalog.json` document into a [`RegisteredCatalog`].
pub fn register_v1_catalog(raw: &Value) -> Result<RegisteredCatalog, Vec<CoreError>> {
    let Some(map) = raw.as_object() else {
        return Err(vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            "",
            "Catalog definition must be an object",
        )]);
    };

    let mut errors = Vec::new();
    for key in map.keys() {
        if !ALLOWED_CATALOG_KEYS.contains(&key.as_str()) {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer("", key),
                format!("Unexpected catalog top-level key \"{key}\""),
            ));
        }
    }

    let catalog_id = match map.get("catalogId").and_then(Value::as_str) {
        Some(s) if !s.is_empty() => s.to_owned(),
        _ => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/catalogId",
                "Catalog must declare a non-empty string catalogId",
            ));
            String::new()
        }
    };

    let protocol_version = match map.get("protocolVersion") {
        None => PROTOCOL_VERSION.to_owned(),
        Some(Value::String(v)) if v == PROTOCOL_VERSION => v.clone(),
        Some(other) => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/protocolVersion",
                format!("Unsupported catalog protocolVersion {other} (expected \"1.0\")"),
            ));
            String::new()
        }
    };

    if let Some(meta) = map.get("metadata") {
        validate_envelope_metadata(meta, "/metadata", None, &mut errors);
    }

    if let Some(defs_val) = map.get("$defs") {
        if let Some(defs_map) = defs_val.as_object() {
            for (def_name, def_schema) in defs_map {
                validate_schema_refs(
                    def_schema,
                    raw,
                    Some(def_schema),
                    &join_pointer("/$defs", def_name),
                    &mut errors,
                    0,
                );
            }
        } else {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/$defs",
                "catalog.$defs must be an object",
            ));
        }
    }

    let mut components = BTreeMap::new();
    if let Some(comps_val) = map.get("components") {
        let Some(comps_map) = comps_val.as_object() else {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/components",
                "catalog.components must be an object",
            ));
            return Err(errors);
        };
        for (name, comp_schema) in comps_map {
            let comp_ptr = join_pointer("/components", name);
            if !is_valid_uax31_identifier(name) || name == "Surface" {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    &comp_ptr,
                    format!("Invalid component name \"{name}\""),
                ));
                continue;
            }
            if !comp_schema.is_object() {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    &comp_ptr,
                    format!("Component \"{name}\" schema must be an object"),
                ));
                continue;
            }
            validate_schema_refs(
                comp_schema,
                raw,
                Some(comp_schema),
                &comp_ptr,
                &mut errors,
                0,
            );
            let child_refs = extract_component_child_refs(comp_schema, Some(raw));
            let checkable = is_schema_checkable(comp_schema, Some(raw));
            let data_binding_props = extract_data_binding_props(comp_schema, Some(raw));
            let uri_props = extract_uri_props(comp_schema, Some(raw));
            let (markdown_props, host_bound_data_prop) = extract_genui_ext_metadata(comp_schema);
            let allowed_parents = extract_string_array(comp_schema.get("allowedParents"));
            let allowed_children = extract_string_array(comp_schema.get("allowedChildren"));

            components.insert(
                name.clone(),
                RegisteredComponent {
                    catalog_id: catalog_id.clone(),
                    name: name.clone(),
                    schema: comp_schema.clone(),
                    checkable,
                    child_refs,
                    data_binding_props,
                    uri_props,
                    markdown_props,
                    host_bound_data_prop,
                    allowed_parents,
                    allowed_children,
                },
            );
        }
    }

    let mut functions = BTreeMap::new();
    if let Some(fns_val) = map.get("functions") {
        let Some(fns_map) = fns_val.as_object() else {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/functions",
                "catalog.functions must be an object",
            ));
            return Err(errors);
        };
        for (name, fn_schema) in fns_map {
            let fn_ptr = join_pointer("/functions", name);
            if !is_valid_uax31_identifier(name) {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    &fn_ptr,
                    format!("Invalid function name \"{name}\""),
                ));
                continue;
            }
            let Some(fn_obj) = fn_schema.as_object() else {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    &fn_ptr,
                    format!("Function \"{name}\" schema must be an object"),
                ));
                continue;
            };
            validate_schema_refs(fn_schema, raw, Some(fn_schema), &fn_ptr, &mut errors, 0);
            let return_type = match fn_obj.get("returnType").and_then(Value::as_str) {
                Some(rt) if VALID_RETURN_TYPES.contains(&rt) => rt.to_owned(),
                _ => {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        join_pointer(&fn_ptr, "returnType"),
                        format!("Function \"{name}\" requires a valid returnType"),
                    ));
                    continue;
                }
            };
            let allowed_callers = match fn_obj.get("allowedCallers").and_then(Value::as_str) {
                None | Some("rendererOrAgent") => AllowedCallers::RendererOrAgent,
                Some("rendererOnly") => AllowedCallers::RendererOnly,
                Some("agentOnly") => AllowedCallers::AgentOnly,
                Some(other) => {
                    if !VALID_ALLOWED_CALLERS.contains(&other) {
                        errors.push(CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            join_pointer(&fn_ptr, "allowedCallers"),
                            format!("Invalid allowedCallers \"{other}\" on function \"{name}\""),
                        ));
                    }
                    AllowedCallers::RendererOrAgent
                }
            };
            let requires_user_activation = fn_obj
                .get("requiresUserActivation")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            functions.insert(
                name.clone(),
                RegisteredFunction {
                    catalog_id: catalog_id.clone(),
                    name: name.clone(),
                    schema: fn_schema.clone(),
                    return_type,
                    allowed_callers,
                    requires_user_activation,
                },
            );
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(RegisteredCatalog {
        catalog_id,
        protocol_version,
        definition: raw.clone(),
        components,
        functions,
    })
}

fn extract_string_array(val: Option<&Value>) -> Option<Vec<String>> {
    val.and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    })
}

fn is_single_child_ref(ref_str: &str) -> bool {
    ref_str == format!("{COMMON_TYPES_PREFIX}Child")
        || ref_str == format!("{COMMON_TYPES_PREFIX}ComponentId")
        || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}Child")
        || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}ComponentId")
}

fn is_list_child_ref(ref_str: &str) -> bool {
    ref_str == format!("{COMMON_TYPES_PREFIX}ChildList")
        || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}ChildList")
}

fn is_data_binding_ref(ref_str: &str) -> bool {
    ref_str == format!("{COMMON_TYPES_PREFIX}DataBinding")
        || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}DataBinding")
}

fn is_checkable_ref(ref_str: &str) -> bool {
    ref_str == format!("{COMMON_TYPES_PREFIX}Checkable")
        || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}Checkable")
}

fn is_schema_checkable(schema: &Value, catalog: Option<&Value>) -> bool {
    let mut visited = BTreeSet::new();
    is_schema_checkable_rec(schema, catalog, &mut visited, 0)
}

fn is_schema_checkable_rec(
    schema: &Value,
    catalog: Option<&Value>,
    visited: &mut BTreeSet<String>,
    depth: usize,
) -> bool {
    if depth > 30 {
        return false;
    }
    let Some(obj) = schema.as_object() else {
        return false;
    };
    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
        if is_checkable_ref(ref_str) {
            return true;
        }
        if visited.insert(ref_str.to_owned())
            && let Some(target) = resolve_schema_ref(ref_str, catalog, Some(schema))
            && is_schema_checkable_rec(target, catalog, visited, depth + 1)
        {
            return true;
        }
    }
    if obj
        .get("properties")
        .and_then(Value::as_object)
        .is_some_and(|p| p.contains_key("@checks"))
    {
        return true;
    }
    if let Some(all_of) = obj.get("allOf").and_then(Value::as_array) {
        return all_of
            .iter()
            .any(|b| is_schema_checkable_rec(b, catalog, visited, depth + 1));
    }
    false
}

#[derive(Debug, Clone)]
enum ChildPropShape {
    Single,
    List,
    Nested(BTreeSet<String>),
}

fn resolve_child_ref_kind(schema: &Value, catalog: Option<&Value>) -> Option<ChildPropShape> {
    let mut current = Some(schema);
    let mut seen = BTreeSet::new();
    while let Some(node) = current {
        let Some(ref_str) = node.get("$ref").and_then(Value::as_str) else {
            break;
        };
        if is_single_child_ref(ref_str) {
            return Some(ChildPropShape::Single);
        }
        if is_list_child_ref(ref_str) {
            return Some(ChildPropShape::List);
        }
        if !seen.insert(ref_str.to_owned()) {
            return None;
        }
        current = resolve_schema_ref(ref_str, catalog, None);
    }
    None
}

fn resolve_schema_chain<'a>(schema: &'a Value, catalog: Option<&'a Value>) -> Option<&'a Value> {
    let mut current = Some(schema);
    let mut seen = BTreeSet::new();
    while let Some(node) = current {
        let Some(ref_str) = node.get("$ref").and_then(Value::as_str) else {
            return Some(node);
        };
        if is_single_child_ref(ref_str) || is_list_child_ref(ref_str) {
            return Some(node);
        }
        if !seen.insert(ref_str.to_owned()) {
            return None;
        }
        current = resolve_schema_ref(ref_str, catalog, None);
    }
    None
}

fn is_component_id_array_schema(schema: &Value, catalog: Option<&Value>) -> bool {
    let Some(resolved) = resolve_schema_chain(schema, catalog) else {
        return false;
    };
    if resolved.get("type").and_then(Value::as_str) == Some("array")
        && let Some(items) = resolved.get("items")
    {
        return matches!(
            resolve_child_ref_kind(items, catalog),
            Some(ChildPropShape::Single)
        );
    }
    false
}

fn find_nested_child_ref_keys(schema: &Value, catalog: Option<&Value>) -> Option<BTreeSet<String>> {
    let resolved = resolve_schema_chain(schema, catalog)?;
    if resolved.get("type").and_then(Value::as_str) != Some("array") {
        return None;
    }
    let items = resolved.get("items")?;
    let item_schema = resolve_schema_chain(items, catalog)?;
    let props = collect_effective_properties(item_schema, catalog);
    let mut nested = BTreeSet::new();
    for (k, frags) in props {
        if child_prop_shape(&frags, catalog, false).is_some() {
            nested.insert(k);
        }
    }
    if nested.is_empty() {
        None
    } else {
        Some(nested)
    }
}

fn merge_shape(
    shape: Option<ChildPropShape>,
    next: Option<ChildPropShape>,
) -> Option<ChildPropShape> {
    match (shape, next) {
        (s, None) => s,
        (None, n) => n,
        (Some(ChildPropShape::Nested(mut a)), Some(ChildPropShape::Nested(b))) => {
            a.extend(b);
            Some(ChildPropShape::Nested(a))
        }
        (Some(s), Some(_)) => Some(s),
    }
}

fn fragment_shape(
    fragment: &Value,
    catalog: Option<&Value>,
    allow_nested: bool,
) -> Option<ChildPropShape> {
    let mut shape = match resolve_child_ref_kind(fragment, catalog) {
        Some(ChildPropShape::Single) => Some(ChildPropShape::Single),
        Some(ChildPropShape::List) => Some(ChildPropShape::List),
        _ if is_component_id_array_schema(fragment, catalog) => Some(ChildPropShape::List),
        _ if allow_nested => {
            find_nested_child_ref_keys(fragment, catalog).map(ChildPropShape::Nested)
        }
        _ => None,
    };
    if let Some(all_of) = fragment.get("allOf").and_then(Value::as_array) {
        for branch in all_of {
            shape = merge_shape(shape, fragment_shape(branch, catalog, allow_nested));
        }
    }
    shape
}

fn child_prop_shape(
    fragments: &[&Value],
    catalog: Option<&Value>,
    allow_nested: bool,
) -> Option<ChildPropShape> {
    let mut shape = None;
    for frag in fragments {
        shape = merge_shape(shape, fragment_shape(frag, catalog, allow_nested));
    }
    shape
}

/// Extracts schema-declared child reference properties from a component schema.
#[must_use]
pub fn extract_component_child_refs(schema: &Value, catalog: Option<&Value>) -> ComponentChildRefs {
    let mut refs = ComponentChildRefs::default();
    let props = collect_effective_properties(schema, catalog);
    for (prop_name, fragments) in props {
        if prop_name == "id" || prop_name == "component" {
            continue;
        }
        match child_prop_shape(&fragments, catalog, true) {
            Some(ChildPropShape::Single) => {
                refs.single_refs.insert(prop_name);
            }
            Some(ChildPropShape::List) => {
                refs.list_refs.insert(prop_name);
            }
            Some(ChildPropShape::Nested(keys)) => {
                refs.list_refs.insert(prop_name.clone());
                refs.nested_refs.insert(prop_name, keys);
            }
            None => {}
        }
    }
    refs
}

fn extract_data_binding_props(schema: &Value, catalog: Option<&Value>) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let props = collect_effective_properties(schema, catalog);
    for (prop_name, fragments) in props {
        for frag in fragments {
            if let Some(r) = frag.get("$ref").and_then(Value::as_str)
                && is_data_binding_ref(r)
            {
                out.insert(prop_name.clone());
            }
        }
    }
    out
}

fn extract_uri_props(schema: &Value, catalog: Option<&Value>) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let props = collect_effective_properties(schema, catalog);
    for (prop_name, fragments) in props {
        for frag in fragments {
            if frag.get("format").and_then(Value::as_str) == Some("uri") {
                out.insert(prop_name.clone());
            }
        }
    }
    out
}

fn extract_genui_ext_metadata(schema: &Value) -> (BTreeSet<String>, Option<String>) {
    let mut markdown_props = BTreeSet::new();
    let mut host_bound_data_prop = None;
    let Some(decl) = schema
        .get("metadata")
        .and_then(|m| m.get("extensions"))
        .and_then(|e| e.get("com_aimpact_genui"))
        .and_then(Value::as_object)
    else {
        return (markdown_props, host_bound_data_prop);
    };
    if decl.get("hostBound").and_then(Value::as_bool) == Some(true)
        && let Some(dp) = decl.get("dataProp").and_then(Value::as_str)
    {
        host_bound_data_prop = Some(dp.to_owned());
    }
    if let Some(tf) = decl.get("textFormat").and_then(Value::as_object) {
        for (prop, fmt) in tf {
            if fmt.as_str() == Some("markdown-subset") {
                markdown_props.insert(prop.clone());
            }
        }
    }
    (markdown_props, host_bound_data_prop)
}

const MAX_CATALOG_SCHEMA_DEPTH: usize = 64;

fn validate_schema_refs(
    schema: &Value,
    catalog: &Value,
    root_schema: Option<&Value>,
    pointer: &str,
    errors: &mut Vec<CoreError>,
    depth: usize,
) {
    if depth > MAX_CATALOG_SCHEMA_DEPTH {
        errors.push(CoreError::recursion(
            pointer,
            "Catalog schema nesting exceeds supported depth limit",
        ));
        return;
    }
    if schema.is_boolean() {
        return;
    }
    let Some(obj) = schema.as_object() else {
        return;
    };

    if let Some(ref_val) = obj.get("$ref") {
        let resolved = ref_val
            .as_str()
            .and_then(|s| resolve_schema_ref(s, Some(catalog), root_schema))
            .filter(|target| target.is_object() || target.is_boolean());
        if resolved.is_none() {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "$ref"),
                format!("Unsupported or unresolved $ref {ref_val}"),
            ));
        }
    }

    for map_key in ["properties", "patternProperties", "$defs"] {
        if let Some(Value::Object(entries)) = obj.get(map_key) {
            let base_ptr = join_pointer(pointer, map_key);
            for (k, child) in entries {
                validate_schema_refs(
                    child,
                    catalog,
                    root_schema,
                    &join_pointer(&base_ptr, k),
                    errors,
                    depth + 1,
                );
            }
        }
    }

    for opt_key in ["additionalProperties", "unevaluatedProperties"] {
        if let Some(child) = obj.get(opt_key)
            && !child.is_boolean()
        {
            validate_schema_refs(
                child,
                catalog,
                root_schema,
                &join_pointer(pointer, opt_key),
                errors,
                depth + 1,
            );
        }
    }

    for single_key in [
        "items",
        "contains",
        "not",
        "if",
        "then",
        "else",
        "propertyNames",
        "parameters",
    ] {
        if let Some(child) = obj.get(single_key) {
            validate_schema_refs(
                child,
                catalog,
                root_schema,
                &join_pointer(pointer, single_key),
                errors,
                depth + 1,
            );
        }
    }

    for list_key in ["allOf", "anyOf", "oneOf", "prefixItems"] {
        if let Some(Value::Array(branches)) = obj.get(list_key) {
            let list_ptr = join_pointer(pointer, list_key);
            for (i, branch) in branches.iter().enumerate() {
                validate_schema_refs(
                    branch,
                    catalog,
                    root_schema,
                    &join_index(&list_ptr, i),
                    errors,
                    depth + 1,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn register_v1_catalog_accepts_valid_local_common_and_recursive_refs() {
        let raw = json!({
            "catalogId": "example.org/valid-refs/v1",
            "protocolVersion": "1.0",
            "$defs": {
                "Label": { "type": "string" },
                "Node": {
                    "type": "object",
                    "properties": {
                        "next": { "$ref": "#/$defs/Node" }
                    }
                },
                "anyComponent": {
                    "oneOf": [{ "$ref": "#/components/Widget" }]
                }
            },
            "components": {
                "Widget": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "Widget" },
                        "label": { "$ref": "#/$defs/Label" },
                        "text": { "$ref": "common_types.json#/$defs/DynamicString" },
                        "node": { "$ref": "#/$defs/Node" }
                    },
                    "examples": [{ "$ref": "ignored-non-schema-example" }],
                    "required": ["component"]
                }
            }
        });

        let cat = register_v1_catalog(&raw).expect("valid refs must register");
        assert!(cat.components.contains_key("Widget"));
    }

    #[test]
    fn register_v1_catalog_eagerly_rejects_external_and_unresolved_refs() {
        let external = json!({
            "catalogId": "example.org/ext-ref/v1",
            "protocolVersion": "1.0",
            "components": {
                "Widget": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "Widget" },
                        "value": { "$ref": "other.json#/$defs/Secret" }
                    }
                }
            }
        });
        let errs = register_v1_catalog(&external).expect_err("external $ref must fail closed");
        assert_eq!(errs[0].code, ErrorCode::SchemaInvalid);
        assert_eq!(errs[0].pointer, "/components/Widget/properties/value/$ref");

        let unknown_common = json!({
            "catalogId": "example.org/unknown-common/v1",
            "protocolVersion": "1.0",
            "components": {
                "Widget": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "Widget" },
                        "value": { "$ref": "common_types.json#/$defs/Unknown" }
                    }
                }
            }
        });
        let errs =
            register_v1_catalog(&unknown_common).expect_err("unknown common_types $ref must fail");
        assert_eq!(errs[0].code, ErrorCode::SchemaInvalid);
        assert_eq!(errs[0].pointer, "/components/Widget/properties/value/$ref");

        let missing_def = json!({
            "catalogId": "example.org/missing-def/v1",
            "protocolVersion": "1.0",
            "$defs": {
                "Wrapper": { "$ref": "#/$defs/DoesNotExist" }
            },
            "components": {}
        });
        let errs =
            register_v1_catalog(&missing_def).expect_err("unresolved local $def must fail");
        assert_eq!(errs[0].code, ErrorCode::SchemaInvalid);
        assert_eq!(errs[0].pointer, "/$defs/Wrapper/$ref");

        let unescaped_slash = json!({
            "catalogId": "example.org/unescaped-slash/v1",
            "protocolVersion": "1.0",
            "$defs": {
                "opt/child": { "type": "string" }
            },
            "components": {
                "Widget": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "Widget" },
                        "value": { "$ref": "#/$defs/opt/child" }
                    }
                }
            }
        });
        let errs =
            register_v1_catalog(&unescaped_slash).expect_err("unescaped slash in $ref must fail");
        assert_eq!(errs[0].code, ErrorCode::SchemaInvalid);
        assert_eq!(errs[0].pointer, "/components/Widget/properties/value/$ref");
    }
}
