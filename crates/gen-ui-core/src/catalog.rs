//! A2UI v1.0 catalog registration, child-reference extraction, and component/function metadata.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{CoreError, ErrorCode};
use crate::identifier::is_valid_uax31_identifier;
use crate::pointer::{join_index, join_pointer, local_def_name};
use crate::protocol::{PROTOCOL_VERSION, validate_envelope_metadata};
use crate::schema::{
    COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX, builtin_common_defs,
    collect_effective_properties, collect_effective_properties_with_root, describe_untrusted_value,
    resolve_schema_ref, validate_supported_schema_subset,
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

const RESERVED_COMPONENT_DEF_NAMES: &[&str] = &["Child", "ChildList", "ComponentId", "CheckRule"];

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

    /// Removes and returns a registered catalog by `catalogId`, if present.
    pub fn remove(&mut self, catalog_id: &str) -> Option<RegisteredCatalog> {
        self.catalogs.remove(catalog_id)
    }

    #[must_use]
    pub fn get(&self, catalog_id: &str) -> Option<&RegisteredCatalog> {
        self.catalogs.get(catalog_id)
    }

    #[must_use]
    pub fn contains(&self, catalog_id: &str) -> bool {
        self.catalogs.contains_key(catalog_id)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &RegisteredCatalog)> {
        self.catalogs.iter()
    }

    /// Borrows the underlying `catalogId -> RegisteredCatalog` map.
    #[must_use]
    pub fn as_map(&self) -> &BTreeMap<String, RegisteredCatalog> {
        &self.catalogs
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

impl From<BTreeMap<String, RegisteredCatalog>> for CatalogRegistry {
    fn from(catalogs: BTreeMap<String, RegisteredCatalog>) -> Self {
        Self { catalogs }
    }
}

impl FromIterator<RegisteredCatalog> for CatalogRegistry {
    fn from_iter<T: IntoIterator<Item = RegisteredCatalog>>(iter: T) -> Self {
        let mut registry = Self::new();
        for catalog in iter {
            registry.insert(catalog);
        }
        registry
    }
}

fn is_builtin_def_ptr(v: &Value) -> bool {
    builtin_common_defs().values().any(|b| std::ptr::eq(b, v))
}

fn is_structural_child_def_ptr(v: &Value) -> bool {
    let defs = builtin_common_defs();
    ["Child", "ChildList", "ComponentId"]
        .iter()
        .any(|k| defs.get(*k).is_some_and(|b| std::ptr::eq(b, v)))
}

fn is_check_rule_def_ptr(v: &Value) -> bool {
    builtin_common_defs()
        .get("CheckRule")
        .is_some_and(|b| std::ptr::eq(b, v))
}

fn authored_local_target<'a>(ref_str: &str, target: Option<&'a Value>) -> Option<&'a Value> {
    let t = target?;
    if local_def_name(ref_str).is_some() && !is_builtin_def_ptr(t) {
        Some(t)
    } else {
        None
    }
}

#[allow(clippy::too_many_arguments)]
fn reject_child_refs_under_combiners(
    schema: &Value,
    catalog: &Value,
    root: &Value,
    pointer: &str,
    under_combiner: Option<&str>,
    is_component_root: bool,
    errors: &mut Vec<CoreError>,
    seen: &mut BTreeSet<String>,
) {
    let Some(obj) = schema.as_object() else {
        return;
    };

    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
        let resolved = resolve_schema_ref(ref_str, Some(catalog), Some(root));
        if let Some(res) = resolved
            && is_structural_child_def_ptr(res)
        {
            if let Some(comb) = under_combiner {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "$ref"),
                    format!(
                        "Component schema cannot reference Child/ChildList/ComponentId under \"{comb}\""
                    ),
                ));
            }
            return;
        }
        if let Some(target) = authored_local_target(ref_str, resolved) {
            let visit_key = format!("{}:{ref_str}", under_combiner.unwrap_or(""));
            if seen.insert(visit_key) {
                reject_child_refs_under_combiners(
                    target,
                    catalog,
                    root,
                    pointer,
                    under_combiner,
                    false,
                    errors,
                    seen,
                );
            }
        }
    }

    for map_key in ["properties", "patternProperties"] {
        if let Some(map_val) = obj.get(map_key).and_then(Value::as_object) {
            let map_ptr = join_pointer(pointer, map_key);
            for (k, child) in map_val {
                reject_child_refs_under_combiners(
                    child,
                    catalog,
                    root,
                    &join_pointer(&map_ptr, k),
                    under_combiner,
                    false,
                    errors,
                    seen,
                );
            }
        }
    }

    for single_key in [
        "items",
        "contains",
        "additionalProperties",
        "unevaluatedProperties",
    ] {
        if let Some(child) = obj.get(single_key).filter(|v| v.is_object()) {
            reject_child_refs_under_combiners(
                child,
                catalog,
                root,
                &join_pointer(pointer, single_key),
                under_combiner,
                false,
                errors,
                seen,
            );
        }
    }

    if let Some(prefix_items) = obj.get("prefixItems").and_then(Value::as_array) {
        let list_ptr = join_pointer(pointer, "prefixItems");
        for (i, item_schema) in prefix_items.iter().enumerate() {
            reject_child_refs_under_combiners(
                item_schema,
                catalog,
                root,
                &join_index(&list_ptr, i),
                under_combiner,
                false,
                errors,
                seen,
            );
        }
    }

    for combiner_key in ["not", "if", "then", "else"] {
        if let Some(child) = obj.get(combiner_key).filter(|v| v.is_object()) {
            reject_child_refs_under_combiners(
                child,
                catalog,
                root,
                &join_pointer(pointer, combiner_key),
                under_combiner.or(Some(combiner_key)),
                false,
                errors,
                seen,
            );
        }
    }

    for list_combiner in ["anyOf", "oneOf", "allOf"] {
        if let Some(branches) = obj.get(list_combiner).and_then(Value::as_array) {
            let list_ptr = join_pointer(pointer, list_combiner);
            for (i, branch) in branches.iter().enumerate() {
                let branch_ptr = join_index(&list_ptr, i);
                let is_top_mixin = is_component_root
                    && list_combiner == "allOf"
                    && branch
                        .as_object()
                        .is_some_and(|b| !b.get("$ref").is_some_and(Value::is_string));
                let next_comb = if is_top_mixin {
                    under_combiner
                } else {
                    under_combiner.or(Some(list_combiner))
                };
                reject_child_refs_under_combiners(
                    branch,
                    catalog,
                    root,
                    &branch_ptr,
                    next_comb,
                    false,
                    errors,
                    seen,
                );
            }
        }
    }
}

fn reject_check_rule_refs_in_component_schema(
    schema: &Value,
    catalog: &Value,
    root: &Value,
    pointer: &str,
    errors: &mut Vec<CoreError>,
    seen: &mut BTreeSet<usize>,
) {
    let Some(obj) = schema.as_object() else {
        return;
    };
    let ptr_id = std::ptr::from_ref(schema) as usize;
    if !seen.insert(ptr_id) {
        return;
    }

    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
        let resolved = resolve_schema_ref(ref_str, Some(catalog), Some(root));
        if resolved.is_some_and(is_check_rule_def_ptr) {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "$ref"),
                "Component property schema must not reference common_types CheckRule",
            ));
            return;
        }
        if let Some(target) = authored_local_target(ref_str, resolved) {
            reject_check_rule_refs_in_component_schema(target, catalog, root, pointer, errors, seen);
        }
    }

    for map_key in ["properties", "patternProperties"] {
        if let Some(map_val) = obj.get(map_key).and_then(Value::as_object) {
            let map_ptr = join_pointer(pointer, map_key);
            for (k, child) in map_val {
                reject_check_rule_refs_in_component_schema(
                    child,
                    catalog,
                    root,
                    &join_pointer(&map_ptr, k),
                    errors,
                    seen,
                );
            }
        }
    }

    for single_key in [
        "items",
        "contains",
        "additionalProperties",
        "unevaluatedProperties",
        "not",
        "if",
        "then",
        "else",
    ] {
        if let Some(child) = obj.get(single_key).filter(|v| v.is_object()) {
            reject_check_rule_refs_in_component_schema(
                child,
                catalog,
                root,
                &join_pointer(pointer, single_key),
                errors,
                seen,
            );
        }
    }

    for list_key in ["allOf", "anyOf", "oneOf", "prefixItems"] {
        if let Some(branches) = obj.get(list_key).and_then(Value::as_array) {
            let list_ptr = join_pointer(pointer, list_key);
            for (i, branch) in branches.iter().enumerate() {
                reject_check_rule_refs_in_component_schema(
                    branch,
                    catalog,
                    root,
                    &join_index(&list_ptr, i),
                    errors,
                    seen,
                );
            }
        }
    }
}

/// Strictly validates and compiles an A2UI v1.0 `catalog.json` document into a [`RegisteredCatalog`].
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

    // Per A2UI v1.0 catalog_definition.json, omitted protocolVersion defaults to "0.9" and MUST
    // be rejected by strict v1.0 registration.
    let protocol_version = match map.get("protocolVersion") {
        None => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/protocolVersion",
                "Expected A2UI protocolVersion \"1.0\", got \"0.9\"",
            ));
            "0.9".to_owned()
        }
        Some(Value::String(v)) if v == PROTOCOL_VERSION => v.clone(),
        Some(other) => {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/protocolVersion",
                format!(
                    "Expected A2UI protocolVersion \"1.0\", got {}",
                    describe_untrusted_value(other)
                ),
            ));
            other.as_str().unwrap_or("").to_owned()
        }
    };

    if let Some(meta) = map.get("metadata") {
        validate_envelope_metadata(meta, "/metadata", None, &mut errors);
    }

    if let Some(defs_val) = map.get("$defs") {
        if let Some(defs_map) = defs_val.as_object() {
            for (def_name, def_schema) in defs_map {
                validate_supported_schema_subset(
                    def_schema,
                    raw,
                    &join_pointer("/$defs", def_name),
                    &mut errors,
                    0,
                    None,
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

    let mut functions = BTreeMap::new();
    if let Some(fns_val) = map.get("functions") {
        if let Some(fns_map) = fns_val.as_object() {
            for (name, fn_schema) in fns_map {
                let fn_ptr = join_pointer("/functions", name);
                if !is_valid_uax31_identifier(name) {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        &fn_ptr,
                        format!("Function name \"{name}\" must be a valid UAX #31 identifier"),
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
                validate_supported_schema_subset(fn_schema, raw, &fn_ptr, &mut errors, 0, None);

                let return_type = match fn_obj.get("returnType").and_then(Value::as_str) {
                    Some(rt) if VALID_RETURN_TYPES.contains(&rt) => rt.to_owned(),
                    _ => {
                        errors.push(CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            join_pointer(&fn_ptr, "returnType"),
                            format!("Function \"{name}\" requires a valid returnType"),
                        ));
                        "any".to_owned()
                    }
                };

                // Per A2UI v1.0 catalog_definition.json, omitted allowedCallers defaults to
                // "rendererOnly"; explicit null / non-string / unknown values fail closed.
                let allowed_callers_opt = match fn_obj.get("allowedCallers") {
                    None => Some(AllowedCallers::RendererOnly),
                    Some(Value::String(s)) if s == "rendererOnly" => {
                        Some(AllowedCallers::RendererOnly)
                    }
                    Some(Value::String(s)) if s == "agentOnly" => Some(AllowedCallers::AgentOnly),
                    Some(Value::String(s)) if s == "rendererOrAgent" => {
                        Some(AllowedCallers::RendererOrAgent)
                    }
                    Some(_) => {
                        errors.push(CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            join_pointer(&fn_ptr, "allowedCallers"),
                            "Invalid allowedCallers (expected rendererOnly, agentOnly, or rendererOrAgent)",
                        ));
                        None
                    }
                };

                let req_act_opt = match fn_obj.get("requiresUserActivation") {
                    None => Some(false),
                    Some(Value::Bool(b)) => Some(*b),
                    Some(_) => {
                        errors.push(CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            join_pointer(&fn_ptr, "requiresUserActivation"),
                            "requiresUserActivation must be a boolean",
                        ));
                        None
                    }
                };

                if req_act_opt == Some(true)
                    && allowed_callers_opt != Some(AllowedCallers::RendererOnly)
                {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        join_pointer(&fn_ptr, "allowedCallers"),
                        "Functions with requiresUserActivation=true must have allowedCallers=\"rendererOnly\"",
                    ));
                }

                if let (Some(allowed_callers), Some(requires_user_activation)) =
                    (allowed_callers_opt, req_act_opt)
                {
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
        } else {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/functions",
                "catalog.functions must be an object",
            ));
        }
    }

    let mut components = BTreeMap::new();
    if let Some(comps_val) = map.get("components") {
        if let Some(comps_map) = comps_val.as_object() {
            for (name, comp_schema) in comps_map {
                let comp_ptr = join_pointer("/components", name);
                if name == "Surface" {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        &comp_ptr,
                        "Component name \"Surface\" is reserved",
                    ));
                    continue;
                }
                if !is_valid_uax31_identifier(name) {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        &comp_ptr,
                        format!("Component name \"{name}\" must be a valid UAX #31 identifier"),
                    ));
                    continue;
                }
                let Some(comp_obj) = comp_schema.as_object() else {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        &comp_ptr,
                        format!("Component \"{name}\" schema must be an object"),
                    ));
                    continue;
                };

                let pre_errors = errors.len();
                if comp_obj.contains_key("anyOf") || comp_obj.contains_key("oneOf") {
                    errors.push(CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        &comp_ptr,
                        format!(
                            "ComponentDefinition \"{name}\" cannot have top-level anyOf or oneOf"
                        ),
                    ));
                }

                if let Some(meta) = comp_obj.get("metadata") {
                    validate_envelope_metadata(
                        meta,
                        &join_pointer(&comp_ptr, "metadata"),
                        None,
                        &mut errors,
                    );
                }

                let mut allowed_parents = None;
                if let Some(ap) = comp_obj.get("allowedParents") {
                    if let Some(arr) = ap.as_array()
                        && arr.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty()))
                    {
                        allowed_parents = Some(
                            arr.iter()
                                .filter_map(|x| x.as_str().map(str::to_owned))
                                .collect(),
                        );
                    } else {
                        errors.push(CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            join_pointer(&comp_ptr, "allowedParents"),
                            "allowedParents must be an array of non-empty strings",
                        ));
                    }
                }

                let mut allowed_children = None;
                if let Some(ac) = comp_obj.get("allowedChildren") {
                    if let Some(arr) = ac.as_array()
                        && arr.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty()))
                    {
                        allowed_children = Some(
                            arr.iter()
                                .filter_map(|x| x.as_str().map(str::to_owned))
                                .collect(),
                        );
                    } else {
                        errors.push(CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            join_pointer(&comp_ptr, "allowedChildren"),
                            "allowedChildren must be an array of non-empty strings",
                        ));
                    }
                }

                if let Some(local_defs) = comp_obj.get("$defs").and_then(Value::as_object) {
                    let defs_ptr = join_pointer(&comp_ptr, "$defs");
                    for def_name in local_defs.keys() {
                        if RESERVED_COMPONENT_DEF_NAMES.contains(&def_name.as_str()) {
                            errors.push(CoreError::validation(
                                ErrorCode::SchemaInvalid,
                                join_pointer(&defs_ptr, def_name),
                                format!(
                                    "Component-local $defs must not redefine the common type \"{def_name}\""
                                ),
                            ));
                        }
                    }
                }

                validate_supported_schema_subset(comp_schema, raw, &comp_ptr, &mut errors, 0, None);
                reject_check_rule_refs_in_component_schema(
                    comp_schema,
                    raw,
                    comp_schema,
                    &comp_ptr,
                    &mut errors,
                    &mut BTreeSet::new(),
                );
                reject_child_refs_under_combiners(
                    comp_schema,
                    raw,
                    comp_schema,
                    &comp_ptr,
                    None,
                    true,
                    &mut errors,
                    &mut BTreeSet::new(),
                );

                if errors.len() > pre_errors {
                    continue;
                }

                let child_refs = extract_component_child_refs(comp_schema, Some(raw));
                let checkable = is_schema_checkable(comp_schema, Some(raw));
                let data_binding_props = extract_data_binding_props(comp_schema, Some(raw));
                let uri_props = extract_uri_props(comp_schema, Some(raw));
                let (markdown_props, host_bound_data_prop) = extract_genui_ext_metadata(comp_schema);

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
        } else {
            errors.push(CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/components",
                "catalog.components must be an object",
            ));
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

/// Returns `true` when `schema` mixes in `Checkable` or declares `@checks`, following `$ref` chains
/// across catalog and component-local `$defs`.
#[must_use]
pub fn is_schema_checkable(schema: &Value, catalog: Option<&Value>) -> bool {
    let mut visited = BTreeSet::new();
    is_schema_checkable_rec(schema, catalog, schema, &mut visited, 0)
}

fn is_schema_checkable_rec(
    schema: &Value,
    catalog: Option<&Value>,
    root: &Value,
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
            && let Some(target) = resolve_schema_ref(ref_str, catalog, Some(root))
            && is_schema_checkable_rec(target, catalog, root, visited, depth + 1)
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
            .any(|b| is_schema_checkable_rec(b, catalog, root, visited, depth + 1));
    }
    false
}

#[derive(Debug, Clone)]
enum ChildPropShape {
    Single,
    List,
    Nested(BTreeSet<String>),
}

fn resolve_child_ref_kind(
    schema: &Value,
    catalog: Option<&Value>,
    root: &Value,
) -> Option<ChildPropShape> {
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
        current = resolve_schema_ref(ref_str, catalog, Some(root));
    }
    None
}

fn resolve_schema_chain<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    root: &'a Value,
) -> Option<&'a Value> {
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
        current = resolve_schema_ref(ref_str, catalog, Some(root));
    }
    None
}

fn is_component_id_array_schema(schema: &Value, catalog: Option<&Value>, root: &Value) -> bool {
    let Some(resolved) = resolve_schema_chain(schema, catalog, root) else {
        return false;
    };
    if resolved.get("type").and_then(Value::as_str) == Some("array")
        && let Some(items) = resolved.get("items")
    {
        return matches!(
            resolve_child_ref_kind(items, catalog, root),
            Some(ChildPropShape::Single)
        );
    }
    false
}

fn find_nested_child_ref_keys(
    schema: &Value,
    catalog: Option<&Value>,
    root: &Value,
) -> Option<BTreeSet<String>> {
    let resolved = resolve_schema_chain(schema, catalog, root)?;
    if resolved.get("type").and_then(Value::as_str) != Some("array") {
        return None;
    }
    let items = resolved.get("items")?;
    let item_schema = resolve_schema_chain(items, catalog, root)?;
    let eff = collect_effective_properties_with_root(item_schema, catalog, root);
    let mut nested = BTreeSet::new();
    for (k, frags) in eff.properties {
        if child_prop_shape(&frags, catalog, root, false).is_some() {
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
    root: &Value,
    allow_nested: bool,
) -> Option<ChildPropShape> {
    let mut shape = match resolve_child_ref_kind(fragment, catalog, root) {
        Some(ChildPropShape::Single) => Some(ChildPropShape::Single),
        Some(ChildPropShape::List) => Some(ChildPropShape::List),
        _ if is_component_id_array_schema(fragment, catalog, root) => Some(ChildPropShape::List),
        _ if allow_nested => {
            find_nested_child_ref_keys(fragment, catalog, root).map(ChildPropShape::Nested)
        }
        _ => None,
    };
    if let Some(all_of) = fragment.get("allOf").and_then(Value::as_array) {
        for branch in all_of {
            shape = merge_shape(shape, fragment_shape(branch, catalog, root, allow_nested));
        }
    }
    shape
}

fn child_prop_shape(
    fragments: &[&Value],
    catalog: Option<&Value>,
    root: &Value,
    allow_nested: bool,
) -> Option<ChildPropShape> {
    let mut shape = None;
    for frag in fragments {
        shape = merge_shape(shape, fragment_shape(frag, catalog, root, allow_nested));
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
        match child_prop_shape(&fragments, catalog, schema, true) {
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

fn fragment_references_data_binding(
    frag: &Value,
    catalog: Option<&Value>,
    root: &Value,
    seen: &mut BTreeSet<usize>,
    depth: usize,
) -> bool {
    if depth > 30 {
        return false;
    }
    let Some(obj) = frag.as_object() else {
        return false;
    };
    if !seen.insert(std::ptr::from_ref(frag) as usize) {
        return false;
    }
    if let Some(r) = obj.get("$ref").and_then(Value::as_str) {
        if is_data_binding_ref(r) {
            return true;
        }
        if let Some(target) = resolve_schema_ref(r, catalog, Some(root))
            && fragment_references_data_binding(target, catalog, root, seen, depth + 1)
        {
            return true;
        }
    }
    if let Some(all_of) = obj.get("allOf").and_then(Value::as_array) {
        return all_of
            .iter()
            .any(|b| fragment_references_data_binding(b, catalog, root, seen, depth + 1));
    }
    false
}

fn extract_data_binding_props(schema: &Value, catalog: Option<&Value>) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let props = collect_effective_properties(schema, catalog);
    for (prop_name, fragments) in props {
        for frag in fragments {
            if fragment_references_data_binding(
                frag,
                catalog,
                schema,
                &mut BTreeSet::new(),
                0,
            ) {
                out.insert(prop_name.clone());
                break;
            }
        }
    }
    out
}

fn fragment_has_uri_format(
    frag: &Value,
    catalog: Option<&Value>,
    root: &Value,
    seen: &mut BTreeSet<usize>,
    depth: usize,
) -> bool {
    if depth > 30 {
        return false;
    }
    let Some(obj) = frag.as_object() else {
        return false;
    };
    if !seen.insert(std::ptr::from_ref(frag) as usize) {
        return false;
    }
    if obj.get("format").and_then(Value::as_str) == Some("uri") {
        return true;
    }
    if let Some(r) = obj.get("$ref").and_then(Value::as_str)
        && let Some(target) = resolve_schema_ref(r, catalog, Some(root))
        && fragment_has_uri_format(target, catalog, root, seen, depth + 1)
    {
        return true;
    }
    if let Some(all_of) = obj.get("allOf").and_then(Value::as_array) {
        return all_of
            .iter()
            .any(|b| fragment_has_uri_format(b, catalog, root, seen, depth + 1));
    }
    false
}

fn extract_uri_props(schema: &Value, catalog: Option<&Value>) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let props = collect_effective_properties(schema, catalog);
    for (prop_name, fragments) in props {
        for frag in fragments {
            if fragment_has_uri_format(frag, catalog, schema, &mut BTreeSet::new(), 0) {
                out.insert(prop_name.clone());
                break;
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

    #[test]
    fn register_v1_catalog_enforces_all_strict_v1_guards() {
        // (a) Missing protocolVersion rejected (defaults to "0.9" in upstream spec)
        let missing_pv = json!({ "catalogId": "test/missing-pv/v1", "components": {} });
        let errs = register_v1_catalog(&missing_pv).unwrap_err();
        assert_eq!(errs[0].pointer, "/protocolVersion");
        assert!(
            errs[0]
                .message
                .contains("Expected A2UI protocolVersion \"1.0\", got \"0.9\"")
        );

        // (b) Omitted allowedCallers defaults to RendererOnly; null/invalid rejected;
        // requiresUserActivation=true requires RendererOnly
        let fn_defaults = json!({
            "catalogId": "test/fn-defaults/v1",
            "protocolVersion": "1.0",
            "functions": {
                "fmt": {
                    "type": "object",
                    "returnType": "string",
                    "properties": { "@call": { "const": "fmt" } },
                    "required": ["@call"]
                }
            }
        });
        let reg = register_v1_catalog(&fn_defaults).expect("default rendererOnly registers");
        assert_eq!(reg.functions["fmt"].allowed_callers, AllowedCallers::RendererOnly);
        assert!(!reg.functions["fmt"].requires_user_activation);

        let bad_fn = json!({
            "catalogId": "test/bad-fn/v1",
            "protocolVersion": "1.0",
            "functions": {
                "badNulls": {
                    "type": "object",
                    "returnType": "void",
                    "allowedCallers": null,
                    "requiresUserActivation": null
                },
                "badActivation": {
                    "type": "object",
                    "returnType": "void",
                    "allowedCallers": "rendererOrAgent",
                    "requiresUserActivation": true
                }
            }
        });
        let errs = register_v1_catalog(&bad_fn).unwrap_err();
        assert!(errs.iter().any(|e| e.pointer == "/functions/badNulls/allowedCallers"));
        assert!(errs.iter().any(|e| e.pointer == "/functions/badNulls/requiresUserActivation"));
        assert!(errs.iter().any(|e| e.pointer == "/functions/badActivation/allowedCallers"));

        // (c) Top-level anyOf/oneOf on ComponentDefinition rejected
        let top_oneof = json!({
            "catalogId": "test/top-oneof/v1",
            "protocolVersion": "1.0",
            "components": {
                "Bad": {
                    "type": "object",
                    "oneOf": [{ "required": ["a"] }]
                }
            }
        });
        assert!(register_v1_catalog(&top_oneof).is_err());

        // (d) Component-level metadata UAX#31 validation
        let bad_meta = json!({
            "catalogId": "test/bad-meta/v1",
            "protocolVersion": "1.0",
            "components": {
                "Bad": {
                    "type": "object",
                    "metadata": { "extensions": { "123-bad": {} } }
                }
            }
        });
        let errs = register_v1_catalog(&bad_meta).unwrap_err();
        assert_eq!(errs[0].pointer, "/components/Bad/metadata/extensions/123-bad");

        // (e) allowedParents / allowedChildren reject non-array, null, and empty string items; accept []
        let bad_ap = json!({
            "catalogId": "test/bad-ap/v1",
            "protocolVersion": "1.0",
            "components": {
                "A": { "type": "object", "allowedParents": null },
                "B": { "type": "object", "allowedChildren": [""] }
            }
        });
        let errs = register_v1_catalog(&bad_ap).unwrap_err();
        assert!(errs.iter().any(|e| e.pointer == "/components/A/allowedParents"));
        assert!(errs.iter().any(|e| e.pointer == "/components/B/allowedChildren"));

        let empty_ap = json!({
            "catalogId": "test/empty-ap/v1",
            "protocolVersion": "1.0",
            "components": {
                "Leaf": { "type": "object", "allowedChildren": [] }
            }
        });
        assert!(register_v1_catalog(&empty_ap).is_ok());

        // (f) Reserved component-local $defs + Narrowing Cut 1 (incl. prefixItems) + Narrowing Cut 2 (incl. prefixItems)
        let reserved_def = json!({
            "catalogId": "test/reserved-def/v1",
            "protocolVersion": "1.0",
            "components": {
                "Bad": {
                    "$defs": { "Child": { "type": "string" } },
                    "type": "object"
                }
            }
        });
        assert!(register_v1_catalog(&reserved_def).is_err());

        let cut1_prefix = json!({
            "catalogId": "test/cut1/v1",
            "protocolVersion": "1.0",
            "components": {
                "Bad": {
                    "type": "object",
                    "properties": {
                        "rules": {
                            "type": "array",
                            "prefixItems": [{ "$ref": "common_types.json#/$defs/CheckRule" }]
                        }
                    }
                }
            }
        });
        let errs = register_v1_catalog(&cut1_prefix).unwrap_err();
        assert!(errs[0].message.contains("CheckRule"));

        let cut2_prefix = json!({
            "catalogId": "test/cut2/v1",
            "protocolVersion": "1.0",
            "components": {
                "Bad": {
                    "type": "object",
                    "properties": {
                        "slot": {
                            "anyOf": [{
                                "type": "array",
                                "prefixItems": [{ "$ref": "common_types.json#/$defs/Child" }]
                            }]
                        }
                    }
                }
            }
        });
        let errs = register_v1_catalog(&cut2_prefix).unwrap_err();
        assert!(errs[0].message.contains("Child/ChildList/ComponentId"));

        // (g) Unsupported keywords & formats fail closed at registration
        let bad_subset = json!({
            "catalogId": "test/bad-subset/v1",
            "protocolVersion": "1.0",
            "components": {
                "Bad": {
                    "type": "object",
                    "properties": {
                        "x": { "$dynamicRef": "#meta" },
                        "y": { "type": "string", "format": "uuid" },
                        "z": { "type": "number", "multipleOf": 0.5 }
                    }
                }
            }
        });
        let errs = register_v1_catalog(&bad_subset).unwrap_err();
        assert!(errs.iter().any(|e| e.pointer == "/components/Bad/properties/x/$dynamicRef"));
        assert!(errs.iter().any(|e| e.pointer == "/components/Bad/properties/y/format"));
        assert!(errs.iter().any(|e| e.pointer == "/components/Bad/properties/z/multipleOf"));
    }

    #[test]
    fn component_local_defs_extract_child_checkable_binding_and_uri() {
        let raw = json!({
            "catalogId": "test/local-defs-extract/v1",
            "protocolVersion": "1.0",
            "components": {
                "Custom": {
                    "$defs": {
                        "MyCheck": { "$ref": "common_types.json#/$defs/Checkable" },
                        "MySlot": { "$ref": "common_types.json#/$defs/Child" },
                        "MyBind": { "$ref": "common_types.json#/$defs/DataBinding" },
                        "MyUri": { "type": "string", "format": "uri" }
                    },
                    "allOf": [
                        { "$ref": "#/$defs/MyCheck" },
                        {
                            "type": "object",
                            "properties": {
                                "component": { "const": "Custom" },
                                "body": { "$ref": "#/$defs/MySlot" },
                                "val": { "$ref": "#/$defs/MyBind" },
                                "href": { "$ref": "#/$defs/MyUri" }
                            }
                        }
                    ]
                }
            }
        });
        let reg = register_v1_catalog(&raw).expect("local def aliases register");
        let comp = &reg.components["Custom"];
        assert!(comp.checkable);
        assert!(comp.child_refs.single_refs.contains("body"));
        assert!(comp.data_binding_props.contains("val"));
        assert!(comp.uri_props.contains("href"));
    }
}
