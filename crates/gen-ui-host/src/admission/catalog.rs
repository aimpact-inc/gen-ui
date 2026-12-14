//! Strict A2UI v1.0 catalog registration (ADR-068 O2 (c), zero codegen).

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::catalog::AllowedCallers;
use gen_ui_core::identifier::is_valid_uax31_identifier;
use gen_ui_core::pointer::{join_index, join_pointer, local_def_name};
use gen_ui_core::schema::{COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX, builtin_common_defs};
use serde_json::Value;

use crate::admission::schema::{
    collect_effective_properties, resolve_schema_ref, validate_supported_schema_subset,
};
use crate::admission::topology::extract_component_child_refs;
use crate::admission::{
    RegisteredCatalog, RegisteredComponent, RegisteredFunction, describe_untrusted_value,
};
use crate::error::{AdmissionError, AdmissionErrorCode};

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
    errors: &mut Vec<AdmissionError>,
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
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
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
    errors: &mut Vec<AdmissionError>,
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
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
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

    for list_key in ["allOf", "anyOf", "oneOf"] {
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

fn schema_references_checkable(schema: &Value, seen: &mut BTreeSet<usize>) -> bool {
    let Some(obj) = schema.as_object() else {
        return false;
    };
    let ptr_id = std::ptr::from_ref(schema) as usize;
    if !seen.insert(ptr_id) {
        return false;
    }
    if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str)
        && (ref_str == format!("{COMMON_TYPES_PREFIX}Checkable")
            || ref_str == format!("{COMMON_TYPES_ABS_PREFIX}Checkable"))
    {
        return true;
    }
    if obj
        .get("properties")
        .and_then(Value::as_object)
        .is_some_and(|p| p.contains_key("@checks"))
    {
        return true;
    }
    if let Some(branches) = obj.get("allOf").and_then(Value::as_array) {
        return branches
            .iter()
            .any(|b| b.is_object() && schema_references_checkable(b, seen));
    }
    false
}

fn validate_metadata_extensions(
    metadata: &Value,
    pointer: &str,
    errors: &mut Vec<AdmissionError>,
) {
    let Some(obj) = metadata.as_object() else {
        errors.push(AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            pointer,
            "metadata must be an object",
        ));
        return;
    };
    for key in obj.keys() {
        if key != "extensions" {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, key),
                format!("Unexpected metadata key \"{key}\" (only \"extensions\" is allowed)"),
            ));
        }
    }
    if let Some(ext_val) = obj.get("extensions") {
        let ext_ptr = join_pointer(pointer, "extensions");
        let Some(ext_map) = ext_val.as_object() else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                ext_ptr,
                "extensions must be an object",
            ));
            return;
        };
        for key in ext_map.keys() {
            if !is_valid_uax31_identifier(key) {
                errors.push(AdmissionError::new(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(&ext_ptr, key),
                    format!(
                        "Invalid extension key \"{key}\": must be a valid UAX #31 identifier"
                    ),
                ));
            }
        }
    }
}

/// Result of registering a catalog.
pub type RegisterCatalogResult = Result<RegisteredCatalog, Vec<AdmissionError>>;

/// Registers and strictly validates an A2UI v1.0 catalog definition against `catalog_definition.json`
/// and the gen-ui supported JSON Schema subset.
pub fn register_v1_catalog(raw_catalog: &Value) -> RegisterCatalogResult {
    let Some(cat_obj) = raw_catalog.as_object() else {
        return Err(vec![AdmissionError::new(
            AdmissionErrorCode::SchemaInvalid,
            "",
            "Catalog must be an object",
        )]);
    };

    let mut errors = Vec::new();
    for key in cat_obj.keys() {
        if !ALLOWED_CATALOG_KEYS.contains(&key.as_str()) {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer("", key),
                format!("Unexpected top-level catalog key \"{key}\""),
            ));
        }
    }

    let catalog_id = match cat_obj.get("catalogId").and_then(Value::as_str) {
        Some(s) if !s.is_empty() => s.to_owned(),
        _ => {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                "/catalogId",
                "catalogId must be a non-empty string",
            ));
            String::new()
        }
    };

    let pv_val = cat_obj.get("protocolVersion");
    let protocol_version = match pv_val {
        None => {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                "/protocolVersion",
                "Expected A2UI protocolVersion \"1.0\", got \"0.9\"",
            ));
            "0.9".to_owned()
        }
        Some(Value::String(s)) if s == "1.0" => s.clone(),
        Some(other) => {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                "/protocolVersion",
                format!(
                    "Expected A2UI protocolVersion \"1.0\", got {}",
                    describe_untrusted_value(other)
                ),
            ));
            other.as_str().unwrap_or("").to_owned()
        }
    };

    if let Some(meta) = cat_obj.get("metadata") {
        validate_metadata_extensions(meta, "/metadata", &mut errors);
    }

    if let Some(defs_val) = cat_obj.get("$defs") {
        if let Some(defs_map) = defs_val.as_object() {
            for (def_name, def_schema) in defs_map {
                validate_supported_schema_subset(
                    def_schema,
                    raw_catalog,
                    &join_pointer("/$defs", def_name),
                    &mut errors,
                    0,
                    None,
                );
            }
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                "/$defs",
                "$defs must be an object",
            ));
        }
    }

    let mut functions = BTreeMap::new();
    if let Some(fns_val) = cat_obj.get("functions") {
        if let Some(fns_map) = fns_val.as_object() {
            for (fn_name, raw_fn_def) in fns_map {
                let fn_ptr = join_pointer("/functions", fn_name);
                if !is_valid_uax31_identifier(fn_name) {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        fn_ptr,
                        format!("Function name \"{fn_name}\" must be a valid UAX #31 identifier"),
                    ));
                    continue;
                }
                let Some(fn_obj) = raw_fn_def.as_object() else {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        fn_ptr,
                        "Function definition must be an object",
                    ));
                    continue;
                };
                validate_supported_schema_subset(raw_fn_def, raw_catalog, &fn_ptr, &mut errors, 0, None);

                let return_type = match fn_obj.get("returnType").and_then(Value::as_str) {
                    Some(rt) if VALID_RETURN_TYPES.contains(&rt) => rt.to_owned(),
                    _ => {
                        errors.push(AdmissionError::new(
                            AdmissionErrorCode::SchemaInvalid,
                            join_pointer(&fn_ptr, "returnType"),
                            "Invalid function returnType",
                        ));
                        "any".to_owned()
                    }
                };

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
                        errors.push(AdmissionError::new(
                            AdmissionErrorCode::SchemaInvalid,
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
                        errors.push(AdmissionError::new(
                            AdmissionErrorCode::SchemaInvalid,
                            join_pointer(&fn_ptr, "requiresUserActivation"),
                            "requiresUserActivation must be a boolean",
                        ));
                        None
                    }
                };

                if req_act_opt == Some(true)
                    && allowed_callers_opt != Some(AllowedCallers::RendererOnly)
                {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        join_pointer(&fn_ptr, "allowedCallers"),
                        "Functions with requiresUserActivation=true must have allowedCallers=\"rendererOnly\"",
                    ));
                }

                if let (Some(allowed_callers), Some(requires_user_activation)) =
                    (allowed_callers_opt, req_act_opt)
                {
                    functions.insert(
                        fn_name.clone(),
                        RegisteredFunction {
                            catalog_id: catalog_id.clone(),
                            name: fn_name.clone(),
                            schema: raw_fn_def.clone(),
                            return_type,
                            allowed_callers,
                            requires_user_activation,
                        },
                    );
                }
            }
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                "/functions",
                "functions must be an object",
            ));
        }
    }

    let mut components = BTreeMap::new();
    if let Some(comps_val) = cat_obj.get("components") {
        if let Some(comps_map) = comps_val.as_object() {
            for (comp_name, raw_comp_schema) in comps_map {
                let comp_ptr = join_pointer("/components", comp_name);
                if comp_name == "Surface" {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        comp_ptr,
                        "Component name \"Surface\" is reserved",
                    ));
                    continue;
                }
                if !is_valid_uax31_identifier(comp_name) {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        comp_ptr,
                        format!(
                            "Component name \"{comp_name}\" must be a valid UAX #31 identifier"
                        ),
                    ));
                    continue;
                }
                let Some(comp_obj) = raw_comp_schema.as_object() else {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        comp_ptr,
                        "Component definition must be an object",
                    ));
                    continue;
                };

                let pre_errors = errors.len();
                if comp_obj.contains_key("anyOf") || comp_obj.contains_key("oneOf") {
                    errors.push(AdmissionError::new(
                        AdmissionErrorCode::SchemaInvalid,
                        &comp_ptr,
                        format!(
                            "ComponentDefinition \"{comp_name}\" cannot have top-level anyOf or oneOf"
                        ),
                    ));
                }

                if let Some(meta) = comp_obj.get("metadata") {
                    validate_metadata_extensions(meta, &join_pointer(&comp_ptr, "metadata"), &mut errors);
                }

                let mut validated_allowed_parents = None;
                if let Some(ap) = comp_obj.get("allowedParents") {
                    if let Some(arr) = ap.as_array()
                        && arr.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty()))
                    {
                        validated_allowed_parents = Some(
                            arr.iter()
                                .filter_map(|x| x.as_str().map(str::to_owned))
                                .collect(),
                        );
                    } else {
                        errors.push(AdmissionError::new(
                            AdmissionErrorCode::SchemaInvalid,
                            join_pointer(&comp_ptr, "allowedParents"),
                            "allowedParents must be an array of non-empty strings",
                        ));
                    }
                }

                let mut validated_allowed_children = None;
                if let Some(ac) = comp_obj.get("allowedChildren") {
                    if let Some(arr) = ac.as_array()
                        && arr.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty()))
                    {
                        validated_allowed_children = Some(
                            arr.iter()
                                .filter_map(|x| x.as_str().map(str::to_owned))
                                .collect(),
                        );
                    } else {
                        errors.push(AdmissionError::new(
                            AdmissionErrorCode::SchemaInvalid,
                            join_pointer(&comp_ptr, "allowedChildren"),
                            "allowedChildren must be an array of non-empty strings",
                        ));
                    }
                }

                if let Some(local_defs) = comp_obj.get("$defs").and_then(Value::as_object) {
                    let defs_ptr = join_pointer(&comp_ptr, "$defs");
                    for def_name in local_defs.keys() {
                        if RESERVED_COMPONENT_DEF_NAMES.contains(&def_name.as_str()) {
                            errors.push(AdmissionError::new(
                                AdmissionErrorCode::SchemaInvalid,
                                join_pointer(&defs_ptr, def_name),
                                format!(
                                    "Component-local $defs must not redefine the common type \"{def_name}\""
                                ),
                            ));
                        }
                    }
                }

                validate_supported_schema_subset(
                    raw_comp_schema,
                    raw_catalog,
                    &comp_ptr,
                    &mut errors,
                    0,
                    None,
                );
                reject_check_rule_refs_in_component_schema(
                    raw_comp_schema,
                    raw_catalog,
                    raw_comp_schema,
                    &comp_ptr,
                    &mut errors,
                    &mut BTreeSet::new(),
                );
                reject_child_refs_under_combiners(
                    raw_comp_schema,
                    raw_catalog,
                    raw_comp_schema,
                    &comp_ptr,
                    None,
                    true,
                    &mut errors,
                    &mut BTreeSet::new(),
                );

                if errors.len() > pre_errors {
                    continue;
                }

                let _ = collect_effective_properties(raw_comp_schema, Some(raw_catalog));
                let checkable = schema_references_checkable(raw_comp_schema, &mut BTreeSet::new());
                let child_refs = extract_component_child_refs(raw_comp_schema, Some(raw_catalog));

                components.insert(
                    comp_name.clone(),
                    RegisteredComponent {
                        catalog_id: catalog_id.clone(),
                        name: comp_name.clone(),
                        schema: raw_comp_schema.clone(),
                        host_bound: None,
                        text_format: BTreeMap::new(),
                        checkable,
                        child_refs,
                        allowed_parents: validated_allowed_parents,
                        allowed_children: validated_allowed_children,
                    },
                );
            }
        } else {
            errors.push(AdmissionError::new(
                AdmissionErrorCode::SchemaInvalid,
                "/components",
                "components must be an object",
            ));
        }
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(RegisteredCatalog {
        catalog_id,
        protocol_version,
        definition: raw_catalog.clone(),
        components,
        functions,
    })
}
