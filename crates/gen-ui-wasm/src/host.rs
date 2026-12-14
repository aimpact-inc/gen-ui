//! WebAssembly bindings for `gen-ui-host` targeting Node, Bun, and Cloudflare Workers (`workerd`).
//!
//! All Host semantic authority (catalog registration, schema-with-text evaluation, topology,
//! D3 Host-binding admission, presentations, Turn quotas, upgrade projection, report lifecycle,
//! citations, `filter_empty_container`, `HostItemRecord` v1, and `NumberComparator`) executes in
//! Rust; JS callbacks are bridged strictly through `js_sys::Function` with zero `eval`/`Function`.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

use gen_ui_host::admission::validator::PreparedSurfaces;
use gen_ui_host::{
    A2uiV1MessageValidator, AdmitHooks, AdmitOptions, AdmittedBindingRecord, AllowedCallers,
    BindingResolveResult, BlockStatus, CallerRole, CatalogPolicy, CheckTextInput, CheckTextResult,
    ComAimpactGenuiDeclaration, ComAimpactGenuiHostBoundDeclaration, ComponentChildRefs,
    ComponentInstance, DEFAULT_STANDARD_CATALOG_ID, EditResult, EvidenceNumber,
    EvidenceProjectionResult, HostBoundIdentity, HostItemConfig, HostSurfaceItem, ModelTextFormat,
    NumberCheckOptions, NumberCheckResult, NumberCheckScope, NumberComparator,
    NumberComparatorConfig, NumberExemptionInput, NumberScanOptions, NumberUnitExtension,
    ParsedText, Presentation, PresentationPolicy, PriorReportSurfaceState, PriorSurfaceState,
    ProjectSurfaceInput, RegisteredCatalog, ReportAdmitHooks, ReportAdmitOptions,
    ReportBindingRecord, ReportError, ReportErrorCode, RerunResult, RetryBeginInfo, RetryResult,
    SnapshotProjectionResult, SnapshotValidationResult, TopologyEntry, TurnQuotaTracker,
    ValidateComponentOptions, ValidateFunctionCallOptions, ValidationConfig,
    admit_model_submission, admit_report_submission, canonical_json, check_component_channel_rules,
    check_filter_empty_containers, check_host_bound_syntax, check_model_channel_members,
    check_payload_bytes_limit, check_presentation_components, check_surface_structural_limits,
    classify_component_kind, collect_component_text_fields, collect_mounted_component_ids,
    collect_reachable_component_ids, collect_template_reachable_ids, extract_component_child_refs,
    extract_component_children, find_nested_function_call, is_component_allowed_in_presentation,
    is_exact_data_binding_schema, is_exact_visible_when_schema, is_valid_uax31_identifier,
    parse_host_binding_path, parse_model_text, parse_ui_input_path, project_surface_for_renderer,
    register_catalog, register_v1_catalog, report_number_matches, snapshot_digest,
    validate_citations_and_evidence_numbers, validate_com_aimpact_genui_declaration,
    validate_common_type, validate_filter_declarations, validate_payload_depth_and_paths,
    validate_supported_schema_subset, validate_surface_topology, validate_v1_component,
    validate_v1_function_call, validate_value_against_schema,
    validate_value_against_schema_with_text,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::*;

// --- Thread-local handle stores (reentrancy-safe: never held across JS callbacks) ----------

#[derive(Default)]
struct HostStateStore {
    next_id: u32,
    catalogs: BTreeMap<u32, RegisteredCatalog>,
    validators: BTreeMap<u32, A2uiV1MessageValidator>,
    prepared: BTreeMap<u32, (u32, PreparedSurfaces)>,
    quotas: BTreeMap<u32, TurnQuotaTracker>,
    comparators: BTreeMap<u32, NumberComparator>,
    items: BTreeMap<u32, HostSurfaceItem>,
    retry_begins: BTreeMap<u32, RetryBeginInfo>,
}

impl HostStateStore {
    fn alloc_id(&mut self) -> u32 {
        self.next_id = self.next_id.wrapping_add(1).max(1);
        self.next_id
    }
}

thread_local! {
    static STORE: RefCell<HostStateStore> = RefCell::new(HostStateStore::default());
}

fn get_js_fn(obj: &JsValue, key: &str) -> Option<js_sys::Function> {
    if obj.is_null() || obj.is_undefined() {
        return None;
    }
    let val = js_sys::Reflect::get(obj, &JsValue::from_str(key)).ok()?;
    val.dyn_into::<js_sys::Function>().ok()
}

fn call_js_str1(f: &js_sys::Function, a: &str) -> Option<String> {
    f.call1(&JsValue::NULL, &JsValue::from_str(a))
        .ok()
        .and_then(|v| v.as_string())
}

fn call_js_str2(f: &js_sys::Function, a: &str, b: &str) -> Option<String> {
    f.call2(&JsValue::NULL, &JsValue::from_str(a), &JsValue::from_str(b))
        .ok()
        .and_then(|v| v.as_string())
}

fn call_js_str4(f: &js_sys::Function, a: &str, b: &str, c: &str, d: &str) -> Option<String> {
    let args = js_sys::Array::new();
    args.push(&JsValue::from_str(a));
    args.push(&JsValue::from_str(b));
    args.push(&JsValue::from_str(c));
    args.push(&JsValue::from_str(d));
    f.apply(&JsValue::NULL, &args)
        .ok()
        .and_then(|v| v.as_string())
}

fn parse_js_u64(v: f64) -> Option<u64> {
    if v.is_finite() && v >= 0.0 && v.fract() == 0.0 && v <= 9_007_199_254_740_991.0 {
        Some(v as u64)
    } else {
        None
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogSpecEntry {
    id: String,
    #[serde(default)]
    handle: Option<u32>,
    #[serde(default)]
    definition: Option<Value>,
    #[serde(default)]
    profile_enabled: Option<bool>,
}

fn resolve_catalogs_spec(spec_json: &str) -> Result<BTreeMap<String, RegisteredCatalog>, String> {
    let entries: Vec<CatalogSpecEntry> =
        serde_json::from_str(spec_json).map_err(|e| format!("Invalid catalogs spec JSON: {e}"))?;
    let mut map = BTreeMap::new();
    for entry in entries {
        if let Some(handle) = entry.handle {
            let found = STORE.with(|s| s.borrow().catalogs.get(&handle).cloned());
            if let Some(cat) = found {
                map.insert(entry.id, cat);
                continue;
            }
        }
        if let Some(def) = entry.definition {
            let reg = if entry.profile_enabled == Some(false) {
                register_v1_catalog(&def)
            } else {
                register_catalog(&def, entry.profile_enabled.unwrap_or(true))
            };
            if let Ok(cat) = reg {
                map.insert(entry.id, cat);
            }
        }
    }
    Ok(map)
}

fn serialize_registered_catalog(handle: u32, cat: &RegisteredCatalog) -> Value {
    let comps: Vec<Value> = cat
        .components
        .values()
        .map(|c| {
            let mut obj = Map::new();
            obj.insert("catalogId".into(), Value::String(c.catalog_id.clone()));
            obj.insert("name".into(), Value::String(c.name.clone()));
            obj.insert("schema".into(), c.schema.clone());
            if let Some(hb) = &c.host_bound {
                obj.insert(
                    "hostBound".into(),
                    serde_json::to_value(hb).unwrap_or(Value::Null),
                );
            }
            obj.insert(
                "textFormat".into(),
                serde_json::to_value(&c.text_format).unwrap_or(json!({})),
            );
            obj.insert("checkable".into(), Value::Bool(c.checkable));
            obj.insert(
                "childRefs".into(),
                serde_json::to_value(&c.child_refs).unwrap_or(json!({})),
            );
            if let Some(ap) = &c.allowed_parents {
                obj.insert("allowedParents".into(), json!(ap));
            }
            if let Some(ac) = &c.allowed_children {
                obj.insert("allowedChildren".into(), json!(ac));
            }
            Value::Object(obj)
        })
        .collect();

    let fns: Vec<Value> = cat
        .functions
        .values()
        .map(|f| {
            let callers = match f.allowed_callers {
                AllowedCallers::RendererOnly => "rendererOnly",
                AllowedCallers::AgentOnly => "agentOnly",
                AllowedCallers::RendererOrAgent => "rendererOrAgent",
            };
            json!({
                "catalogId": f.catalog_id,
                "name": f.name,
                "schema": f.schema,
                "returnType": f.return_type,
                "allowedCallers": callers,
                "requiresUserActivation": f.requires_user_activation,
            })
        })
        .collect();

    json!({
        "ok": true,
        "handle": handle,
        "catalog": {
            "catalogId": cat.catalog_id,
            "protocolVersion": cat.protocol_version,
            "components": comps,
            "functions": fns,
        }
    })
}

fn parse_validation_config(raw: Option<&str>) -> ValidationConfig {
    let Some(s) = raw.filter(|x| !x.is_empty()) else {
        return ValidationConfig::strict();
    };
    #[derive(Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct WireCfg {
        #[serde(default)]
        allow_orphan_components: bool,
        #[serde(default)]
        allow_dangling_references: bool,
        #[serde(default)]
        allow_missing_root: bool,
        #[serde(default)]
        allow_unknown_elements: bool,
    }
    serde_json::from_str::<WireCfg>(s)
        .map(|w| ValidationConfig {
            allow_orphan_components: w.allow_orphan_components,
            allow_dangling_references: w.allow_dangling_references,
            allow_missing_root: w.allow_missing_root,
            allow_unknown_elements: w.allow_unknown_elements,
        })
        .unwrap_or_else(|_| ValidationConfig::strict())
}

// --- Catalog registration ------------------------------------------------------------------

#[wasm_bindgen]
#[must_use]
pub fn host_register_v1_catalog(raw_json: &str) -> String {
    let raw: Value = match serde_json::from_str(raw_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": format!("Invalid JSON: {e}") }]
            })
            .to_string();
        }
    };
    match register_v1_catalog(&raw) {
        Ok(cat) => {
            let handle = STORE.with(|s| {
                let mut st = s.borrow_mut();
                let id = st.alloc_id();
                st.catalogs.insert(id, cat.clone());
                id
            });
            serialize_registered_catalog(handle, &cat).to_string()
        }
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_register_catalog(raw_json: &str, profile_enabled: bool) -> String {
    let raw: Value = match serde_json::from_str(raw_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": format!("Invalid JSON: {e}") }]
            })
            .to_string();
        }
    };
    match register_catalog(&raw, profile_enabled) {
        Ok(cat) => {
            let handle = STORE.with(|s| {
                let mut st = s.borrow_mut();
                let id = st.alloc_id();
                st.catalogs.insert(id, cat.clone());
                id
            });
            serialize_registered_catalog(handle, &cat).to_string()
        }
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

// --- Stateless Admission & Schema primitives -----------------------------------------------

#[wasm_bindgen]
#[must_use]
pub fn host_is_valid_uax31_identifier(name: &str, allow_leading_at: bool) -> bool {
    if name.is_empty() {
        return false;
    }
    let candidate = if allow_leading_at {
        name.strip_prefix('@').unwrap_or(name)
    } else {
        name
    };
    !candidate.is_empty() && is_valid_uax31_identifier(candidate)
}

#[wasm_bindgen]
#[must_use]
pub fn host_canonical_json(value_json: &str) -> String {
    match serde_json::from_str::<Value>(value_json) {
        Ok(v) => canonical_json(&v),
        Err(_) => "null".to_owned(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_snapshot_digest(value_json: &str) -> String {
    match serde_json::from_str::<Value>(value_json) {
        Ok(v) => snapshot_digest(&v),
        Err(_) => snapshot_digest(&Value::Null),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_payload_depth_and_paths(
    value_json: &str,
    start_depth: usize,
    base_pointer: &str,
    check_binding_paths: bool,
) -> String {
    let val: Value = match serde_json::from_str(value_json) {
        Ok(v) => v,
        Err(_) => return "null".to_owned(),
    };
    match validate_payload_depth_and_paths(&val, start_depth, base_pointer, check_binding_paths) {
        None => "null".to_owned(),
        Some(hit) => json!({
            "code": hit.code,
            "category": hit.category,
            "pointer": hit.pointer,
            "message": hit.message,
        })
        .to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_supported_schema_subset(
    schema_json: &str,
    catalog_json: &str,
    pointer: &str,
) -> String {
    let schema: Value = serde_json::from_str(schema_json).unwrap_or(Value::Null);
    let catalog: Value = serde_json::from_str(catalog_json).unwrap_or(json!({}));
    let mut errors = Vec::new();
    validate_supported_schema_subset(&schema, &catalog, pointer, &mut errors, 0, None);
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_value_against_schema(
    value_json: &str,
    schema_json: &str,
    catalog_json: Option<String>,
    pointer: &str,
    extra_keys_json: Option<String>,
    collect_text: bool,
) -> String {
    let value: Value = match serde_json::from_str(value_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "errors": [{ "code": "schema_invalid", "pointer": pointer, "message": format!("Invalid JSON: {e}") }],
                "textMatches": []
            })
            .to_string();
        }
    };
    let schema: Value = match serde_json::from_str(schema_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "errors": [{ "code": "schema_invalid", "pointer": pointer, "message": format!("Invalid schema JSON: {e}") }],
                "textMatches": []
            })
            .to_string();
        }
    };
    let catalog: Option<Value> = catalog_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let extra_keys: Option<BTreeSet<String>> = extra_keys_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .map(|v| v.into_iter().collect());

    if collect_text {
        let (errors, matches) = validate_value_against_schema_with_text(
            &value,
            &schema,
            catalog.as_ref(),
            pointer,
            extra_keys.as_ref(),
        );
        let tm: Vec<Value> = matches
            .into_iter()
            .map(|m| json!({ "pointer": m.pointer, "value": m.value, "kind": m.kind }))
            .collect();
        json!({ "errors": errors, "textMatches": tm }).to_string()
    } else {
        let errors = validate_value_against_schema(
            &value,
            &schema,
            catalog.as_ref(),
            pointer,
            extra_keys.as_ref(),
        );
        json!({ "errors": errors, "textMatches": [] }).to_string()
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_common_type(
    definition_name: &str,
    value_json: &str,
    catalog_json: Option<String>,
    pointer: &str,
) -> String {
    let value: Value = serde_json::from_str(value_json).unwrap_or(Value::Null);
    let catalog: Option<Value> = catalog_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let errors = validate_common_type(definition_name, &value, catalog.as_ref(), pointer);
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_extract_component_child_refs(
    schema_json: &str,
    catalog_json: Option<String>,
) -> String {
    let schema: Value = serde_json::from_str(schema_json).unwrap_or(Value::Null);
    let catalog: Option<Value> = catalog_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let refs = extract_component_child_refs(&schema, catalog.as_ref());
    serde_json::to_string(&refs).unwrap_or_else(|_| "{}".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_extract_component_children(
    comp_json: &str,
    child_refs_json: &str,
    comp_pointer: &str,
) -> String {
    let comp: ComponentInstance = serde_json::from_str(comp_json).unwrap_or_default();
    let child_refs: ComponentChildRefs = serde_json::from_str(child_refs_json).unwrap_or_default();
    let out: Vec<Value> = extract_component_children(&comp, &child_refs, comp_pointer)
        .into_iter()
        .map(|r| {
            let mut m = Map::new();
            m.insert("childId".into(), Value::String(r.child_id));
            m.insert("pointer".into(), Value::String(r.pointer));
            m.insert("fieldPath".into(), Value::String(r.field_path));
            m.insert("viaTemplate".into(), Value::Bool(r.via_template));
            if let Some(tp) = r.template_path {
                m.insert("templatePath".into(), Value::String(tp));
            }
            if let Some(tpp) = r.template_path_pointer {
                m.insert("templatePathPointer".into(), Value::String(tpp));
            }
            Value::Object(m)
        })
        .collect();
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireTopologyEntry {
    id: String,
    comp: ComponentInstance,
    pointer: String,
    #[serde(default)]
    catalog_handle: Option<u32>,
    #[serde(default)]
    component_name: Option<String>,
}

fn build_topology_map(entries_json: &str) -> BTreeMap<String, TopologyEntry> {
    let entries: Vec<WireTopologyEntry> = serde_json::from_str(entries_json).unwrap_or_default();
    let mut map = BTreeMap::new();
    for e in entries {
        let def = match (e.catalog_handle, e.component_name.as_deref()) {
            (Some(h), Some(cname)) => STORE.with(|s| {
                s.borrow()
                    .catalogs
                    .get(&h)
                    .and_then(|c| c.components.get(cname))
                    .cloned()
            }),
            _ => None,
        };
        map.insert(
            e.id,
            TopologyEntry {
                comp: e.comp,
                pointer: e.pointer,
                def,
            },
        );
    }
    map
}

#[wasm_bindgen]
#[must_use]
pub fn host_collect_reachable_component_ids(
    entries_json: &str,
    start_id: &str,
    exclude_fields_json: Option<String>,
) -> String {
    let map = build_topology_map(entries_json);
    let excl: Option<BTreeSet<String>> = exclude_fields_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .map(|v| v.into_iter().collect());
    let ids: Vec<String> = collect_reachable_component_ids(&map, start_id, excl.as_ref())
        .into_iter()
        .collect();
    serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_collect_template_reachable_ids(entries_json: &str) -> String {
    let map = build_topology_map(entries_json);
    let ids: Vec<String> = collect_template_reachable_ids(&map).into_iter().collect();
    serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_surface_topology(
    entries_json: &str,
    config_json: Option<String>,
    surface_id: Option<String>,
    root_pointer: &str,
) -> String {
    let map = build_topology_map(entries_json);
    let cfg = parse_validation_config(config_json.as_deref());
    let errors = validate_surface_topology(&map, cfg, surface_id.as_deref(), root_pointer);
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_v1_function_call(call_json: &str, pointer: &str, opts_json: &str) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WireOpts {
        catalogs: Value,
        #[serde(default)]
        surface_default_catalog_id: Option<String>,
        #[serde(default)]
        allow_unknown_elements: bool,
        caller_role: String,
        #[serde(default)]
        surface_id: Option<String>,
    }
    let call: Map<String, Value> = serde_json::from_str(call_json).unwrap_or_default();
    let opts: WireOpts = match serde_json::from_str(opts_json) {
        Ok(o) => o,
        Err(_) => return "[]".to_owned(),
    };
    let catalogs = resolve_catalogs_spec(&opts.catalogs.to_string()).unwrap_or_default();
    let caller_role = if opts.caller_role == "agent" {
        CallerRole::Agent
    } else {
        CallerRole::Renderer
    };
    let mut errors = Vec::new();
    validate_v1_function_call(
        &call,
        pointer,
        &ValidateFunctionCallOptions {
            catalogs: &catalogs,
            surface_default_catalog_id: opts.surface_default_catalog_id.as_deref(),
            allow_unknown_elements: opts.allow_unknown_elements,
            caller_role,
            surface_id: opts.surface_id.as_deref(),
        },
        &mut errors,
    );
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_v1_component(comp_json: &str, opts_json: &str) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WireOpts {
        catalogs: Value,
        #[serde(default)]
        surface_default_catalog_id: Option<String>,
        #[serde(default)]
        config: Option<Value>,
        #[serde(default)]
        surface_id: Option<String>,
        #[serde(default)]
        pointer: Option<String>,
        #[serde(default)]
        collect_text: bool,
    }
    let raw_comp: Value = serde_json::from_str(comp_json).unwrap_or(Value::Null);
    let opts: WireOpts = match serde_json::from_str(opts_json) {
        Ok(o) => o,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "category": "ValidationError", "code": "schema_invalid", "pointer": "", "message": e.to_string() }]
            })
            .to_string();
        }
    };
    let catalogs = resolve_catalogs_spec(&opts.catalogs.to_string()).unwrap_or_default();
    let cfg = parse_validation_config(opts.config.as_ref().map(Value::to_string).as_deref());
    let ptr = opts.pointer.as_deref().unwrap_or("");
    let res = validate_v1_component(
        &raw_comp,
        &ValidateComponentOptions {
            catalogs: &catalogs,
            surface_default_catalog_id: opts.surface_default_catalog_id.as_deref(),
            config: cfg,
            surface_id: opts.surface_id.as_deref(),
            pointer: ptr,
            collect_text: opts.collect_text,
        },
    );
    match res {
        Ok(ok) => {
            let tm: Option<Vec<Value>> = ok.text_matches.map(|ms| {
                ms.into_iter()
                    .map(|m| json!({ "pointer": m.pointer, "value": m.value, "kind": m.kind }))
                    .collect()
            });
            json!({
                "ok": true,
                "component": ok.component,
                "catalogId": ok.catalog_id,
                "hasDef": ok.def.is_some(),
                "textMatches": tm,
            })
            .to_string()
        }
        Err(fail) => {
            let tm: Option<Vec<Value>> = fail.text_matches.map(|ms| {
                ms.into_iter()
                    .map(|m| json!({ "pointer": m.pointer, "value": m.value, "kind": m.kind }))
                    .collect()
            });
            json!({
                "ok": false,
                "errors": fail.errors,
                "textMatches": tm,
            })
            .to_string()
        }
    }
}

// --- Stateful A2uiV1MessageValidator (handle-based) ----------------------------------------

#[wasm_bindgen]
#[must_use]
pub fn host_validator_create(
    catalogs_spec_json: &str,
    default_config_json: Option<String>,
) -> u32 {
    let catalogs = resolve_catalogs_spec(catalogs_spec_json).unwrap_or_default();
    let cfg = parse_validation_config(default_config_json.as_deref());
    let v = A2uiV1MessageValidator::new(catalogs, cfg);
    STORE.with(|s| {
        let mut st = s.borrow_mut();
        let id = st.alloc_id();
        st.validators.insert(id, v);
        id
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_validator_has_surface(handle: u32, surface_id: &str) -> bool {
    STORE.with(|s| {
        s.borrow()
            .validators
            .get(&handle)
            .is_some_and(|v| v.has_surface(surface_id))
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_validator_surface_component_ids(handle: u32, surface_id: &str) -> String {
    let ids = STORE.with(|s| {
        s.borrow()
            .validators
            .get(&handle)
            .map(|v| v.get_surface_component_ids(surface_id))
            .unwrap_or_default()
    });
    serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_validator_prepare_messages(
    handle: u32,
    messages_json: &str,
    call_config_json: Option<String>,
) -> String {
    let messages: Value = match serde_json::from_str(messages_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "category": "ValidationError", "code": "schema_invalid", "pointer": "", "message": format!("Invalid JSON: {e}") }]
            })
            .to_string();
        }
    };
    let call_cfg = call_config_json
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| parse_validation_config(Some(s)));
    let res = STORE.with(|s| {
        let st = s.borrow();
        let Some(v) = st.validators.get(&handle) else {
            return Err(vec![]);
        };
        v.prepare_messages(&messages, call_cfg)
    });
    match res {
        Ok(prepared) => {
            let prep_id = STORE.with(|s| {
                let mut st = s.borrow_mut();
                let id = st.alloc_id();
                st.prepared.insert(id, (handle, prepared));
                id
            });
            json!({ "ok": true, "prepareId": prep_id }).to_string()
        }
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

#[wasm_bindgen]
pub fn host_validator_commit_prepared(prepare_id: u32) {
    STORE.with(|s| {
        let mut st = s.borrow_mut();
        if let Some((v_handle, prepared)) = st.prepared.remove(&prepare_id)
            && let Some(v) = st.validators.get_mut(&v_handle)
        {
            v.commit(prepared);
        }
    });
}

#[wasm_bindgen]
pub fn host_validator_discard_prepared(prepare_id: u32) {
    STORE.with(|s| {
        s.borrow_mut().prepared.remove(&prepare_id);
    });
}

#[wasm_bindgen]
#[must_use]
pub fn host_validator_validate_messages(
    handle: u32,
    messages_json: &str,
    call_config_json: Option<String>,
) -> String {
    let messages: Value = match serde_json::from_str(messages_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "category": "ValidationError", "code": "schema_invalid", "pointer": "", "message": format!("Invalid JSON: {e}") }]
            })
            .to_string();
        }
    };
    let call_cfg = call_config_json
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| parse_validation_config(Some(s)));
    let res = STORE.with(|s| {
        let mut st = s.borrow_mut();
        let Some(v) = st.validators.get_mut(&handle) else {
            return Err(vec![]);
        };
        v.validate_messages(&messages, call_cfg)
    });
    match res {
        Ok(()) => json!({ "ok": true }).to_string(),
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

// --- Host-binding profile (D3) -------------------------------------------------------------

#[wasm_bindgen]
#[must_use]
pub fn host_validate_com_aimpact_genui_declaration(raw_json: &str, pointer: &str) -> String {
    let raw: Value = serde_json::from_str(raw_json).unwrap_or(Value::Null);
    match validate_com_aimpact_genui_declaration(&raw, pointer) {
        Ok(ComAimpactGenuiDeclaration::HostBound(hb)) => {
            json!({ "ok": true, "declaration": hb }).to_string()
        }
        Ok(ComAimpactGenuiDeclaration::TextFormatOnly(tf)) => {
            json!({ "ok": true, "declaration": { "textFormat": tf } }).to_string()
        }
        Err(err) => json!({ "ok": false, "error": err }).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_is_exact_data_binding_schema(schema_json: &str, catalog_json: &str) -> bool {
    let schema: Value = serde_json::from_str(schema_json).unwrap_or(Value::Null);
    let catalog: Value = serde_json::from_str(catalog_json).unwrap_or(json!({}));
    is_exact_data_binding_schema(&schema, &catalog)
}

#[wasm_bindgen]
#[must_use]
pub fn host_is_exact_visible_when_schema(schema_json: &str, catalog_json: &str) -> bool {
    let schema: Value = serde_json::from_str(schema_json).unwrap_or(Value::Null);
    let catalog: Value = serde_json::from_str(catalog_json).unwrap_or(json!({}));
    is_exact_visible_when_schema(&schema, &catalog)
}

#[wasm_bindgen]
#[must_use]
pub fn host_check_model_channel_members(payload_json: &str, policy_json: Option<String>) -> String {
    let payload: Value = serde_json::from_str(payload_json).unwrap_or(Value::Null);
    let policy: Option<CatalogPolicy> = policy_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let errors = check_model_channel_members(&payload, policy.as_ref());
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_parse_ui_input_path(path: &str) -> String {
    match parse_ui_input_path(path) {
        Ok(()) => json!({ "ok": true }).to_string(),
        Err((code, reason)) => json!({ "ok": false, "code": code, "reason": reason }).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_parse_host_binding_path(path: &str) -> String {
    match parse_host_binding_path(path) {
        Ok(name) => json!({ "ok": true, "name": name }).to_string(),
        Err(reason) => json!({ "ok": false, "reason": reason }).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_check_host_bound_syntax(
    comp_json: &str,
    host_bound_json: &str,
    comp_ptr: &str,
) -> String {
    let comp: ComponentInstance = serde_json::from_str(comp_json).unwrap_or_default();
    let hb: ComAimpactGenuiHostBoundDeclaration = match serde_json::from_str(host_bound_json) {
        Ok(h) => h,
        Err(_) => return "[]".to_owned(),
    };
    let mut errors = Vec::new();
    check_host_bound_syntax(&comp, &hb, comp_ptr, &mut errors);
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_check_component_channel_rules(
    comp_json: &str,
    catalog_handle: Option<u32>,
    comp_name: Option<String>,
    comp_ptr: &str,
    policy_json: Option<String>,
    profile_enabled: bool,
) -> String {
    let comp: ComponentInstance = serde_json::from_str(comp_json).unwrap_or_default();
    let policy: Option<CatalogPolicy> = policy_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let cat_opt = catalog_handle
        .and_then(|h| STORE.with(|s| s.borrow().catalogs.get(&h).cloned()));
    let def_opt = cat_opt
        .as_ref()
        .and_then(|c| comp_name.as_deref().and_then(|n| c.components.get(n)));
    let mut errors = Vec::new();
    check_component_channel_rules(
        &comp,
        def_opt,
        cat_opt.as_ref().map(|c| &c.definition),
        comp_ptr,
        policy.as_ref(),
        profile_enabled,
        &mut errors,
    );
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_find_nested_function_call(value_json: &str, pointer: &str) -> Option<String> {
    let val: Value = serde_json::from_str(value_json).ok()?;
    find_nested_function_call(&val, pointer)
}

#[wasm_bindgen]
#[must_use]
pub fn host_collect_component_text_fields(
    comp_json: &str,
    catalog_handle: u32,
    comp_name: &str,
    comp_ptr: &str,
) -> String {
    let comp: ComponentInstance = serde_json::from_str(comp_json).unwrap_or_default();
    let Some(cat) = STORE.with(|s| s.borrow().catalogs.get(&catalog_handle).cloned()) else {
        return "[]".to_owned();
    };
    let Some(def) = cat.components.get(comp_name) else {
        return "[]".to_owned();
    };
    let fields: Vec<Value> =
        collect_component_text_fields(&comp, def, &cat.definition, comp_ptr)
            .into_iter()
            .map(|f| {
                json!({
                    "pointer": f.pointer,
                    "propName": f.prop_name,
                    "value": f.value,
                    "isMarkdownSubset": f.is_markdown_subset,
                })
            })
            .collect();
    serde_json::to_string(&fields).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_parse_model_text(text: &str, format: &str) -> String {
    let fmt = if format == "markdown-subset" {
        ModelTextFormat::MarkdownSubset
    } else {
        ModelTextFormat::Plain
    };
    match parse_model_text(text, fmt) {
        ParsedText::Ok {
            document,
            plain_text,
        } => json!({ "ok": true, "document": document, "plainText": plain_text }).to_string(),
        ParsedText::Err(err) => {
            json!({ "ok": false, "code": err.code, "offset": err.offset, "message": err.message })
                .to_string()
        }
    }
}

// --- Callback-bridged `admit_model_submission` ---------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePriorSurface {
    components: Vec<ComponentInstance>,
    bindings: BTreeMap<String, AdmittedBindingRecord>,
    host_bound_identities: BTreeMap<String, HostBoundIdentity>,
    retired_host_bound_ids: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireAdmitModelOpts {
    default_catalog_id: String,
    catalogs: Value,
    presentation: Presentation,
    profile_enabled: bool,
    #[serde(default)]
    policy: Option<CatalogPolicy>,
    #[serde(default)]
    trusted_sources: Option<BTreeSet<String>>,
    #[serde(default)]
    validator_keys: Option<BTreeSet<String>>,
    #[serde(default)]
    prior: Option<WirePriorSurface>,
    #[serde(default)]
    validation_config: Option<Value>,
}

fn parse_resolve_result(raw: Option<String>) -> BindingResolveResult {
    let Some(s) = raw else {
        return BindingResolveResult::Err {
            reason: Some("Resolver returned invalid result".to_owned()),
        };
    };
    let v: Value = match serde_json::from_str(&s) {
        Ok(v) => v,
        Err(_) => {
            return BindingResolveResult::Err {
                reason: Some("Resolver returned non-JSON result".to_owned()),
            };
        }
    };
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        BindingResolveResult::Ok {
            snapshot_root: v.get("snapshotRoot").cloned().unwrap_or(Value::Null),
            source_id: v
                .get("sourceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        }
    } else {
        BindingResolveResult::Err {
            reason: v.get("reason").and_then(Value::as_str).map(str::to_owned),
        }
    }
}

fn parse_snapshot_val_result(raw: Option<String>) -> SnapshotValidationResult {
    let Some(s) = raw else {
        return SnapshotValidationResult::Err {
            error: Some("Snapshot validator returned invalid result".to_owned()),
        };
    };
    let v: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        SnapshotValidationResult::Ok
    } else {
        SnapshotValidationResult::Err {
            error: v.get("error").and_then(Value::as_str).map(str::to_owned),
        }
    }
}

fn parse_snapshot_proj_result(raw: Option<String>) -> SnapshotProjectionResult {
    let Some(s) = raw else {
        return SnapshotProjectionResult::Err {
            error: "Snapshot projection returned invalid result".to_owned(),
        };
    };
    let v: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        SnapshotProjectionResult::Ok {
            value: v.get("value").cloned().unwrap_or(Value::Null),
        }
    } else {
        SnapshotProjectionResult::Err {
            error: v
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Snapshot projection failed")
                .to_owned(),
        }
    }
}

fn parse_check_text_result(raw: Option<String>) -> CheckTextResult {
    let Some(s) = raw else {
        return CheckTextResult::Err {
            reason: "checkText returned invalid result".to_owned(),
        };
    };
    let v: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        CheckTextResult::Ok
    } else {
        CheckTextResult::Err {
            reason: v
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("Text rejected")
                .to_owned(),
        }
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_admit_model_submission(
    submission_json: &str,
    opts_json: &str,
    callbacks: JsValue,
) -> String {
    let submission: Value = match serde_json::from_str(submission_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": format!("Invalid submission JSON: {e}") }]
            })
            .to_string();
        }
    };
    let opts: WireAdmitModelOpts = match serde_json::from_str(opts_json) {
        Ok(o) => o,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": format!("Invalid options JSON: {e}") }]
            })
            .to_string();
        }
    };
    let catalogs = resolve_catalogs_spec(&opts.catalogs.to_string()).unwrap_or_default();
    let prior = opts.prior.map(|p| PriorSurfaceState {
        components: p.components,
        bindings: p.bindings,
        host_bound_identities: p.host_bound_identities,
        retired_host_bound_ids: p.retired_host_bound_ids,
    });
    let val_cfg =
        parse_validation_config(opts.validation_config.as_ref().map(Value::to_string).as_deref());

    let resolver_fn = get_js_fn(&callbacks, "resolver");
    let validate_fn = get_js_fn(&callbacks, "validateSnapshot");
    let project_fn = get_js_fn(&callbacks, "projectSnapshot");
    let before_fn = get_js_fn(&callbacks, "onBeforeTextCheck");
    let check_text_fn = get_js_fn(&callbacks, "checkText");

    let mut resolver_closure = |entry: &Value, name: &str| {
        let f = resolver_fn.as_ref().unwrap();
        parse_resolve_result(call_js_str2(f, &entry.to_string(), name))
    };
    let mut validate_closure = |key: &str, val: &Value| {
        let f = validate_fn.as_ref().unwrap();
        parse_snapshot_val_result(call_js_str2(f, key, &val.to_string()))
    };
    let val_keys = opts.validator_keys.clone();
    let has_val_closure = |key: &str| val_keys.as_ref().is_some_and(|s| s.contains(key));
    let mut project_closure = |val: &Value| {
        let f = project_fn.as_ref().unwrap();
        parse_snapshot_proj_result(call_js_str1(f, &val.to_string()))
    };
    let mut before_closure = |comps: &[ComponentInstance],
                              bindings: &BTreeMap<String, AdmittedBindingRecord>,
                              hb: &BTreeMap<String, HostBoundIdentity>| {
        let f = before_fn.as_ref().unwrap();
        let payload = json!({
            "components": comps,
            "bindings": bindings,
            "hostBoundByComponentId": hb,
        })
        .to_string();
        call_js_str1(f, &payload).is_some_and(|s| s == "true")
    };
    let mut check_text_closure = |input: &CheckTextInput| {
        let f = check_text_fn.as_ref().unwrap();
        let payload = serde_json::to_string(input).unwrap_or_default();
        parse_check_text_result(call_js_str1(f, &payload))
    };

    let mut hooks = AdmitHooks {
        resolver: resolver_fn
            .as_ref()
            .map(|_| &mut resolver_closure as &mut dyn FnMut(&Value, &str) -> BindingResolveResult),
        validate_snapshot: validate_fn
            .as_ref()
            .map(|_| &mut validate_closure as &mut dyn FnMut(&str, &Value) -> SnapshotValidationResult),
        has_snapshot_validator: opts
            .validator_keys
            .as_ref()
            .map(|_| &has_val_closure as &dyn Fn(&str) -> bool),
        project_snapshot: project_fn
            .as_ref()
            .map(|_| &mut project_closure as &mut dyn FnMut(&Value) -> SnapshotProjectionResult),
        on_before_text_check: before_fn.as_ref().map(|_| {
            &mut before_closure
                as &mut dyn FnMut(
                    &[ComponentInstance],
                    &BTreeMap<String, AdmittedBindingRecord>,
                    &BTreeMap<String, HostBoundIdentity>,
                ) -> bool
        }),
        check_text: check_text_fn
            .as_ref()
            .map(|_| &mut check_text_closure as &mut dyn FnMut(&CheckTextInput) -> CheckTextResult),
    };

    match admit_model_submission(
        &submission,
        &AdmitOptions {
            default_catalog_id: &opts.default_catalog_id,
            catalogs: &catalogs,
            presentation: opts.presentation,
            profile_enabled: opts.profile_enabled,
            policy: opts.policy.as_ref(),
            trusted_sources: opts.trusted_sources.as_ref(),
            prior: prior.as_ref(),
            validation_config: val_cfg,
        },
        &mut hooks,
    ) {
        Ok(ok) => json!({
            "ok": true,
            "components": ok.components,
            "bindings": ok.bindings,
            "hostBoundByComponentId": ok.host_bound_by_component_id,
        })
        .to_string(),
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

// --- Presentation & TurnQuotaTracker -------------------------------------------------------

#[wasm_bindgen]
#[must_use]
pub fn host_classify_component_kind(
    catalogs_spec_json: &str,
    catalog_id: &str,
    component_name: &str,
) -> Option<String> {
    let catalogs = resolve_catalogs_spec(catalogs_spec_json).ok()?;
    classify_component_kind(&catalogs, catalog_id, component_name).map(|k| match k {
        gen_ui_host::ComponentKindClass::HostBound => "host_bound".to_owned(),
        gen_ui_host::ComponentKindClass::ModelFilled => "model_filled".to_owned(),
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_presentation_policy(policy_json: &str) -> String {
    let policy: PresentationPolicy = match serde_json::from_str(policy_json) {
        Ok(p) => p,
        Err(e) => return json!({ "ok": false, "error": e.to_string() }).to_string(),
    };
    match policy.validate() {
        Ok(()) => json!({ "ok": true }).to_string(),
        Err(error) => json!({ "ok": false, "error": error }).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_is_component_allowed_in_presentation(
    catalogs_spec_json: &str,
    catalog_id: &str,
    component_name: &str,
    policy_json: &str,
) -> bool {
    let Ok(catalogs) = resolve_catalogs_spec(catalogs_spec_json) else {
        return false;
    };
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return false;
    };
    let Some(def) = catalogs
        .get(catalog_id)
        .and_then(|c| c.components.get(component_name))
    else {
        return false;
    };
    is_component_allowed_in_presentation(catalog_id, def, &policy)
}

#[wasm_bindgen]
#[must_use]
pub fn host_check_presentation_components(
    components_json: &str,
    catalogs_spec_json: &str,
    default_catalog_id: &str,
    policy_json: &str,
) -> String {
    let components: Vec<ComponentInstance> = serde_json::from_str(components_json).unwrap_or_default();
    let catalogs = resolve_catalogs_spec(catalogs_spec_json).unwrap_or_default();
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return "[]".to_owned();
    };
    let errors = check_presentation_components(&components, &catalogs, default_catalog_id, &policy);
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_check_surface_structural_limits(
    components_json: &str,
    catalogs_spec_json: &str,
    default_catalog_id: &str,
    policy_json: &str,
) -> String {
    let components: Vec<ComponentInstance> = serde_json::from_str(components_json).unwrap_or_default();
    let catalogs = resolve_catalogs_spec(catalogs_spec_json).unwrap_or_default();
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return "[]".to_owned();
    };
    let errors =
        check_surface_structural_limits(&components, &catalogs, default_catalog_id, &policy);
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_check_payload_bytes_limit(
    payload_json: &str,
    policy_json: &str,
    pointer: &str,
) -> String {
    let payload: Value = serde_json::from_str(payload_json).unwrap_or(Value::Null);
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return "null".to_owned();
    };
    match check_payload_bytes_limit(&payload, &policy, pointer) {
        None => "null".to_owned(),
        Some(err) => serde_json::to_string(&err).unwrap_or_else(|_| "null".to_owned()),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_quota_create(turn_id: &str) -> u32 {
    STORE.with(|s| {
        let mut st = s.borrow_mut();
        let id = st.alloc_id();
        st.quotas.insert(id, TurnQuotaTracker::new(turn_id));
        id
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_quota_turn_id(handle: u32) -> String {
    STORE.with(|s| {
        s.borrow()
            .quotas
            .get(&handle)
            .map(|q| q.turn_id().to_owned())
            .unwrap_or_default()
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_quota_usage(handle: u32, presentation: &str) -> String {
    let p = if presentation == "report" {
        Presentation::Report
    } else {
        Presentation::Card
    };
    let usage = STORE.with(|s| {
        s.borrow()
            .quotas
            .get(&handle)
            .map(|q| q.usage(p))
            .unwrap_or_default()
    });
    serde_json::to_string(&usage).unwrap_or_else(|_| "{}".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_quota_check_create(handle: u32, policy_json: &str, new_binding_count: usize) -> String {
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return "null".to_owned();
    };
    let res = STORE.with(|s| {
        s.borrow()
            .quotas
            .get(&handle)
            .and_then(|q| q.check_create(&policy, new_binding_count))
    });
    match res {
        None => "null".to_owned(),
        Some(err) => serde_json::to_string(&err).unwrap_or_else(|_| "null".to_owned()),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_quota_check_edit(handle: u32, policy_json: &str, new_binding_count: usize) -> String {
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return "null".to_owned();
    };
    let res = STORE.with(|s| {
        s.borrow()
            .quotas
            .get(&handle)
            .and_then(|q| q.check_edit(&policy, new_binding_count))
    });
    match res {
        None => "null".to_owned(),
        Some(err) => serde_json::to_string(&err).unwrap_or_else(|_| "null".to_owned()),
    }
}

#[wasm_bindgen]
pub fn host_quota_record_create(handle: u32, presentation: &str, new_binding_count: usize) {
    let p = if presentation == "report" {
        Presentation::Report
    } else {
        Presentation::Card
    };
    STORE.with(|s| {
        if let Some(q) = s.borrow_mut().quotas.get_mut(&handle) {
            q.record_create(p, new_binding_count);
        }
    });
}

#[wasm_bindgen]
pub fn host_quota_record_edit(handle: u32, presentation: &str, new_binding_count: usize) {
    let p = if presentation == "report" {
        Presentation::Report
    } else {
        Presentation::Card
    };
    STORE.with(|s| {
        if let Some(q) = s.borrow_mut().quotas.get_mut(&handle) {
            q.record_edit(p, new_binding_count);
        }
    });
}

// --- Upgrade projection --------------------------------------------------------------------

#[wasm_bindgen]
#[must_use]
pub fn host_project_surface_for_renderer(
    input_json: &str,
    supported_catalog_ids_json: &str,
) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WireInput {
        item_id: String,
        rev: u64,
        default_catalog_id: String,
        #[serde(default)]
        standard_catalog_id: Option<String>,
        components: Vec<ComponentInstance>,
        bindings: BTreeMap<String, Value>,
        host_bound_by_component_id: BTreeMap<String, HostBoundIdentity>,
        status_by_component_id: BTreeMap<String, BlockStatus>,
        ui_initial: Value,
        #[serde(default)]
        catalogs: Option<Value>,
        #[serde(default)]
        layout_components: Option<BTreeSet<String>>,
    }
    let Ok(inp) = serde_json::from_str::<WireInput>(input_json) else {
        return "null".to_owned();
    };
    let supported: BTreeSet<String> =
        serde_json::from_str(supported_catalog_ids_json).unwrap_or_default();
    let catalogs = inp
        .catalogs
        .and_then(|v| resolve_catalogs_spec(&v.to_string()).ok());
    let envelope = project_surface_for_renderer(
        &ProjectSurfaceInput {
            item_id: &inp.item_id,
            rev: inp.rev,
            default_catalog_id: &inp.default_catalog_id,
            standard_catalog_id: inp.standard_catalog_id.as_deref(),
            components: &inp.components,
            bindings: &inp.bindings,
            host_bound_by_component_id: &inp.host_bound_by_component_id,
            status_by_component_id: &inp.status_by_component_id,
            ui_initial: &inp.ui_initial,
            catalogs: catalogs.as_ref(),
            layout_components: inp.layout_components.as_ref(),
        },
        &supported,
    );
    serde_json::to_string(&envelope).unwrap_or_else(|_| "null".to_owned())
}

// --- Report: NumberComparator, Filter/Select, Citations, Admission, HostSurfaceItem --------

#[wasm_bindgen]
#[must_use]
pub fn host_report_number_matches(token_json: &str, evidence_json: &str) -> bool {
    let Ok(token) = serde_json::from_str(token_json) else {
        return false;
    };
    let Ok(evidence) = serde_json::from_str(evidence_json) else {
        return false;
    };
    report_number_matches(&token, &evidence)
}

#[wasm_bindgen]
#[must_use]
pub fn host_number_comparator_create(extra_units_json: Option<String>) -> u32 {
    let extra_units: Vec<NumberUnitExtension> = extra_units_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let cmp = NumberComparator::new(&NumberComparatorConfig { extra_units });
    STORE.with(|s| {
        let mut st = s.borrow_mut();
        let id = st.alloc_id();
        st.comparators.insert(id, cmp);
        id
    })
}

fn serialize_token(t: &gen_ui_host::ReportNumberToken) -> Value {
    let val = if t.value.is_nan() {
        Value::Null
    } else {
        json!(t.value)
    };
    json!({
        "text": t.text,
        "value": val,
        "isNaN": t.value.is_nan(),
        "decimals": t.decimals,
        "signed": t.signed,
        "unit": t.unit,
        "scale": t.scale,
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_number_comparator_extract(
    handle: u32,
    text: &str,
    cited: bool,
    callbacks: JsValue,
) -> String {
    let Some(cmp) = STORE.with(|s| s.borrow().comparators.get(&handle).cloned()) else {
        return "[]".to_owned();
    };
    let scrub_fn = get_js_fn(&callbacks, "extraScrubber");
    let exempt_fn = get_js_fn(&callbacks, "isExempt");

    let mut scrub_closure = |s: &str| {
        let f = scrub_fn.as_ref().unwrap();
        call_js_str1(f, s).unwrap_or_else(|| s.to_owned())
    };
    let mut exempt_closure = |inp: &NumberExemptionInput| {
        let f = exempt_fn.as_ref().unwrap();
        let payload = serde_json::to_string(inp).unwrap_or_default();
        call_js_str1(f, &payload).is_some_and(|r| r == "true")
    };

    let mut opts = NumberScanOptions {
        cited,
        extra_scrubber: scrub_fn
            .as_ref()
            .map(|_| &mut scrub_closure as &mut dyn FnMut(&str) -> String),
        is_exempt: exempt_fn
            .as_ref()
            .map(|_| &mut exempt_closure as &mut dyn FnMut(&NumberExemptionInput) -> bool),
    };
    let tokens: Vec<Value> = cmp
        .extract_numbers(text, &mut opts)
        .iter()
        .map(serialize_token)
        .collect();
    serde_json::to_string(&tokens).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_number_comparator_find_unsupported(
    handle: u32,
    text: &str,
    evidence_json: &str,
    cited: bool,
    callbacks: JsValue,
) -> String {
    let Some(cmp) = STORE.with(|s| s.borrow().comparators.get(&handle).cloned()) else {
        return "null".to_owned();
    };
    let evidence: Vec<EvidenceNumber> = serde_json::from_str(evidence_json).unwrap_or_default();
    let scrub_fn = get_js_fn(&callbacks, "extraScrubber");
    let exempt_fn = get_js_fn(&callbacks, "isExempt");

    let mut scrub_closure = |s: &str| {
        let f = scrub_fn.as_ref().unwrap();
        call_js_str1(f, s).unwrap_or_else(|| s.to_owned())
    };
    let mut exempt_closure = |inp: &NumberExemptionInput| {
        let f = exempt_fn.as_ref().unwrap();
        let payload = serde_json::to_string(inp).unwrap_or_default();
        call_js_str1(f, &payload).is_some_and(|r| r == "true")
    };

    let mut opts = NumberCheckOptions {
        evidence: &evidence,
        cited,
        extra_scrubber: scrub_fn
            .as_ref()
            .map(|_| &mut scrub_closure as &mut dyn FnMut(&str) -> String),
        is_exempt: exempt_fn
            .as_ref()
            .map(|_| &mut exempt_closure as &mut dyn FnMut(&NumberExemptionInput) -> bool),
    };
    match cmp.find_unsupported_number(text, &mut opts) {
        None => "null".to_owned(),
        Some(t) => serialize_token(&t).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_collect_mounted_component_ids(
    components_json: &str,
    catalogs_spec_json: &str,
    default_catalog_id: &str,
) -> String {
    let components: Vec<ComponentInstance> = serde_json::from_str(components_json).unwrap_or_default();
    let catalogs = resolve_catalogs_spec(catalogs_spec_json).unwrap_or_default();
    let ids: Vec<String> = collect_mounted_component_ids(&components, &catalogs, default_catalog_id)
        .into_iter()
        .collect();
    serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_filter_declarations(
    components_json: &str,
    mounted_ids_json: &str,
    catalogs_spec_json: &str,
    default_catalog_id: &str,
    policy_json: &str,
) -> String {
    let components: Vec<ComponentInstance> = serde_json::from_str(components_json).unwrap_or_default();
    let mounted_ids: BTreeSet<String> = serde_json::from_str(mounted_ids_json).unwrap_or_default();
    let catalogs = resolve_catalogs_spec(catalogs_spec_json).unwrap_or_default();
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return "[]".to_owned();
    };
    let errors = validate_filter_declarations(
        &components,
        &mounted_ids,
        &catalogs,
        default_catalog_id,
        &policy,
    );
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_check_filter_empty_containers(
    components_json: &str,
    catalogs_spec_json: &str,
    default_catalog_id: &str,
    policy_json: &str,
) -> String {
    let components: Vec<ComponentInstance> = serde_json::from_str(components_json).unwrap_or_default();
    let catalogs = resolve_catalogs_spec(catalogs_spec_json).unwrap_or_default();
    let Ok(policy) = serde_json::from_str::<PresentationPolicy>(policy_json) else {
        return "[]".to_owned();
    };
    let errors =
        check_filter_empty_containers(&components, &catalogs, default_catalog_id, &policy);
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

#[wasm_bindgen]
#[must_use]
pub fn host_validate_citations_and_evidence_numbers(
    params_json: &str,
    callbacks: JsValue,
) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WireParams {
        components: Vec<ComponentInstance>,
        mounted_ids: BTreeSet<String>,
        catalogs: Value,
        default_catalog_id: String,
        policy: PresentationPolicy,
        profile_enabled: bool,
        bindings: BTreeMap<String, ReportBindingRecord>,
        host_bound_by_component_id: BTreeMap<String, HostBoundIdentity>,
        allow_orphan_components: bool,
    }
    let Ok(p) = serde_json::from_str::<WireParams>(params_json) else {
        return "[]".to_owned();
    };
    let catalogs = resolve_catalogs_spec(&p.catalogs.to_string()).unwrap_or_default();
    let num_cmp_fn = get_js_fn(&callbacks, "numberComparator");
    let errors = match num_cmp_fn {
        Some(f) => validate_citations_and_evidence_numbers(
            &p.components,
            &p.mounted_ids,
            &catalogs,
            &p.default_catalog_id,
            &p.policy,
            p.profile_enabled,
            &p.bindings,
            &p.host_bound_by_component_id,
            Some(|scope: &NumberCheckScope| parse_number_check_result(call_js_str1(&f, &serde_json::to_string(scope).unwrap_or_default()))),
            p.allow_orphan_components,
        ),
        None => validate_citations_and_evidence_numbers(
            &p.components,
            &p.mounted_ids,
            &catalogs,
            &p.default_catalog_id,
            &p.policy,
            p.profile_enabled,
            &p.bindings,
            &p.host_bound_by_component_id,
            None::<fn(&NumberCheckScope) -> NumberCheckResult>,
            p.allow_orphan_components,
        ),
    };
    serde_json::to_string(&errors).unwrap_or_else(|_| "[]".to_owned())
}

fn parse_block_status_str(s: Option<String>) -> BlockStatus {
    match s.as_deref() {
        Some("ready") => BlockStatus::Ready,
        Some("partial") => BlockStatus::Partial,
        Some("empty") => BlockStatus::Empty,
        Some("degraded") => BlockStatus::Degraded,
        _ => BlockStatus::Failed,
    }
}

fn parse_evidence_proj_result(raw: Option<String>) -> EvidenceProjectionResult {
    let Some(s) = raw else {
        return EvidenceProjectionResult::Err {
            error: "projectEvidence returned invalid result".to_owned(),
        };
    };
    let v: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        let rows: Vec<EvidenceNumber> = v
            .get("value")
            .and_then(|x| serde_json::from_value(x.clone()).ok())
            .unwrap_or_default();
        EvidenceProjectionResult::Ok { value: rows }
    } else {
        EvidenceProjectionResult::Err {
            error: v
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("invalid evidence")
                .to_owned(),
        }
    }
}

fn parse_number_check_result(raw: Option<String>) -> NumberCheckResult {
    let Some(s) = raw else {
        return NumberCheckResult::Err {
            token: String::new(),
            reason: "numberComparator returned invalid result".to_owned(),
        };
    };
    let v: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        NumberCheckResult::Ok
    } else {
        NumberCheckResult::Err {
            token: v
                .get("token")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            reason: v
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("Unsupported number")
                .to_owned(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePriorReport {
    components: Vec<ComponentInstance>,
    bindings: BTreeMap<String, ReportBindingRecord>,
    host_bound_identities: BTreeMap<String, HostBoundIdentity>,
    retired_host_bound_ids: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireReportAdmitOpts {
    default_catalog_id: String,
    catalogs: Value,
    policy: PresentationPolicy,
    profile_enabled: bool,
    #[serde(default)]
    catalog_policy: Option<CatalogPolicy>,
    #[serde(default)]
    trusted_sources: Option<BTreeSet<String>>,
    #[serde(default)]
    adapter_keys: BTreeSet<String>,
    #[serde(default)]
    prior: Option<WirePriorReport>,
    #[serde(default)]
    validation_config: Option<Value>,
    #[serde(default)]
    turn_quota_handle: Option<u32>,
    #[serde(default)]
    quota_mode: Option<String>,
}

/// Runs a report operation while bridging JS callbacks cleanly without holding any `STORE` borrow.
fn with_report_hooks<R>(
    callbacks: &JsValue,
    adapter_keys: &BTreeSet<String>,
    f: impl FnOnce(&mut ReportAdmitHooks<'_>) -> R,
) -> R {
    let resolver_fn = get_js_fn(callbacks, "resolver");
    let validate_fn = get_js_fn(callbacks, "validateSnapshot");
    let derive_fn = get_js_fn(callbacks, "deriveStatus");
    let extract_fn = get_js_fn(callbacks, "extractEvidence");
    let proj_snap_fn = get_js_fn(callbacks, "projectSnapshot");
    let proj_ev_fn = get_js_fn(callbacks, "projectEvidence");
    let check_text_fn = get_js_fn(callbacks, "checkText");
    let num_cmp_fn = get_js_fn(callbacks, "numberComparator");

    let has_adapter_closure = |key: &str| adapter_keys.contains(key);
    let mut resolver_c = |entry: &Value, name: &str| {
        parse_resolve_result(call_js_str2(
            resolver_fn.as_ref().unwrap(),
            &entry.to_string(),
            name,
        ))
    };
    let mut validate_c = |key: &str, val: &Value| {
        parse_snapshot_val_result(call_js_str2(
            validate_fn.as_ref().unwrap(),
            key,
            &val.to_string(),
        ))
    };
    let mut derive_c = |key: &str, val: &Value, cid: &str, bname: &str| {
        parse_block_status_str(call_js_str4(
            derive_fn.as_ref().unwrap(),
            key,
            &val.to_string(),
            cid,
            bname,
        ))
    };
    let mut extract_c = |key: &str, val: &Value| -> Vec<EvidenceNumber> {
        call_js_str2(extract_fn.as_ref().unwrap(), key, &val.to_string())
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    };
    let mut proj_snap_c = |val: &Value| {
        parse_snapshot_proj_result(call_js_str1(proj_snap_fn.as_ref().unwrap(), &val.to_string()))
    };
    let mut proj_ev_c = |rows: &[EvidenceNumber]| {
        parse_evidence_proj_result(call_js_str1(
            proj_ev_fn.as_ref().unwrap(),
            &serde_json::to_string(rows).unwrap_or_else(|_| "[]".to_owned()),
        ))
    };
    let mut check_text_c = |input: &CheckTextInput| {
        parse_check_text_result(call_js_str1(
            check_text_fn.as_ref().unwrap(),
            &serde_json::to_string(input).unwrap_or_default(),
        ))
    };
    let mut num_cmp_c = |scope: &NumberCheckScope| {
        parse_number_check_result(call_js_str1(
            num_cmp_fn.as_ref().unwrap(),
            &serde_json::to_string(scope).unwrap_or_default(),
        ))
    };

    let mut hooks = ReportAdmitHooks {
        resolver: resolver_fn
            .as_ref()
            .map(|_| &mut resolver_c as gen_ui_host::host_binding::BindingResolverFn<'_>),
        has_adapter: Some(&has_adapter_closure),
        validate_snapshot: validate_fn
            .as_ref()
            .map(|_| &mut validate_c as gen_ui_host::host_binding::SnapshotValidatorFn<'_>),
        derive_status: derive_fn
            .as_ref()
            .map(|_| &mut derive_c as gen_ui_host::report::admit::DeriveStatusFn<'_>),
        extract_evidence: extract_fn
            .as_ref()
            .map(|_| &mut extract_c as gen_ui_host::report::admit::ExtractEvidenceFn<'_>),
        project_snapshot: proj_snap_fn
            .as_ref()
            .map(|_| &mut proj_snap_c as gen_ui_host::host_binding::SnapshotProjectorFn<'_>),
        project_evidence: proj_ev_fn
            .as_ref()
            .map(|_| &mut proj_ev_c as gen_ui_host::report::admit::ProjectEvidenceFn<'_>),
        check_text: check_text_fn
            .as_ref()
            .map(|_| &mut check_text_c as gen_ui_host::host_binding::CheckTextFn<'_>),
        number_comparator: num_cmp_fn
            .as_ref()
            .map(|_| &mut num_cmp_c as gen_ui_host::report::admit::NumberComparatorFn<'_>),
    };

    f(&mut hooks)
}

#[wasm_bindgen]
#[must_use]
pub fn host_admit_report_submission(
    submission_json: &str,
    opts_json: &str,
    callbacks: JsValue,
) -> String {
    let submission: Value = match serde_json::from_str(submission_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": format!("Invalid submission JSON: {e}") }]
            })
            .to_string();
        }
    };
    let opts: WireReportAdmitOpts = match serde_json::from_str(opts_json) {
        Ok(o) => o,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": format!("Invalid options JSON: {e}") }]
            })
            .to_string();
        }
    };
    let catalogs = resolve_catalogs_spec(&opts.catalogs.to_string()).unwrap_or_default();
    let prior = opts.prior.map(|p| PriorReportSurfaceState {
        components: p.components,
        bindings: p.bindings,
        host_bound_identities: p.host_bound_identities,
        retired_host_bound_ids: p.retired_host_bound_ids,
    });
    let val_cfg =
        parse_validation_config(opts.validation_config.as_ref().map(Value::to_string).as_deref());
    let quota_snapshot = opts
        .turn_quota_handle
        .and_then(|h| STORE.with(|s| s.borrow().quotas.get(&h).cloned()));
    let quota_mode = if opts.quota_mode.as_deref() == Some("edit") {
        gen_ui_host::report::admit::QuotaMode::Edit
    } else {
        gen_ui_host::report::admit::QuotaMode::Create
    };

    let result = with_report_hooks(&callbacks, &opts.adapter_keys, |hooks| {
        admit_report_submission(
            &submission,
            &ReportAdmitOptions {
                default_catalog_id: &opts.default_catalog_id,
                catalogs: &catalogs,
                policy: &opts.policy,
                profile_enabled: opts.profile_enabled,
                catalog_policy: opts.catalog_policy.as_ref(),
                trusted_sources: opts.trusted_sources.as_ref(),
                prior: prior.as_ref(),
                validation_config: val_cfg,
                turn_quota: quota_snapshot.as_ref(),
                quota_mode,
            },
            hooks,
        )
    });

    match result {
        Ok(ok) => json!({
            "ok": true,
            "components": ok.components,
            "bindings": ok.bindings,
            "hostBoundByComponentId": ok.host_bound_by_component_id,
            "statusByComponentId": ok.status_by_component_id,
            "newBindingCount": ok.new_binding_count,
        })
        .to_string(),
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

// --- HostSurfaceItem (handle-based, 100% reentrancy-safe across JS callbacks) --------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireHostItemConfig {
    item_id: String,
    default_catalog_id: String,
    #[serde(default)]
    standard_catalog_id: Option<String>,
    catalogs: Value,
    policy: PresentationPolicy,
    profile_enabled: bool,
    #[serde(default)]
    catalog_policy: Option<CatalogPolicy>,
    #[serde(default)]
    trusted_sources: Option<BTreeSet<String>>,
    #[serde(default)]
    adapter_keys: BTreeSet<String>,
    #[serde(default)]
    validation_config: Option<Value>,
}

impl WireHostItemConfig {
    fn into_config(self) -> (HostItemConfig, BTreeSet<String>) {
        let catalogs = resolve_catalogs_spec(&self.catalogs.to_string()).unwrap_or_default();
        let val_cfg = parse_validation_config(
            self.validation_config.as_ref().map(Value::to_string).as_deref(),
        );
        let cfg = HostItemConfig {
            item_id: self.item_id,
            default_catalog_id: self.default_catalog_id,
            standard_catalog_id: self
                .standard_catalog_id
                .unwrap_or_else(|| DEFAULT_STANDARD_CATALOG_ID.to_owned()),
            catalogs,
            policy: self.policy,
            profile_enabled: self.profile_enabled,
            catalog_policy: self.catalog_policy,
            trusted_sources: self.trusted_sources,
            validation_config: val_cfg,
        };
        (cfg, self.adapter_keys)
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_create(
    config_json: &str,
    submission_json: &str,
    ui_initial_json: Option<String>,
    turn_quota_handle: Option<u32>,
    callbacks: JsValue,
) -> String {
    let wire_cfg: WireHostItemConfig = match serde_json::from_str(config_json) {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": e.to_string() }]
            })
            .to_string();
        }
    };
    let submission: Value = match serde_json::from_str(submission_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": e.to_string() }]
            })
            .to_string();
        }
    };
    let ui_initial: Option<Value> = ui_initial_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let (cfg, adapter_keys) = wire_cfg.into_config();
    let mut quota_snap = turn_quota_handle
        .and_then(|h| STORE.with(|s| s.borrow().quotas.get(&h).cloned()));

    let created = with_report_hooks(&callbacks, &adapter_keys, |hooks| {
        HostSurfaceItem::create(
            cfg,
            &submission,
            ui_initial.as_ref(),
            quota_snap.as_mut(),
            hooks,
        )
    });

    match created {
        Ok(item) => {
            let handle = STORE.with(|s| {
                let mut st = s.borrow_mut();
                if let (Some(qh), Some(updated_q)) = (turn_quota_handle, quota_snap) {
                    st.quotas.insert(qh, updated_q);
                }
                let id = st.alloc_id();
                st.items.insert(id, item);
                id
            });
            json!({ "ok": true, "handle": handle }).to_string()
        }
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_restore(config_json: &str, record_json: &str, callbacks: JsValue) -> String {
    let wire_cfg: WireHostItemConfig = match serde_json::from_str(config_json) {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": e.to_string() }]
            })
            .to_string();
        }
    };
    let record: Value = match serde_json::from_str(record_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "ok": false,
                "errors": [{ "code": "schema_invalid", "pointer": "", "message": e.to_string() }]
            })
            .to_string();
        }
    };
    let (cfg, adapter_keys) = wire_cfg.into_config();
    let restored = with_report_hooks(&callbacks, &adapter_keys, |hooks| {
        HostSurfaceItem::restore(cfg, &record, hooks)
    });
    match restored {
        Ok(item) => {
            let handle = STORE.with(|s| {
                let mut st = s.borrow_mut();
                let id = st.alloc_id();
                st.items.insert(id, item);
                id
            });
            json!({ "ok": true, "handle": handle }).to_string()
        }
        Err(errors) => json!({ "ok": false, "errors": errors }).to_string(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_record(handle: u32) -> String {
    STORE.with(|s| {
        s.borrow()
            .items
            .get(&handle)
            .map(|item| serde_json::to_string(&item.record()).unwrap_or_else(|_| "null".to_owned()))
            .unwrap_or_else(|| "null".to_owned())
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_rev(handle: u32) -> f64 {
    STORE.with(|s| {
        s.borrow()
            .items
            .get(&handle)
            .map_or(0.0, |item| item.rev() as f64)
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_edit(
    handle: u32,
    base_rev: f64,
    submission_json: &str,
    ui_initial_json: Option<String>,
    turn_quota_handle: Option<u32>,
    adapter_keys_json: &str,
    callbacks: JsValue,
) -> String {
    let submission: Value = match serde_json::from_str(submission_json) {
        Ok(v) => v,
        Err(e) => {
            let current_rev = STORE.with(|s| s.borrow().items.get(&handle).map_or(0, HostSurfaceItem::rev));
            return serde_json::to_string(&EditResult::Err {
                ok: false,
                code: ReportErrorCode::SchemaInvalid,
                current_rev,
                errors: vec![ReportError::new(
                    ReportErrorCode::SchemaInvalid,
                    "",
                    e.to_string(),
                )],
            })
            .unwrap();
        }
    };
    let ui_initial: Option<Value> = ui_initial_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let adapter_keys: BTreeSet<String> = serde_json::from_str(adapter_keys_json).unwrap_or_default();

    // Snapshot item + quota while holding borrow briefly, then release BEFORE callbacks!
    let (item_snap, quota_snap) = STORE.with(|s| {
        let st = s.borrow();
        let item = st.items.get(&handle).cloned();
        let quota = turn_quota_handle.and_then(|h| st.quotas.get(&h).cloned());
        (item, quota)
    });
    let Some(item_snap) = item_snap else {
        return serde_json::to_string(&EditResult::Err {
            ok: false,
            code: ReportErrorCode::SchemaInvalid,
            current_rev: 0,
            errors: vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "",
                "Unknown HostSurfaceItem handle",
            )],
        })
        .unwrap();
    };

    let Some(base_rev_u64) = parse_js_u64(base_rev) else {
        return serde_json::to_string(&EditResult::Err {
            ok: false,
            code: ReportErrorCode::StaleBaseRev,
            current_rev: item_snap.rev(),
            errors: vec![ReportError::new(
                ReportErrorCode::StaleBaseRev,
                "/baseRev",
                format!("Stale baseRev {base_rev}; current rev is {}", item_snap.rev()),
            )],
        })
        .unwrap();
    };

    let ui_val = match item_snap.precheck_edit(
        base_rev_u64,
        &submission,
        ui_initial.as_ref(),
        quota_snap.as_ref(),
    ) {
        Ok(v) => v,
        Err(res) => return serde_json::to_string(&res).unwrap(),
    };

    let prior = item_snap.prior_state();
    let cfg = item_snap.config();
    let admitted = with_report_hooks(&callbacks, &adapter_keys, |hooks| {
        admit_report_submission(
            &submission,
            &ReportAdmitOptions {
                default_catalog_id: &cfg.default_catalog_id,
                catalogs: &cfg.catalogs,
                policy: &cfg.policy,
                profile_enabled: cfg.profile_enabled,
                catalog_policy: cfg.catalog_policy.as_ref(),
                trusted_sources: cfg.trusted_sources.as_ref(),
                prior: Some(&prior),
                validation_config: cfg.validation_config,
                turn_quota: quota_snap.as_ref(),
                quota_mode: gen_ui_host::report::admit::QuotaMode::Edit,
            },
            hooks,
        )
    });

    match admitted {
        Err(errors) => {
            let current_rev = STORE.with(|s| s.borrow().items.get(&handle).map_or(0, HostSurfaceItem::rev));
            serde_json::to_string(&EditResult::Err {
                ok: false,
                code: errors[0].code,
                current_rev,
                errors,
            })
            .unwrap()
        }
        Ok(ok) => {
            let result = STORE.with(|s| {
                let mut st = s.borrow_mut();
                let new_binding_count = ok.new_binding_count;
                let presentation = cfg.policy.presentation;
                let res = {
                    let item = st.items.get_mut(&handle).unwrap();
                    item.commit_admitted_edit(ok, ui_val, None)
                };
                if matches!(res, EditResult::Ok { .. })
                    && let Some(qh) = turn_quota_handle
                    && let Some(q) = st.quotas.get_mut(&qh)
                {
                    q.record_edit(presentation, new_binding_count);
                }
                res
            });
            serde_json::to_string(&result).unwrap()
        }
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_can_retry_block(handle: u32, component_id: &str) -> Option<String> {
    STORE.with(|s| {
        s.borrow()
            .items
            .get(&handle)
            .and_then(|item| item.check_can_retry_block(component_id))
            .map(|c| c.as_str().to_owned())
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_begin_retry(handle: u32, component_id: &str) -> String {
    let res = STORE.with(|s| {
        let st = s.borrow();
        let item = st.items.get(&handle)?;
        Some(item.begin_retry(component_id))
    });
    match res {
        Some(Ok(begin)) => {
            let begin_id = STORE.with(|s| {
                let mut st = s.borrow_mut();
                let id = st.alloc_id();
                st.retry_begins.insert(id, begin.clone());
                id
            });
            json!({
                "ok": true,
                "beginId": begin_id,
                "block": {
                    "componentId": begin.component_id,
                    "component": begin.component,
                    "catalogId": begin.catalog_id,
                    "bindingName": begin.binding_name,
                },
                "attemptId": begin.attempt_id,
            })
            .to_string()
        }
        Some(Err(failure)) => serde_json::to_string(&failure).unwrap(),
        None => serde_json::to_string(&RetryResult::Err {
            ok: false,
            code: "unknown_block".to_owned(),
            current_rev: 0,
            message: "Unknown HostSurfaceItem handle".to_owned(),
        })
        .unwrap(),
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_finish_retry(
    handle: u32,
    begin_id: u32,
    rerun_result_json: &str,
    adapter_keys_json: &str,
    callbacks: JsValue,
) -> String {
    let rerun_result: RerunResult = match serde_json::from_str(rerun_result_json) {
        Ok(r) => r,
        Err(e) => {
            let current_rev = STORE.with(|s| s.borrow().items.get(&handle).map_or(0, HostSurfaceItem::rev));
            return serde_json::to_string(&RetryResult::Err {
                ok: false,
                code: "snapshot_invalid".to_owned(),
                current_rev,
                message: format!("Invalid rerun result: {e}"),
            })
            .unwrap();
        }
    };
    let adapter_keys: BTreeSet<String> = serde_json::from_str(adapter_keys_json).unwrap_or_default();

    let (item_snap, begin) = STORE.with(|s| {
        let mut st = s.borrow_mut();
        let b = st.retry_begins.remove(&begin_id);
        let item = st.items.get(&handle).cloned();
        (item, b)
    });
    let (Some(item_snap), Some(begin)) = (item_snap, begin) else {
        return serde_json::to_string(&RetryResult::Err {
            ok: false,
            code: "unknown_block".to_owned(),
            current_rev: 0,
            message: "Unknown retry session".to_owned(),
        })
        .unwrap();
    };
    let resumed_rev = item_snap.rev();

    let prep_and_val = with_report_hooks(&callbacks, &adapter_keys, |hooks| {
        let candidate = match item_snap.prepare_retry_candidate(&begin, &rerun_result, hooks) {
            Ok(c) => c,
            Err(fail) => {
                // Check if an app callback committed an edit while preparing candidate!
                let live_rev = STORE.with(|s| s.borrow().items.get(&handle).map_or(0, HostSurfaceItem::rev));
                if live_rev != resumed_rev {
                    return Err(RetryResult::Err {
                        ok: false,
                        code: "block_replaced".to_owned(),
                        current_rev: live_rev,
                        message: format!(
                            "Retry {} discarded: an edit committed rev {live_rev} after the rerun resumed at rev {resumed_rev}",
                            begin.binding_name
                        ),
                    });
                }
                return Err(fail);
            }
        };

        if let Err(first) = item_snap.validate_retry_candidate(&candidate, hooks) {
            let live_rev = STORE.with(|s| s.borrow().items.get(&handle).map_or(0, HostSurfaceItem::rev));
            if live_rev != resumed_rev {
                return Err(RetryResult::Err {
                    ok: false,
                    code: "block_replaced".to_owned(),
                    current_rev: live_rev,
                    message: format!(
                        "Retry {} discarded: an edit committed rev {live_rev} after the rerun resumed at rev {resumed_rev}",
                        candidate.binding_name
                    ),
                });
            }
            let disp = if first.pointer.is_empty() {
                "/"
            } else {
                &first.pointer
            };
            let code_str = serde_json::to_value(first.code)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_else(|| "schema_invalid".to_owned());
            return Err(RetryResult::Err {
                ok: false,
                code: code_str,
                current_rev: live_rev,
                message: format!(
                    "Retry {} rejected at {disp}: {}",
                    candidate.binding_name, first.message
                ),
            });
        }
        Ok(candidate)
    });

    match prep_and_val {
        Err(fail) => serde_json::to_string(&fail).unwrap(),
        Ok(candidate) => {
            let res = STORE.with(|s| {
                let mut st = s.borrow_mut();
                let item = st.items.get_mut(&handle).unwrap();
                item.commit_retry_candidate(&begin.component_id, &begin.attempt_id, candidate, resumed_rev)
            });
            serde_json::to_string(&res).unwrap()
        }
    }
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_read_for_renderer(handle: u32, supported_catalog_ids_json: &str) -> String {
    let supported: BTreeSet<String> =
        serde_json::from_str(supported_catalog_ids_json).unwrap_or_default();
    STORE.with(|s| {
        s.borrow()
            .items
            .get(&handle)
            .map(|item| {
                serde_json::to_string(&item.read_for_renderer(&supported))
                    .unwrap_or_else(|_| "null".to_owned())
            })
            .unwrap_or_else(|| "null".to_owned())
    })
}

#[wasm_bindgen]
#[must_use]
pub fn host_item_summary_envelope(handle: u32) -> String {
    STORE.with(|s| {
        s.borrow()
            .items
            .get(&handle)
            .map(|item| {
                serde_json::to_string(&item.summary_envelope())
                    .unwrap_or_else(|_| "null".to_owned())
            })
            .unwrap_or_else(|| "null".to_owned())
    })
}

#[wasm_bindgen]
pub fn host_item_drop_retry_begin(begin_id: u32) {
    STORE.with(|s| {
        s.borrow_mut().retry_begins.remove(&begin_id);
    });
}

#[wasm_bindgen]
pub fn host_catalog_free(handle: u32) {
    STORE.with(|s| {
        s.borrow_mut().catalogs.remove(&handle);
    });
}

#[wasm_bindgen]
pub fn host_validator_free(handle: u32) {
    STORE.with(|s| {
        let mut st = s.borrow_mut();
        st.validators.remove(&handle);
        st.prepared.retain(|_, (vh, _)| *vh != handle);
    });
}

#[wasm_bindgen]
pub fn host_quota_free(handle: u32) {
    STORE.with(|s| {
        s.borrow_mut().quotas.remove(&handle);
    });
}

#[wasm_bindgen]
pub fn host_comparator_free(handle: u32) {
    STORE.with(|s| {
        s.borrow_mut().comparators.remove(&handle);
    });
}

#[wasm_bindgen]
pub fn host_item_free(handle: u32) {
    STORE.with(|s| {
        s.borrow_mut().items.remove(&handle);
    });
}
