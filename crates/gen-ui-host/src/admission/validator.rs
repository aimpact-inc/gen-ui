//! Strict A2UI v1.0 component, function-call, and multi-surface message validator.

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::catalog::AllowedCallers;
use gen_ui_core::identifier::{is_single_at_key, is_valid_uax31_identifier};
use gen_ui_core::pointer::{
    find_forbidden_data_path_segment, is_relaxed_data_path, is_strict_json_pointer, join_index,
    join_pointer,
};
use gen_ui_core::policy::ValidationConfig;
use gen_ui_core::schema::builtin_common_defs;
use serde_json::{Map, Value, json};

use crate::admission::schema::{
    SchemaEvalStringMatch, validate_value_against_schema, validate_value_against_schema_with_text,
};
use crate::admission::topology::{
    TopologyEntry, extract_component_children, validate_surface_topology,
};
use crate::admission::{
    ComponentInstance, RegisteredCatalog, RegisteredComponent, describe_untrusted_value,
    validate_payload_depth_and_paths,
};
use crate::error::{A2uiErrorCategory, A2uiMessageValidationError, AdmissionErrorCode};

const V1_OPERATION_KEYS: &[&str] = &[
    "createSurface",
    "updateComponents",
    "updateDataModel",
    "deleteSurface",
    "callRendererFunction",
    "agentFunctionResponse",
];

const CREATE_SURFACE_KEYS: &[&str] = &[
    "surfaceId",
    "catalogId",
    "sendDataModel",
    "components",
    "dataModel",
    "metadata",
];
const UPDATE_COMPONENTS_KEYS: &[&str] = &["surfaceId", "components"];
const UPDATE_DATA_MODEL_KEYS: &[&str] = &["surfaceId", "path", "value"];
const DELETE_SURFACE_KEYS: &[&str] = &["surfaceId"];
const CALL_RENDERER_FUNCTION_KEYS: &[&str] = &["surfaceId", "functionCallId", "callFunction"];

pub const BARE_MIXIN_KEYS: &[&str] = &["catalogId", "metadata", "accessibility", "checks"];
const MAX_FUNCTION_CALL_ARGS: usize = 256;

#[must_use]
pub fn component_base_envelope_keys() -> BTreeSet<String> {
    ["id", "component", "@catalogId", "@accessibility", "@metadata"]
        .into_iter()
        .map(str::to_owned)
        .collect()
}

#[must_use]
pub fn component_checkable_envelope_keys() -> BTreeSet<String> {
    [
        "id",
        "component",
        "@catalogId",
        "@accessibility",
        "@metadata",
        "@checks",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

fn function_call_extra_keys() -> BTreeSet<String> {
    ["catalogId"].into_iter().map(str::to_owned).collect()
}

fn validate_envelope_metadata(
    value: &Value,
    pointer: &str,
    surface_id: Option<&str>,
    errors: &mut Vec<A2uiMessageValidationError>,
) {
    let Some(obj) = value.as_object() else {
        errors.push(
            A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                pointer,
                "metadata must be an object",
            )
            .with_surface_id(surface_id),
        );
        return;
    };
    for key in obj.keys() {
        if key != "extensions" {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(pointer, key),
                    format!("Unexpected metadata key \"{key}\" (only \"extensions\" is allowed)"),
                )
                .with_surface_id(surface_id),
            );
        }
    }
    if let Some(ext_val) = obj.get("extensions") {
        let ext_ptr = join_pointer(pointer, "extensions");
        let Some(ext_map) = ext_val.as_object() else {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    ext_ptr,
                    "metadata.extensions must be an object",
                )
                .with_surface_id(surface_id),
            );
            return;
        };
        for key in ext_map.keys() {
            if !is_valid_uax31_identifier(key) {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        join_pointer(&ext_ptr, key),
                        format!(
                            "Invalid extension key \"{key}\": must be a valid UAX #31 identifier"
                        ),
                    )
                    .with_surface_id(surface_id),
                );
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallerRole {
    Renderer,
    Agent,
}

pub struct ValidateFunctionCallOptions<'a> {
    pub catalogs: &'a BTreeMap<String, RegisteredCatalog>,
    pub surface_default_catalog_id: Option<&'a str>,
    pub allow_unknown_elements: bool,
    pub caller_role: CallerRole,
    pub surface_id: Option<&'a str>,
}

/// Validates a v1.0 `FunctionCall` object (`{"@call": ..., catalogId?, args?}`).
pub fn validate_v1_function_call(
    call: &Map<String, Value>,
    pointer: &str,
    options: &ValidateFunctionCallOptions<'_>,
    errors: &mut Vec<A2uiMessageValidationError>,
) {
    let surface_id = options.surface_id;
    for k in call.keys() {
        if k != "@call" && k != "catalogId" && k != "args" {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(pointer, k),
                    format!("Unexpected key \"{k}\" in FunctionCall"),
                )
                .with_surface_id(surface_id),
            );
        }
    }

    let raw_name = match call.get("@call").and_then(Value::as_str) {
        Some(s) if !s.is_empty() => s,
        _ => {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(pointer, "@call"),
                    "Function name '' must be a valid UAX #31 identifier",
                )
                .with_surface_id(surface_id),
            );
            return;
        }
    };

    if let Some(args_val) = call.get("args") {
        let args_ptr = join_pointer(pointer, "args");
        if let Some(args_map) = args_val.as_object() {
            if args_map.len() > MAX_FUNCTION_CALL_ARGS {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        &args_ptr,
                        format!(
                            "Function '{raw_name}' exceeds maximum allowed arguments count ({MAX_FUNCTION_CALL_ARGS})"
                        ),
                    )
                    .with_surface_id(surface_id),
                );
            }
            for arg_name in args_map.keys() {
                if !is_valid_uax31_identifier(arg_name) {
                    errors.push(
                        A2uiMessageValidationError::validation(
                            AdmissionErrorCode::SchemaInvalid,
                            join_pointer(&args_ptr, arg_name),
                            format!(
                                "Function argument '{arg_name}' in function '{raw_name}' must be a valid UAX #31 identifier"
                            ),
                        )
                        .with_surface_id(surface_id),
                    );
                }
            }
        } else {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    args_ptr,
                    format!("Function '{raw_name}' args must be an object"),
                )
                .with_surface_id(surface_id),
            );
        }
    }

    if raw_name.starts_with('@') {
        if raw_name != "@index" {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(pointer, "@call"),
                    format!(
                        "Unknown system function '{raw_name}' (only '@index' is defined in A2UI v1.0)"
                    ),
                )
                .with_surface_id(surface_id),
            );
            return;
        }
        if call.contains_key("catalogId") {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(pointer, "catalogId"),
                    format!(
                        "System function '{raw_name}' belongs to no catalog and must not name a catalogId"
                    ),
                )
                .with_surface_id(surface_id),
            );
        }
        let call_val = Value::Object(call.clone());
        let idx_schema = &builtin_common_defs()["IndexSystemFunction"];
        for err in validate_value_against_schema(&call_val, idx_schema, None, pointer, None) {
            errors.push(
                A2uiMessageValidationError::validation(err.code, err.pointer, err.message)
                    .with_surface_id(surface_id),
            );
        }
        if let Some(args_val) = call.get("args").filter(|v| v.is_object()) {
            validate_nested_calls_in_value(args_val, &join_pointer(pointer, "args"), options, errors);
        }
        return;
    }

    if !is_valid_uax31_identifier(raw_name) {
        errors.push(
            A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                join_pointer(pointer, "@call"),
                format!("Function name '{raw_name}' must be a valid UAX #31 identifier"),
            )
            .with_surface_id(surface_id),
        );
        return;
    }

    let has_explicit_catalog = call.contains_key("catalogId");
    let target_catalog_id: Option<&str> = if has_explicit_catalog {
        match call.get("catalogId").and_then(Value::as_str) {
            Some(s) => Some(s),
            None => {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        join_pointer(pointer, "catalogId"),
                        format!("Function call '{raw_name}' has a non-string 'catalogId'"),
                    )
                    .with_surface_id(surface_id),
                );
                return;
            }
        }
    } else {
        options.surface_default_catalog_id
    };

    let Some(target_cat_id) = target_catalog_id.filter(|s| !s.is_empty()) else {
        let ptr = if has_explicit_catalog {
            join_pointer(pointer, "catalogId")
        } else {
            pointer.to_owned()
        };
        let msg = if has_explicit_catalog {
            format!(
                "Catalog not found: {}",
                describe_untrusted_value(&Value::String(
                    target_catalog_id.unwrap_or("").to_owned()
                ))
            )
        } else {
            format!(
                "Function call '{raw_name}' names no catalogId and surface has no default catalogId"
            )
        };
        errors.push(
            A2uiMessageValidationError::new(
                A2uiErrorCategory::CatalogError,
                AdmissionErrorCode::CatalogNotInstalled,
                ptr,
                msg,
            )
            .with_surface_id(surface_id),
        );
        return;
    };

    let Some(target_catalog) = options.catalogs.get(target_cat_id) else {
        let ptr = if has_explicit_catalog {
            join_pointer(pointer, "catalogId")
        } else {
            pointer.to_owned()
        };
        errors.push(
            A2uiMessageValidationError::new(
                A2uiErrorCategory::CatalogError,
                AdmissionErrorCode::CatalogNotInstalled,
                ptr,
                format!("Catalog not found: {target_cat_id}"),
            )
            .with_surface_id(surface_id),
        );
        return;
    };

    match target_catalog.functions.get(raw_name) {
        None => {
            if !options.allow_unknown_elements {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        pointer,
                        format!(
                            "Unrecognized function '{raw_name}' in catalog '{}'",
                            target_catalog.catalog_id
                        ),
                    )
                    .with_surface_id(surface_id),
                );
            }
        }
        Some(fn_def) => {
            if options.caller_role == CallerRole::Renderer
                && fn_def.allowed_callers == AllowedCallers::AgentOnly
            {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        pointer,
                        format!(
                            "Function '{raw_name}' cannot be called by renderer (allowedCallers is agentOnly)"
                        ),
                    )
                    .with_surface_id(surface_id),
                );
            } else if options.caller_role == CallerRole::Agent
                && fn_def.allowed_callers == AllowedCallers::RendererOnly
            {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        pointer,
                        format!(
                            "Function '{raw_name}' cannot be called by agent (allowedCallers is rendererOnly)"
                        ),
                    )
                    .with_surface_id(surface_id),
                );
            }
            let call_val = Value::Object(call.clone());
            let extra = function_call_extra_keys();
            for err in validate_value_against_schema(
                &call_val,
                &fn_def.schema,
                Some(&target_catalog.definition),
                pointer,
                Some(&extra),
            ) {
                errors.push(
                    A2uiMessageValidationError::validation(err.code, err.pointer, err.message)
                        .with_surface_id(surface_id),
                );
            }
        }
    }

    if let Some(args_val) = call.get("args").filter(|v| v.is_object()) {
        validate_nested_calls_in_value(args_val, &join_pointer(pointer, "args"), options, errors);
    }
}

fn validate_nested_calls_in_value(
    value: &Value,
    pointer: &str,
    options: &ValidateFunctionCallOptions<'_>,
    errors: &mut Vec<A2uiMessageValidationError>,
) {
    match value {
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                validate_nested_calls_in_value(item, &join_index(pointer, i), options, errors);
            }
        }
        Value::Object(map) => {
            if map.contains_key("@call") {
                validate_v1_function_call(map, pointer, options, errors);
                return;
            }
            if let Some(raw_path_val) = map.get("@path") {
                if let Some(raw_path) = raw_path_val.as_str() {
                    if !is_relaxed_data_path(raw_path) {
                        errors.push(
                            A2uiMessageValidationError::validation(
                                AdmissionErrorCode::SchemaInvalid,
                                join_pointer(pointer, "@path"),
                                format!("Invalid path syntax: '{raw_path}'"),
                            )
                            .with_surface_id(options.surface_id),
                        );
                    } else if let Some(forbidden) = find_forbidden_data_path_segment(raw_path) {
                        errors.push(
                            A2uiMessageValidationError::validation(
                                AdmissionErrorCode::SchemaInvalid,
                                join_pointer(pointer, "@path"),
                                format!(
                                    "Forbidden path segment '{forbidden}' in path '{raw_path}'"
                                ),
                            )
                            .with_surface_id(options.surface_id),
                        );
                    }
                }
                return;
            }
            for (k, child) in map {
                if is_single_at_key(k) {
                    errors.push(
                        A2uiMessageValidationError::validation(
                            AdmissionErrorCode::SchemaInvalid,
                            join_pointer(pointer, k),
                            format!("Unknown reserved '@' directive key \"{k}\""),
                        )
                        .with_surface_id(options.surface_id),
                    );
                    continue;
                }
                validate_nested_calls_in_value(child, &join_pointer(pointer, k), options, errors);
            }
        }
        _ => {}
    }
}

pub struct ValidateComponentOptions<'a> {
    pub catalogs: &'a BTreeMap<String, RegisteredCatalog>,
    pub surface_default_catalog_id: Option<&'a str>,
    pub config: ValidationConfig,
    pub surface_id: Option<&'a str>,
    pub pointer: &'a str,
    pub collect_text: bool,
}

#[derive(Debug, Clone)]
pub struct ValidatedComponentOutcome {
    pub component: ComponentInstance,
    pub catalog_id: String,
    pub def: Option<RegisteredComponent>,
    pub text_matches: Option<Vec<SchemaEvalStringMatch>>,
}

#[derive(Debug, Clone)]
pub struct ComponentValidationFailure {
    pub errors: Vec<A2uiMessageValidationError>,
    pub text_matches: Option<Vec<SchemaEvalStringMatch>>,
}

pub type ValidateComponentResult = Result<ValidatedComponentOutcome, ComponentValidationFailure>;

/// Validates one A2UI v1.0 component instance strictly against its target catalog definition.
pub fn validate_v1_component(
    raw_comp: &Value,
    options: &ValidateComponentOptions<'_>,
) -> ValidateComponentResult {
    let ptr = options.pointer;
    let surface_id = options.surface_id;
    let cfg = options.config;
    let mut errors = Vec::new();

    let Some(comp) = raw_comp.as_object() else {
        return Err(ComponentValidationFailure {
            errors: vec![
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    ptr,
                    "Component must be an object",
                )
                .with_surface_id(surface_id),
            ],
            text_matches: None,
        });
    };

    match comp.get("id").and_then(Value::as_str) {
        Some(id) if !id.is_empty() => {
            if !is_valid_uax31_identifier(id) {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        format!("{ptr}/id"),
                        format!("Component id '{id}' must be a valid UAX #31 identifier"),
                    )
                    .with_surface_id(surface_id),
                );
            }
        }
        _ => {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{ptr}/id"),
                    "Component is missing a valid string 'id'",
                )
                .with_surface_id(surface_id),
            );
        }
    }

    let comp_type = match comp.get("component").and_then(Value::as_str) {
        Some(ct) if !ct.is_empty() => {
            if ct == "Surface" {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        format!("{ptr}/component"),
                        "Component type \"Surface\" is reserved and cannot be instantiated directly",
                    )
                    .with_surface_id(surface_id),
                );
            } else if !is_valid_uax31_identifier(ct) {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        format!("{ptr}/component"),
                        format!("Component type '{ct}' must be a valid UAX #31 identifier"),
                    )
                    .with_surface_id(surface_id),
                );
            }
            Some(ct)
        }
        _ => {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{ptr}/component"),
                    "Component is missing a valid string 'component' type",
                )
                .with_surface_id(surface_id),
            );
            None
        }
    };

    let target_catalog_id: Option<&str> = if let Some(cat_val) = comp.get("@catalogId") {
        match cat_val.as_str() {
            Some(s) if !s.is_empty() => Some(s),
            _ => {
                let id_desc = comp
                    .get("id")
                    .map_or_else(|| "undefined".to_owned(), describe_untrusted_value);
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        format!("{ptr}/@catalogId"),
                        format!(
                            "Component {id_desc} has an invalid '@catalogId' (must be a non-empty string)"
                        ),
                    )
                    .with_surface_id(surface_id),
                );
                return Err(ComponentValidationFailure {
                    errors,
                    text_matches: None,
                });
            }
        }
    } else {
        options.surface_default_catalog_id
    };

    let Some(target_cat_id) = target_catalog_id else {
        errors.push(
            A2uiMessageValidationError::new(
                A2uiErrorCategory::CatalogError,
                AdmissionErrorCode::CatalogNotInstalled,
                format!("{ptr}/@catalogId"),
                "Component omits '@catalogId' and surface has no default catalogId",
            )
            .with_surface_id(surface_id),
        );
        return Err(ComponentValidationFailure {
            errors,
            text_matches: None,
        });
    };

    let Some(target_catalog) = options.catalogs.get(target_cat_id) else {
        errors.push(
            A2uiMessageValidationError::new(
                A2uiErrorCategory::CatalogError,
                AdmissionErrorCode::CatalogNotInstalled,
                format!("{ptr}/@catalogId"),
                format!("Catalog not found: {target_cat_id}"),
            )
            .with_surface_id(surface_id),
        );
        return Err(ComponentValidationFailure {
            errors,
            text_matches: None,
        });
    };

    if !errors.is_empty() {
        return Err(ComponentValidationFailure {
            errors,
            text_matches: None,
        });
    }

    let comp_name = comp_type.unwrap();
    let comp_id = comp.get("id").and_then(Value::as_str).unwrap();
    let def = target_catalog.components.get(comp_name);

    if let Some(meta) = comp.get("@metadata") {
        validate_envelope_metadata(meta, &format!("{ptr}/@metadata"), surface_id, &mut errors);
    }

    let fn_call_opts = ValidateFunctionCallOptions {
        catalogs: options.catalogs,
        surface_default_catalog_id: options.surface_default_catalog_id,
        allow_unknown_elements: cfg.allow_unknown_elements,
        caller_role: CallerRole::Renderer,
        surface_id,
    };

    if let Some(a11y) = comp.get("@accessibility") {
        let a11y_ptr = format!("{ptr}/@accessibility");
        let a11y_schema = &builtin_common_defs()["AccessibilityAttributes"];
        for err in validate_value_against_schema(
            a11y,
            a11y_schema,
            Some(&target_catalog.definition),
            &a11y_ptr,
            None,
        ) {
            errors.push(
                A2uiMessageValidationError::validation(err.code, err.pointer, err.message)
                    .with_surface_id(surface_id),
            );
        }
        validate_nested_calls_in_value(a11y, &a11y_ptr, &fn_call_opts, &mut errors);
    }

    if let Some(checks) = comp.get("@checks") {
        let checks_ptr = format!("{ptr}/@checks");
        if def.is_some_and(|d| !d.checkable) {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    &checks_ptr,
                    format!(
                        "Component '{comp_name}' ({comp_id}) is not checkable and does not accept '@checks'"
                    ),
                )
                .with_surface_id(surface_id),
            );
        } else {
            let checks_schema = &builtin_common_defs()["Checkable"]["properties"]["@checks"];
            for err in validate_value_against_schema(
                checks,
                checks_schema,
                Some(&target_catalog.definition),
                &checks_ptr,
                None,
            ) {
                errors.push(
                    A2uiMessageValidationError::validation(err.code, err.pointer, err.message)
                        .with_surface_id(surface_id),
                );
            }
            validate_nested_calls_in_value(checks, &checks_ptr, &fn_call_opts, &mut errors);
        }
    }

    for &bare_key in BARE_MIXIN_KEYS {
        if comp.contains_key(bare_key) {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(ptr, bare_key),
                    format!(
                        "Legacy bare \"{bare_key}\" is rejected in strict A2UI v1.0; use \"@{bare_key}\""
                    ),
                )
                .with_surface_id(surface_id),
            );
        }
    }

    let checkable_keys = component_checkable_envelope_keys();
    let Some(def) = def else {
        if !cfg.allow_unknown_elements {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{ptr}/component"),
                    format!(
                        "Unknown component type '{comp_name}' not found in catalog '{}'",
                        target_catalog.catalog_id
                    ),
                )
                .with_surface_id(surface_id),
            );
        } else {
            for (k, v) in comp {
                if checkable_keys.contains(k) || k == "component" {
                    continue;
                }
                validate_nested_calls_in_value(v, &join_pointer(ptr, k), &fn_call_opts, &mut errors);
            }
        }
        return if !errors.is_empty() {
            Err(ComponentValidationFailure {
                errors,
                text_matches: None,
            })
        } else {
            Ok(ValidatedComponentOutcome {
                component: comp.clone(),
                catalog_id: target_catalog.catalog_id.clone(),
                def: None,
                text_matches: None,
            })
        };
    };

    let closed_schema = json!({
        "allOf": [def.schema],
        "unevaluatedProperties": false,
    });
    let extra_keys = if def.checkable {
        component_checkable_envelope_keys()
    } else {
        component_base_envelope_keys()
    };

    let (schema_errors, text_matches) = if options.collect_text {
        let (errs, matches) = validate_value_against_schema_with_text(
            raw_comp,
            &closed_schema,
            Some(&target_catalog.definition),
            ptr,
            Some(&extra_keys),
        );
        (errs, Some(matches))
    } else {
        let errs = validate_value_against_schema(
            raw_comp,
            &closed_schema,
            Some(&target_catalog.definition),
            ptr,
            Some(&extra_keys),
        );
        (errs, None)
    };

    for err in schema_errors {
        errors.push(
            A2uiMessageValidationError::validation(err.code, err.pointer, err.message)
                .with_surface_id(surface_id),
        );
    }

    for (k, v) in comp {
        if checkable_keys.contains(k) || k == "component" {
            continue;
        }
        validate_nested_calls_in_value(v, &join_pointer(ptr, k), &fn_call_opts, &mut errors);
    }

    for child_ref in extract_component_children(comp, &def.child_refs, ptr) {
        if !child_ref.via_template {
            continue;
        }
        let (Some(template_path), Some(template_ptr)) =
            (child_ref.template_path, child_ref.template_path_pointer)
        else {
            continue;
        };
        if !is_relaxed_data_path(&template_path) {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    template_ptr,
                    format!("Invalid path syntax: '{template_path}'"),
                )
                .with_surface_id(surface_id),
            );
        } else if let Some(forbidden) = find_forbidden_data_path_segment(&template_path) {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    template_ptr,
                    format!("Forbidden path segment '{forbidden}' in path '{template_path}'"),
                )
                .with_surface_id(surface_id),
            );
        }
    }

    if !errors.is_empty() {
        return Err(ComponentValidationFailure {
            errors,
            text_matches,
        });
    }

    Ok(ValidatedComponentOutcome {
        component: comp.clone(),
        catalog_id: target_catalog.catalog_id.clone(),
        def: Some(def.clone()),
        text_matches,
    })
}

#[derive(Debug, Clone)]
struct SurfaceState {
    default_catalog_id: Option<String>,
    components: BTreeMap<String, TopologyEntry>,
    deleted: bool,
}

/// Prepared atomic batch state returned by [`A2uiV1MessageValidator::prepare_messages`].
#[derive(Debug, Clone)]
pub struct PreparedSurfaces {
    surfaces: BTreeMap<String, SurfaceState>,
}

pub type PrepareResult = Result<PreparedSurfaces, Vec<A2uiMessageValidationError>>;

/// Stateful strict A2UI v1.0 agent-to-renderer message validator.
#[derive(Debug, Clone)]
pub struct A2uiV1MessageValidator {
    catalogs: BTreeMap<String, RegisteredCatalog>,
    default_config: ValidationConfig,
    surfaces: BTreeMap<String, SurfaceState>,
}

impl A2uiV1MessageValidator {
    #[must_use]
    pub fn new(
        catalogs: BTreeMap<String, RegisteredCatalog>,
        default_config: ValidationConfig,
    ) -> Self {
        Self {
            catalogs,
            default_config,
            surfaces: BTreeMap::new(),
        }
    }

    #[must_use]
    pub fn has_surface(&self, surface_id: &str) -> bool {
        self.surfaces.get(surface_id).is_some_and(|s| !s.deleted)
    }

    #[must_use]
    pub fn get_surface_component_ids(&self, surface_id: &str) -> Vec<String> {
        match self.surfaces.get(surface_id) {
            Some(s) if !s.deleted => s.components.keys().cloned().collect(),
            _ => Vec::new(),
        }
    }

    /// Commits a previously prepared batch produced by [`Self::prepare_messages`].
    pub fn commit(&mut self, prepared: PreparedSurfaces) {
        self.surfaces = prepared.surfaces;
    }

    /// Validates `messages` against a cloned surface snapshot without mutating `self`.
    pub fn prepare_messages(
        &self,
        messages: &Value,
        call_config: Option<ValidationConfig>,
    ) -> PrepareResult {
        let cfg = call_config.unwrap_or(self.default_config);
        let Some(arr) = messages.as_array() else {
            return Err(vec![A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                "",
                "Expected a flat array of A2UI v1.0 messages",
            )]);
        };

        let mut working = self.surfaces.clone();
        let mut errors = Vec::new();

        for (idx, msg) in arr.iter().enumerate() {
            let msg_ptr = format!("/{idx}");
            let Some(msg_obj) = msg.as_object() else {
                errors.push(A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    msg_ptr,
                    "Each message must be an object",
                ));
                continue;
            };

            match msg_obj.get("version") {
                None => {
                    errors.push(A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        format!("{msg_ptr}/version"),
                        "Missing required field \"version\"",
                    ));
                    continue;
                }
                Some(Value::String(v)) if v == "1.0" => {}
                Some(other) => {
                    errors.push(A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        format!("{msg_ptr}/version"),
                        format!(
                            "Unsupported protocol version {} (expected \"1.0\")",
                            describe_untrusted_value(other)
                        ),
                    ));
                    continue;
                }
            }

            let op_keys: Vec<&str> = msg_obj
                .keys()
                .map(String::as_str)
                .filter(|&k| k != "version")
                .collect();
            if op_keys.len() != 1 || !V1_OPERATION_KEYS.contains(&op_keys[0]) {
                errors.push(A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    msg_ptr,
                    format!(
                        "Message envelope must contain exactly one v1.0 operation key, got {:?}",
                        op_keys
                    ),
                ));
                continue;
            }

            let op = op_keys[0];
            let body = &msg_obj[op];
            let op_ptr = format!("{msg_ptr}/{op}");

            if let Some(hit) = validate_payload_depth_and_paths(msg, 0, &msg_ptr, false) {
                errors.push(A2uiMessageValidationError::new(
                    hit.category,
                    hit.code,
                    hit.pointer,
                    hit.message,
                ));
                continue;
            }

            match op {
                "createSurface" => {
                    self.validate_create_surface(body, &op_ptr, cfg, &mut working, &mut errors);
                }
                "updateComponents" => {
                    self.validate_update_components(body, &op_ptr, cfg, &mut working, &mut errors);
                }
                "updateDataModel" => {
                    self.validate_update_data_model(body, &op_ptr, &mut working, &mut errors);
                }
                "deleteSurface" => {
                    self.validate_delete_surface(body, &op_ptr, &mut working, &mut errors);
                }
                "callRendererFunction" => {
                    self.validate_call_renderer_function(body, &op_ptr, cfg, &mut errors);
                }
                "agentFunctionResponse" => {
                    let resp_schema = &builtin_common_defs()["FunctionResponse"];
                    for err in
                        validate_value_against_schema(body, resp_schema, None, &op_ptr, None)
                    {
                        errors.push(A2uiMessageValidationError::validation(
                            err.code,
                            err.pointer,
                            err.message,
                        ));
                    }
                }
                _ => unreachable!(),
            }
        }

        if !errors.is_empty() {
            return Err(errors);
        }

        Ok(PreparedSurfaces { surfaces: working })
    }

    /// Validates and atomically commits `messages`.
    pub fn validate_messages(
        &mut self,
        messages: &Value,
        call_config: Option<ValidationConfig>,
    ) -> Result<(), Vec<A2uiMessageValidationError>> {
        let prepared = self.prepare_messages(messages, call_config)?;
        self.commit(prepared);
        Ok(())
    }

    fn validate_create_surface(
        &self,
        body: &Value,
        op_ptr: &str,
        cfg: ValidationConfig,
        surfaces: &mut BTreeMap<String, SurfaceState>,
        errors: &mut Vec<A2uiMessageValidationError>,
    ) {
        let Some(obj) = body.as_object() else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                op_ptr,
                "createSurface must be an object",
            ));
            return;
        };

        let mut local_errors = Vec::new();
        for k in obj.keys() {
            if !CREATE_SURFACE_KEYS.contains(&k.as_str()) {
                local_errors.push(A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, k),
                    format!("Unexpected property \"{k}\" on createSurface"),
                ));
            }
        }

        let Some(surface_id) = obj.get("surfaceId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            local_errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/surfaceId"),
                "createSurface.surfaceId must be a non-empty string",
            ));
            errors.extend(local_errors);
            return;
        };

        if surfaces.get(surface_id).is_some_and(|s| !s.deleted) {
            local_errors.push(
                A2uiMessageValidationError::new(
                    A2uiErrorCategory::IntegrityError,
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{op_ptr}/surfaceId"),
                    format!("Surface '{surface_id}' already exists"),
                )
                .with_surface_id(Some(surface_id)),
            );
        }

        let mut default_catalog_id: Option<String> = None;
        if let Some(cat_val) = obj.get("catalogId") {
            match cat_val.as_str() {
                Some(s) if !s.is_empty() => {
                    if !self.catalogs.contains_key(s) {
                        local_errors.push(
                            A2uiMessageValidationError::new(
                                A2uiErrorCategory::CatalogError,
                                AdmissionErrorCode::CatalogNotInstalled,
                                format!("{op_ptr}/catalogId"),
                                format!("Catalog '{s}' is not registered"),
                            )
                            .with_surface_id(Some(surface_id)),
                        );
                    } else {
                        default_catalog_id = Some(s.to_owned());
                    }
                }
                _ => {
                    local_errors.push(
                        A2uiMessageValidationError::validation(
                            AdmissionErrorCode::SchemaInvalid,
                            format!("{op_ptr}/catalogId"),
                            "createSurface.catalogId must be a non-empty string",
                        )
                        .with_surface_id(Some(surface_id)),
                    );
                }
            }
        }

        if let Some(sdm) = obj.get("sendDataModel")
            && !sdm.is_boolean()
        {
            local_errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{op_ptr}/sendDataModel"),
                    "createSurface.sendDataModel must be a boolean",
                )
                .with_surface_id(Some(surface_id)),
            );
        }

        if let Some(dm) = obj.get("dataModel")
            && !dm.is_object()
        {
            local_errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{op_ptr}/dataModel"),
                    "createSurface.dataModel must be an object",
                )
                .with_surface_id(Some(surface_id)),
            );
        }

        if let Some(meta) = obj.get("metadata") {
            validate_envelope_metadata(
                meta,
                &format!("{op_ptr}/metadata"),
                Some(surface_id),
                &mut local_errors,
            );
        }

        let mut candidate_components = BTreeMap::new();
        if let Some(comps) = obj.get("components") {
            self.validate_components_batch(
                comps,
                default_catalog_id.as_deref(),
                surface_id,
                &mut candidate_components,
                cfg,
                &mut local_errors,
            );
        }

        if !local_errors.is_empty() {
            errors.extend(local_errors);
            return;
        }

        surfaces.insert(
            surface_id.to_owned(),
            SurfaceState {
                default_catalog_id,
                components: candidate_components,
                deleted: false,
            },
        );
    }

    fn validate_update_components(
        &self,
        body: &Value,
        op_ptr: &str,
        cfg: ValidationConfig,
        surfaces: &mut BTreeMap<String, SurfaceState>,
        errors: &mut Vec<A2uiMessageValidationError>,
    ) {
        let Some(obj) = body.as_object() else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                op_ptr,
                "updateComponents must be an object",
            ));
            return;
        };

        let mut local_errors = Vec::new();
        for k in obj.keys() {
            if !UPDATE_COMPONENTS_KEYS.contains(&k.as_str()) {
                local_errors.push(A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, k),
                    format!("Unexpected property \"{k}\" on updateComponents"),
                ));
            }
        }

        let Some(surface_id) = obj.get("surfaceId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            local_errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/surfaceId"),
                "updateComponents.surfaceId must be a non-empty string",
            ));
            errors.extend(local_errors);
            return;
        };

        let Some(surface) = surfaces.get(surface_id).filter(|s| !s.deleted) else {
            errors.push(
                A2uiMessageValidationError::new(
                    A2uiErrorCategory::IntegrityError,
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{op_ptr}/surfaceId"),
                    format!(
                        "Cannot update components on non-existent or deleted surface '{surface_id}'"
                    ),
                )
                .with_surface_id(Some(surface_id)),
            );
            return;
        };

        let default_catalog_id = surface.default_catalog_id.clone();
        let mut candidate_components = surface.components.clone();
        let comps_val = obj.get("components").unwrap_or(&Value::Null);
        self.validate_components_batch(
            comps_val,
            default_catalog_id.as_deref(),
            surface_id,
            &mut candidate_components,
            cfg,
            &mut local_errors,
        );

        if !local_errors.is_empty() {
            errors.extend(local_errors);
            return;
        }

        if let Some(surface_mut) = surfaces.get_mut(surface_id) {
            surface_mut.components = candidate_components;
        }
    }

    fn validate_components_batch(
        &self,
        raw_components: &Value,
        default_catalog_id: Option<&str>,
        surface_id: &str,
        candidate_map: &mut BTreeMap<String, TopologyEntry>,
        cfg: ValidationConfig,
        errors: &mut Vec<A2uiMessageValidationError>,
    ) {
        let Some(arr) = raw_components.as_array().filter(|a| !a.is_empty()) else {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    "/components",
                    "components must be a non-empty array",
                )
                .with_surface_id(Some(surface_id)),
            );
            return;
        };

        let mut seen_in_batch = BTreeSet::new();
        let pre_errors = errors.len();

        for (i, raw_comp) in arr.iter().enumerate() {
            let comp_ptr = format!("/components/{i}");
            if let Some(id) = raw_comp
                .as_object()
                .and_then(|o| o.get("id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                && !seen_in_batch.insert(id.to_owned())
            {
                errors.push(
                    A2uiMessageValidationError::new(
                        A2uiErrorCategory::IntegrityError,
                        AdmissionErrorCode::SchemaInvalid,
                        format!("{comp_ptr}/id"),
                        format!(
                            "Duplicate component ID '{id}' in the same updateComponents message"
                        ),
                    )
                    .with_surface_id(Some(surface_id)),
                );
                continue;
            }

            let opts = ValidateComponentOptions {
                catalogs: &self.catalogs,
                surface_default_catalog_id: default_catalog_id,
                config: cfg,
                surface_id: Some(surface_id),
                pointer: &comp_ptr,
                collect_text: false,
            };
            match validate_v1_component(raw_comp, &opts) {
                Err(fail) => errors.extend(fail.errors),
                Ok(ok) => {
                    let id = ok
                        .component
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap()
                        .to_owned();
                    candidate_map.insert(
                        id,
                        TopologyEntry {
                            comp: ok.component,
                            pointer: comp_ptr,
                            def: ok.def,
                        },
                    );
                }
            }
        }

        if errors.len() > pre_errors {
            return;
        }

        let topo_errors =
            validate_surface_topology(candidate_map, cfg, Some(surface_id), "/components");
        errors.extend(topo_errors);
    }

    fn validate_update_data_model(
        &self,
        body: &Value,
        op_ptr: &str,
        surfaces: &mut BTreeMap<String, SurfaceState>,
        errors: &mut Vec<A2uiMessageValidationError>,
    ) {
        let Some(obj) = body.as_object() else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                op_ptr,
                "updateDataModel must be an object",
            ));
            return;
        };

        for k in obj.keys() {
            if !UPDATE_DATA_MODEL_KEYS.contains(&k.as_str()) {
                errors.push(A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, k),
                    format!("Unexpected property \"{k}\" on updateDataModel"),
                ));
            }
        }

        let Some(surface_id) = obj.get("surfaceId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/surfaceId"),
                "updateDataModel.surfaceId must be a non-empty string",
            ));
            return;
        };

        if !obj.contains_key("value") {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{op_ptr}/value"),
                    "Missing required property \"value\" on updateDataModel",
                )
                .with_surface_id(Some(surface_id)),
            );
        }

        if let Some(path_val) = obj.get("path") {
            match path_val.as_str() {
                Some(p) if is_strict_json_pointer(p, true) => {
                    if let Some(forbidden) = find_forbidden_data_path_segment(p) {
                        errors.push(
                            A2uiMessageValidationError::validation(
                                AdmissionErrorCode::SchemaInvalid,
                                format!("{op_ptr}/path"),
                                format!("Forbidden path segment '{forbidden}' in path '{p}'"),
                            )
                            .with_surface_id(Some(surface_id)),
                        );
                    }
                }
                _ => {
                    errors.push(
                        A2uiMessageValidationError::validation(
                            AdmissionErrorCode::SchemaInvalid,
                            format!("{op_ptr}/path"),
                            format!("Invalid path syntax: {}", describe_untrusted_value(path_val)),
                        )
                        .with_surface_id(Some(surface_id)),
                    );
                }
            }
        }

        if !surfaces.get(surface_id).is_some_and(|s| !s.deleted) {
            errors.push(
                A2uiMessageValidationError::new(
                    A2uiErrorCategory::IntegrityError,
                    AdmissionErrorCode::SchemaInvalid,
                    format!("{op_ptr}/surfaceId"),
                    format!(
                        "Cannot update data model on non-existent or deleted surface '{surface_id}'"
                    ),
                )
                .with_surface_id(Some(surface_id)),
            );
        }
    }

    fn validate_delete_surface(
        &self,
        body: &Value,
        op_ptr: &str,
        surfaces: &mut BTreeMap<String, SurfaceState>,
        errors: &mut Vec<A2uiMessageValidationError>,
    ) {
        let Some(obj) = body.as_object() else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                op_ptr,
                "deleteSurface must be an object",
            ));
            return;
        };
        for k in obj.keys() {
            if !DELETE_SURFACE_KEYS.contains(&k.as_str()) {
                errors.push(A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, k),
                    format!("Unexpected property \"{k}\" on deleteSurface"),
                ));
            }
        }
        let Some(surface_id) = obj.get("surfaceId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/surfaceId"),
                "deleteSurface.surfaceId must be a non-empty string",
            ));
            return;
        };
        if let Some(existing) = surfaces.get_mut(surface_id) {
            existing.deleted = true;
            existing.components.clear();
        }
    }

    fn validate_call_renderer_function(
        &self,
        body: &Value,
        op_ptr: &str,
        cfg: ValidationConfig,
        errors: &mut Vec<A2uiMessageValidationError>,
    ) {
        let Some(obj) = body.as_object() else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                op_ptr,
                "callRendererFunction must be an object",
            ));
            return;
        };
        for k in obj.keys() {
            if !CALL_RENDERER_FUNCTION_KEYS.contains(&k.as_str()) {
                errors.push(A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    join_pointer(op_ptr, k),
                    format!("Unexpected property \"{k}\" on callRendererFunction"),
                ));
            }
        }
        if !obj
            .get("functionCallId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/functionCallId"),
                "callRendererFunction.functionCallId must be a non-empty string",
            ));
        }
        if let Some(sid) = obj.get("surfaceId")
            && !sid.is_string()
        {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/surfaceId"),
                "callRendererFunction.surfaceId must be a string",
            ));
        }
        let Some(call_fn) = obj.get("callFunction").and_then(Value::as_object) else {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/callFunction"),
                "callRendererFunction.callFunction must be an object",
            ));
            return;
        };
        if !call_fn
            .get("catalogId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            errors.push(A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                format!("{op_ptr}/callFunction/catalogId"),
                "callRendererFunction.callFunction requires a non-empty string catalogId",
            ));
            return;
        }
        let opts = ValidateFunctionCallOptions {
            catalogs: &self.catalogs,
            surface_default_catalog_id: None,
            allow_unknown_elements: cfg.allow_unknown_elements,
            caller_role: CallerRole::Agent,
            surface_id: obj.get("surfaceId").and_then(Value::as_str),
        };
        validate_v1_function_call(call_fn, &format!("{op_ptr}/callFunction"), &opts, errors);
    }
}

/// Convenience one-shot wrapper around [`A2uiV1MessageValidator::validate_messages`].
pub fn validate_a2ui_messages(
    messages: &Value,
    catalogs: BTreeMap<String, RegisteredCatalog>,
    config: ValidationConfig,
) -> Result<(), Vec<A2uiMessageValidationError>> {
    A2uiV1MessageValidator::new(catalogs, config).validate_messages(messages, None)
}
