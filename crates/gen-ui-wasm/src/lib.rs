#![forbid(unsafe_code)]
//! WebAssembly bindings for `gen-ui-core` targeting Node, Bun, and Cloudflare Workers (`workerd`).
//!
//! Bundles the real `catalogs/standard/catalog.json` and exposes the full `gen-ui-core`
//! validation, topology, `AdmissionPolicy`, `@path` Data Model binding, expression evaluation,
//! `visibleWhen`, and `ReaderStateStore` engine over `wasm-bindgen`.

use std::collections::BTreeMap;
use std::sync::OnceLock;

pub mod host;

use gen_ui_core::{
    AdmissionPolicy, CatalogRegistry, CoreError, DataBinding, DataModel, ErrorCode, EvalContext,
    FilterSelection, FilterSpec, PROTOCOL_VERSION, ReaderStateStore, RegisteredCatalog,
    SurfaceValidator, ValidationConfig, ValidationMode, VisibleWhen, collect_filters,
    default_child_ids, enumerate_selections, eval_format_string, evaluate_dynamic_value,
    filter_value_of, is_visible, parse_data_binding, read_binding, register_v1_catalog,
    resolve_data_path, selection_of, validate_visible_when, visible_ids, write_binding,
};
use serde_json::{Map, Value, json};
use wasm_bindgen::prelude::*;

/// Real `gen-ui` standard catalog JSON bundled directly into the WASM artifact.
pub const STANDARD_CATALOG_JSON: &str = include_str!("../../../catalogs/standard/catalog.json");

pub(crate) fn cached_standard_catalog() -> &'static RegisteredCatalog {
    static STD: OnceLock<RegisteredCatalog> = OnceLock::new();
    STD.get_or_init(|| {
        let raw: Value = serde_json::from_str(STANDARD_CATALOG_JSON)
            .expect("bundled catalogs/standard/catalog.json must be valid JSON");
        register_v1_catalog(&raw)
            .expect("bundled catalogs/standard/catalog.json must register cleanly")
    })
}

pub(crate) fn parse_policy(policy_json: Option<&str>) -> Result<AdmissionPolicy, CoreError> {
    let Some(raw) = policy_json.filter(|s| !s.trim().is_empty()) else {
        return Ok(AdmissionPolicy::a2ui_default());
    };
    let val: Value = serde_json::from_str(raw)
        .map_err(|e| CoreError::validation(ErrorCode::SchemaInvalid, "", e.to_string()))?;
    if let Some(obj) = val.as_object()
        && let Some(profile_name) = obj.get("profile").and_then(Value::as_str)
    {
        let mut policy = AdmissionPolicy::from_profile_name(profile_name).ok_or_else(|| {
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/profile",
                format!("Unknown AdmissionPolicy profile '{profile_name}'"),
            )
        })?;
        if let Some(overrides) = obj.get("overrides").and_then(Value::as_object) {
            policy = policy.with_overrides(overrides)?;
        }
        return Ok(policy);
    }
    serde_json::from_value(val)
        .map_err(|e| CoreError::validation(ErrorCode::SchemaInvalid, "", e.to_string()))
}

pub(crate) fn parse_mode(mode: &str) -> Result<ValidationMode, CoreError> {
    match mode {
        "two_stage" | "twoStage" => Ok(ValidationMode::TwoStage),
        "single_message_strict" | "singleMessageStrict" => Ok(ValidationMode::SingleMessageStrict),
        other => Err(CoreError::validation(
            ErrorCode::SchemaInvalid,
            "/mode",
            format!("Unsupported validation mode '{other}'"),
        )),
    }
}

pub(crate) fn parse_js_rev(rev: f64) -> Result<u64, CoreError> {
    if !rev.is_finite() || rev < 0.0 || rev.fract() != 0.0 || rev > 9_007_199_254_740_991.0 {
        return Err(CoreError::validation(
            ErrorCode::SchemaInvalid,
            "/rev",
            format!("Invalid revision number: {rev}"),
        ));
    }
    Ok(rev as u64)
}

pub(crate) fn format_errors_json(errors: &[CoreError]) -> String {
    json!({
        "ok": false,
        "errors": errors,
    })
    .to_string()
}

/// Returns the A2UI protocol version implemented by `gen-ui-core`.
#[wasm_bindgen]
#[must_use]
pub fn protocol_version() -> String {
    PROTOCOL_VERSION.to_owned()
}

/// Returns the `catalogId` of the bundled real standard catalog.
#[wasm_bindgen]
#[must_use]
pub fn standard_catalog_id() -> String {
    cached_standard_catalog().catalog_id.clone()
}

/// Returns the number of components compiled from the bundled real standard catalog.
#[wasm_bindgen]
#[must_use]
pub fn standard_catalog_component_count() -> usize {
    cached_standard_catalog().components.len()
}

/// Validates a batch of A2UI v1.0 messages against the bundled real standard catalog.
#[wasm_bindgen]
#[must_use]
pub fn validate_standard_messages(
    messages_json: &str,
    mode: &str,
    integrity_boundary: bool,
    policy_json: Option<String>,
) -> String {
    let policy = match parse_policy(policy_json.as_deref()) {
        Ok(p) => p,
        Err(e) => return format_errors_json(&[e]),
    };
    let mode = match parse_mode(mode) {
        Ok(m) => m,
        Err(e) => return format_errors_json(&[e]),
    };
    let messages: Vec<Value> = match serde_json::from_str(messages_json) {
        Ok(m) => m,
        Err(e) => {
            return format_errors_json(&[CoreError::validation(
                ErrorCode::SchemaInvalid,
                "",
                format!("Invalid messages JSON: {e}"),
            )]);
        }
    };
    let mut registry = CatalogRegistry::new();
    registry.insert(cached_standard_catalog().clone());
    let mut validator = SurfaceValidator::new(registry, ValidationConfig::strict(), policy);
    match validator.process_batch(&messages, mode, integrity_boundary) {
        Ok(rev) => json!({ "ok": true, "rev": rev }).to_string(),
        Err(errs) => format_errors_json(&errs),
    }
}

/// Evaluates an A2UI v1.0 `DynamicValue` expression (`@path`, `@call`, or literal) against a JSON Data Model.
#[wasm_bindgen]
#[must_use]
pub fn eval_expression(
    expr_json: &str,
    data_model_json: &str,
    context_path: &str,
    index: Option<usize>,
) -> String {
    let expr: Value = match serde_json::from_str(expr_json) {
        Ok(v) => v,
        Err(e) => {
            return format_errors_json(&[CoreError::expression(
                "",
                format!("Invalid expr JSON: {e}"),
            )]);
        }
    };
    let dm_obj: Map<String, Value> = match serde_json::from_str(data_model_json) {
        Ok(m) => m,
        Err(e) => {
            return format_errors_json(&[CoreError::expression(
                "",
                format!("Invalid dataModel JSON: {e}"),
            )]);
        }
    };
    let model = DataModel::from_object(dm_obj);
    let ctx = EvalContext {
        data_model: &model,
        context_path,
        index,
    };
    match evaluate_dynamic_value(&expr, &ctx) {
        Ok(Some(v)) => json!({ "ok": true, "value": v }).to_string(),
        Ok(None) => json!({ "ok": true, "absent": true }).to_string(),
        Err(e) => format_errors_json(&[e]),
    }
}

/// Evaluates an A2UI v1.0 `formatString` template (`${...}`) against a JSON Data Model.
#[wasm_bindgen]
#[must_use]
pub fn eval_format_string_template(
    template: &str,
    data_model_json: &str,
    context_path: &str,
    index: Option<usize>,
) -> String {
    let dm_obj: Map<String, Value> = match serde_json::from_str(data_model_json) {
        Ok(m) => m,
        Err(e) => {
            return format_errors_json(&[CoreError::expression(
                "",
                format!("Invalid dataModel JSON: {e}"),
            )]);
        }
    };
    let model = DataModel::from_object(dm_obj);
    let ctx = EvalContext {
        data_model: &model,
        context_path,
        index,
    };
    match eval_format_string(template, &ctx) {
        Ok(text) => json!({ "ok": true, "value": text }).to_string(),
        Err(e) => format_errors_json(&[e]),
    }
}

fn parse_optional_selection(req: &Value) -> Result<FilterSelection, CoreError> {
    match req.get("selection") {
        None | Some(Value::Null) => Ok(FilterSelection::new()),
        Some(v) => serde_json::from_value(v.clone()).map_err(|e| {
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/selection",
                format!("Invalid selection map: {e}"),
            )
        }),
    }
}

fn parse_optional_components(req: &Value) -> Result<Vec<Value>, CoreError> {
    match req.get("components") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => Ok(arr.clone()),
        Some(_) => Err(CoreError::validation(
            ErrorCode::SchemaInvalid,
            "/components",
            "Expected 'components' to be an array",
        )),
    }
}

fn parse_optional_stored(req: &Value) -> Result<BTreeMap<String, Value>, CoreError> {
    match req.get("stored") {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(v) => serde_json::from_value(v.clone()).map_err(|e| {
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/stored",
                format!("Invalid stored map: {e}"),
            )
        }),
    }
}

/// Evaluates `visibleWhen` (`select`) operations: `is_visible`, `visible_ids`, `collect_filters`,
/// `selection_of`, `enumerate_selections`, and `validate_schema`.
#[wasm_bindgen]
#[must_use]
pub fn eval_visible_when(request_json: &str) -> String {
    let req: Value = match serde_json::from_str(request_json) {
        Ok(v) => v,
        Err(e) => {
            return format_errors_json(&[CoreError::validation(
                ErrorCode::SchemaInvalid,
                "",
                format!("Invalid request JSON: {e}"),
            )]);
        }
    };
    let Some(op) = req.get("operation").and_then(Value::as_str) else {
        return format_errors_json(&[CoreError::validation(
            ErrorCode::SchemaInvalid,
            "/operation",
            "Missing string 'operation'",
        )]);
    };

    match op {
        "is_visible" => {
            let vw: Option<VisibleWhen> = match req.get("visible_when") {
                None | Some(Value::Null) => None,
                Some(v) => match validate_visible_when(v, "/visible_when") {
                    Ok(parsed) => Some(parsed),
                    Err(errs) => return format_errors_json(&errs),
                },
            };
            let sel = match parse_optional_selection(&req) {
                Ok(s) => s,
                Err(e) => return format_errors_json(&[e]),
            };
            json!({ "ok": true, "result": is_visible(vw.as_ref(), &sel) }).to_string()
        }
        "visible_ids" => {
            let comps = match parse_optional_components(&req) {
                Ok(c) => c,
                Err(e) => return format_errors_json(&[e]),
            };
            let sel = match parse_optional_selection(&req) {
                Ok(s) => s,
                Err(e) => return format_errors_json(&[e]),
            };
            let root_id = req.get("root_id").and_then(Value::as_str).unwrap_or("root");
            let ids: Vec<String> = visible_ids(&comps, &sel, default_child_ids, root_id)
                .into_iter()
                .collect();
            json!({ "ok": true, "ids": ids }).to_string()
        }
        "collect_filters" => {
            let comps = match parse_optional_components(&req) {
                Ok(c) => c,
                Err(e) => return format_errors_json(&[e]),
            };
            let filters = collect_filters(&comps);
            json!({ "ok": true, "filters": filters }).to_string()
        }
        "selection_of" => {
            let comps = match parse_optional_components(&req) {
                Ok(c) => c,
                Err(e) => return format_errors_json(&[e]),
            };
            let stored = match parse_optional_stored(&req) {
                Ok(s) => s,
                Err(e) => return format_errors_json(&[e]),
            };
            let sel = selection_of(&comps, |id| stored.get(id));
            json!({ "ok": true, "selection": sel }).to_string()
        }
        "filter_value_of" => {
            let Some(bar) = req.get("component") else {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "/component",
                    "Missing 'component'",
                )]);
            };
            let stored = req.get("stored");
            match filter_value_of(bar, stored) {
                Some(val) => json!({ "ok": true, "present": true, "value": val }).to_string(),
                None => json!({ "ok": true, "present": false }).to_string(),
            }
        }
        "enumerate_selections" => {
            let filters = if let Some(raw_filters) = req.get("filters") {
                match serde_json::from_value::<Vec<FilterSpec>>(raw_filters.clone()) {
                    Ok(f) => f,
                    Err(e) => {
                        return format_errors_json(&[CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            "/filters",
                            format!("Invalid filters array: {e}"),
                        )]);
                    }
                }
            } else {
                let comps = match parse_optional_components(&req) {
                    Ok(c) => c,
                    Err(e) => return format_errors_json(&[e]),
                };
                collect_filters(&comps)
            };
            let selections = enumerate_selections(&filters);
            json!({ "ok": true, "selections": selections }).to_string()
        }
        "validate_schema" => {
            let val = req.get("visible_when").unwrap_or(&Value::Null);
            match validate_visible_when(val, "/visibleWhen") {
                Ok(_) => json!({ "ok": true }).to_string(),
                Err(errs) => format_errors_json(&errs),
            }
        }
        other => format_errors_json(&[CoreError::validation(
            ErrorCode::SchemaInvalid,
            "/operation",
            format!("Unknown visibleWhen operation '{other}'"),
        )]),
    }
}

/// Resolves an absolute or relative A2UI data path against `context_path`.
#[wasm_bindgen]
#[must_use]
pub fn core_resolve_data_path(path: &str, context_path: &str) -> String {
    resolve_data_path(path, context_path)
}

/// Stateful WASM surface validator supporting multi-step two-stage validation,
/// custom/bundled catalogs, `AdmissionPolicy`, and interactive form submit sessions.
#[wasm_bindgen]
pub struct WasmSurfaceValidator {
    inner: SurfaceValidator,
}

#[wasm_bindgen]
impl WasmSurfaceValidator {
    /// Creates a new validator, optionally pre-loading the bundled standard catalog and extra catalogs JSON array.
    #[wasm_bindgen(constructor)]
    pub fn new(
        catalogs_json: Option<String>,
        include_standard: bool,
        policy_json: Option<String>,
    ) -> Result<Self, JsValue> {
        let mut registry = CatalogRegistry::new();
        if include_standard {
            registry.insert(cached_standard_catalog().clone());
        }
        if let Some(raw_cats) = catalogs_json.filter(|s| !s.trim().is_empty()) {
            let cats: Vec<Value> = serde_json::from_str(&raw_cats)
                .map_err(|e| JsValue::from_str(&format!("Invalid catalogs JSON: {e}")))?;
            for cat in &cats {
                registry
                    .register_json(cat)
                    .map_err(|errs| JsValue::from_str(&format_errors_json(&errs)))?;
            }
        }
        let policy = parse_policy(policy_json.as_deref())
            .map_err(|e| JsValue::from_str(&format_errors_json(&[e])))?;
        Ok(Self {
            inner: SurfaceValidator::new(registry, ValidationConfig::strict(), policy),
        })
    }

    /// Processes a batch of A2UI v1.0 messages (`mode`: `"two_stage"` or `"single_message_strict"`).
    #[must_use]
    pub fn process_batch(
        &mut self,
        messages_json: &str,
        mode: &str,
        integrity_boundary: bool,
    ) -> String {
        let mode = match parse_mode(mode) {
            Ok(m) => m,
            Err(e) => return format_errors_json(&[e]),
        };
        let messages: Vec<Value> = match serde_json::from_str(messages_json) {
            Ok(m) => m,
            Err(e) => {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "",
                    format!("Invalid messages JSON: {e}"),
                )]);
            }
        };
        match self
            .inner
            .process_batch(&messages, mode, integrity_boundary)
        {
            Ok(rev) => json!({ "ok": true, "rev": rev }).to_string(),
            Err(errs) => format_errors_json(&errs),
        }
    }

    /// Runs an explicit Stage-2 integrity boundary check across all active surfaces.
    #[must_use]
    pub fn check_integrity(&self) -> String {
        match self.inner.check_integrity() {
            Ok(()) => json!({ "ok": true }).to_string(),
            Err(errs) => format_errors_json(&errs),
        }
    }

    /// Submits a `Form` or `Confirm` on a surface revision.
    #[must_use]
    pub fn submit(
        &mut self,
        surface_id: &str,
        rev: f64,
        component_id: &str,
        values_json: &str,
    ) -> String {
        let rev = match parse_js_rev(rev) {
            Ok(r) => r,
            Err(e) => return format_errors_json(&[e]),
        };
        let values: Map<String, Value> = match serde_json::from_str(values_json) {
            Ok(m) => m,
            Err(e) => {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "",
                    format!("Invalid submit values JSON: {e}"),
                )]);
            }
        };
        match self.inner.submit(surface_id, rev, component_id, &values) {
            Ok(()) => json!({ "ok": true }).to_string(),
            Err(errs) => format_errors_json(&errs),
        }
    }

    /// Dismisses a `Confirm` on a surface revision.
    #[must_use]
    pub fn dismiss(&mut self, surface_id: &str, rev: f64, component_id: &str) -> String {
        let rev = match parse_js_rev(rev) {
            Ok(r) => r,
            Err(e) => return format_errors_json(&[e]),
        };
        match self.inner.dismiss(surface_id, rev, component_id) {
            Ok(()) => json!({ "ok": true }).to_string(),
            Err(errs) => format_errors_json(&errs),
        }
    }

    /// Returns a JSON summary (`rev`, `componentCount`, `dataModel`) of an active surface.
    #[must_use]
    pub fn surface_summary(&self, surface_id: &str) -> String {
        match self.inner.surface(surface_id) {
            Some(s) => json!({
                "exists": true,
                "rev": s.rev,
                "componentCount": s.components.len(),
                "dataModel": s.data_model.snapshot(),
            })
            .to_string(),
            None => json!({ "exists": false }).to_string(),
        }
    }
}

/// Stateful WASM Data Model wrapper exercising RFC 6901 pointers, `@path` bindings, and `AdmissionPolicy`.
#[wasm_bindgen]
pub struct WasmDataModel {
    model: DataModel,
    policy: AdmissionPolicy,
}

#[wasm_bindgen]
impl WasmDataModel {
    #[wasm_bindgen(constructor)]
    pub fn new(initial_json: Option<String>, policy_json: Option<String>) -> Result<Self, JsValue> {
        let policy = parse_policy(policy_json.as_deref())
            .map_err(|e| JsValue::from_str(&format_errors_json(&[e])))?;
        let model = match initial_json.filter(|s| !s.trim().is_empty()) {
            Some(raw) => {
                let obj: Map<String, Value> = serde_json::from_str(&raw)
                    .map_err(|e| JsValue::from_str(&format!("Invalid initial_data_model: {e}")))?;
                DataModel::from_object(obj)
            }
            None => DataModel::new(),
        };
        Ok(Self { model, policy })
    }

    /// Applies an `updateDataModel` write respecting `policy.allow_update_data_model`.
    #[must_use]
    pub fn update_data_model(&mut self, path: &str, value_json: &str) -> String {
        if !self.policy.allow_update_data_model {
            return format_errors_json(&[CoreError::policy(
                ErrorCode::PrefillForbidden,
                path,
                "updateDataModel is disallowed by AdmissionPolicy",
            )]);
        }
        let val: Value = match serde_json::from_str(value_json) {
            Ok(v) => v,
            Err(e) => {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    path,
                    format!("Invalid value JSON: {e}"),
                )]);
            }
        };
        match self.model.set(path, val, false) {
            Ok(()) => json!({ "ok": true }).to_string(),
            Err(e) => format_errors_json(&[e]),
        }
    }

    /// Performs a two-way input `@path` write, auto-vivifying missing paths and enforcing policy prefixes.
    #[must_use]
    pub fn input_write(&mut self, path: &str, value_json: &str) -> String {
        let val: Value = match serde_json::from_str(value_json) {
            Ok(v) => v,
            Err(e) => {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    path,
                    format!("Invalid value JSON: {e}"),
                )]);
            }
        };
        let binding = match parse_data_binding(&json!({ "@path": path }), "") {
            Ok(b) => b,
            Err(e) => return format_errors_json(&[e]),
        };
        match write_binding(&mut self.model, &binding, "/", val, &self.policy) {
            Ok(resolved) => json!({ "ok": true, "path": resolved }).to_string(),
            Err(e) => format_errors_json(&[e]),
        }
    }

    /// Reads a path (absolute or relative to `context_path`) from the Data Model.
    #[must_use]
    pub fn read_path(&self, path: &str, context_path: Option<String>) -> String {
        let ctx = context_path.as_deref().unwrap_or("/");
        let binding = DataBinding {
            path: path.to_owned(),
        };
        let resolved = resolve_data_path(&binding.path, ctx);
        match read_binding(&self.model, &binding, ctx) {
            Ok(Some(v)) => {
                json!({ "ok": true, "present": true, "path": resolved, "value": v }).to_string()
            }
            Ok(None) => json!({ "ok": true, "present": false, "path": resolved }).to_string(),
            Err(e) => format_errors_json(&[e]),
        }
    }

    /// Returns the full JSON snapshot of the Data Model.
    #[must_use]
    pub fn snapshot(&self) -> String {
        self.model.snapshot().to_string()
    }
}

/// Stateful WASM `ReaderStateStore` wrapper (cross-rev tabs/filters + same-rev `/ui` drafts).
#[wasm_bindgen]
pub struct WasmReaderStateStore {
    inner: ReaderStateStore,
}

impl Default for WasmReaderStateStore {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl WasmReaderStateStore {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: ReaderStateStore::new(),
        }
    }

    #[must_use]
    pub fn get(&self, bot_id: &str, item_key: &str, component_id: &str) -> String {
        match self.inner.get(bot_id, item_key, component_id) {
            Some(v) => json!({ "present": true, "value": v }).to_string(),
            None => json!({ "present": false }).to_string(),
        }
    }

    #[must_use]
    pub fn set(
        &mut self,
        bot_id: &str,
        item_key: &str,
        component_id: &str,
        value_json: &str,
    ) -> String {
        let val: Value = match serde_json::from_str(value_json) {
            Ok(v) => v,
            Err(e) => {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "",
                    format!("Invalid value JSON: {e}"),
                )]);
            }
        };
        self.inner.set(bot_id, item_key, component_id, val);
        json!({ "ok": true }).to_string()
    }

    #[must_use]
    pub fn revalidate_components(
        &mut self,
        bot_id: &str,
        item_key: &str,
        components_json: &str,
    ) -> String {
        let comps: Vec<Value> = match serde_json::from_str(components_json) {
            Ok(c) => c,
            Err(e) => {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "",
                    format!("Invalid components JSON: {e}"),
                )]);
            }
        };
        self.inner.revalidate_components(bot_id, item_key, &comps);
        json!({ "ok": true }).to_string()
    }

    #[must_use]
    pub fn get_ui_draft(&mut self, bot_id: &str, item_key: &str, rev: f64) -> String {
        let Ok(rev) = parse_js_rev(rev) else {
            return json!({ "present": false }).to_string();
        };
        match self.inner.ui_draft(bot_id, item_key, rev) {
            Some(v) => json!({ "present": true, "value": v }).to_string(),
            None => json!({ "present": false }).to_string(),
        }
    }

    #[must_use]
    pub fn set_ui_draft(
        &mut self,
        bot_id: &str,
        item_key: &str,
        rev: f64,
        ui_json: &str,
    ) -> String {
        let rev = match parse_js_rev(rev) {
            Ok(r) => r,
            Err(e) => return format_errors_json(&[e]),
        };
        let val: Value = match serde_json::from_str(ui_json) {
            Ok(v) => v,
            Err(e) => {
                return format_errors_json(&[CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    "",
                    format!("Invalid ui JSON: {e}"),
                )]);
            }
        };
        self.inner.set_ui_draft(bot_id, item_key, rev, val);
        json!({ "ok": true }).to_string()
    }
}
