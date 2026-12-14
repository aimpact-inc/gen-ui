//! Incremental A2UI v1.0 conformance session over `gen-ui-core` and `gen-ui-nsh`.
//!
//! Manages live surfaces (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`,
//! `agentFunctionResponse`), catalog registration (`gen_ui_core::register_v1_catalog`), `@checks`
//! validation, `action.event` / `action.functionCall` / `openUrl` activation gating /
//! `callAgentFunction` routing, outbound wire envelopes, and native mount/identity inspection.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use gen_ui_core::binding::{parse_data_binding, write_binding};
use gen_ui_core::catalog::{AllowedCallers, CatalogRegistry, register_v1_catalog};
use gen_ui_core::data_model::DataModel;
use gen_ui_core::expressions::{
    EvalContext, evaluate_dynamic_value, invoke_builtin_function, is_function_call,
};
use gen_ui_core::pointer::resolve_data_path;
use gen_ui_core::policy::AdmissionPolicy;
use gen_ui_core::protocol::{A2uiMessage, ParseMessageOptions, parse_message_with_options};
use gen_ui_core::reader_state::ReaderStateStore;
use gen_ui_nsh::{make_test_id, resolve_component_props};
use nsh_core::prelude::*;
use serde_json::{Map, Value, json};

pub const CONFORMANCE_BOT_ID: &str = "conformance";
pub const CONFORMANCE_ITEM_KEY: &str = "conf";

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_VIEW_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_CALL_ID: AtomicU64 = AtomicU64::new(1);

static SESSIONS: LazyLock<Mutex<BTreeMap<String, Arc<Mutex<SessionState>>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotifyKind {
    None,
    Data,
    Reader,
    Structure,
    All,
}

impl NotifyKind {
    pub fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::All, _) | (_, Self::All) => Self::All,
            (Self::None, x) | (x, Self::None) => x,
            (a, b) if a == b => a,
            _ => Self::All,
        }
    }
}

#[derive(Clone, Copy)]
struct SessionSubscriber {
    id: u64,
    structure_tick: Signal<u64>,
    data_tick: Signal<u64>,
    reader_tick: Signal<u64>,
}

#[derive(Default)]
struct ReactiveProbe;

thread_local! {
    static SESSION_SUBSCRIBERS: RefCell<HashMap<String, Vec<SessionSubscriber>>> =
        RefCell::new(HashMap::new());
    static NEXT_SUB_ID: RefCell<u64> = const { RefCell::new(1) };
}

pub fn allocate_view_id() -> u64 {
    NEXT_VIEW_ID.fetch_add(1, Ordering::Relaxed)
}

pub fn create_session(
    basic_catalog_doc: Value,
    extra_catalogs: Vec<Value>,
    strict_mode: bool,
) -> Result<String, String> {
    let state = SessionState::new(basic_catalog_doc, extra_catalogs, strict_mode)?;
    let id = format!("conf-sess-{}", NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed));
    if let Ok(mut map) = SESSIONS.lock() {
        map.insert(id.clone(), Arc::new(Mutex::new(state)));
    }
    Ok(id)
}

pub fn lookup_session(session_id: &str) -> Option<Arc<Mutex<SessionState>>> {
    SESSIONS.lock().ok()?.get(session_id).cloned()
}

pub fn dispose_session(session_id: &str) {
    if let Ok(mut map) = SESSIONS.lock() {
        map.remove(session_id);
    }
    SESSION_SUBSCRIBERS.with(|subs| {
        subs.borrow_mut().remove(session_id);
    });
}

pub fn subscribe_session(
    session_id: &str,
    structure_tick: Signal<u64>,
    data_tick: Signal<u64>,
    reader_tick: Signal<u64>,
) -> u64 {
    let sub_id = NEXT_SUB_ID.with(|next| {
        let mut g = next.borrow_mut();
        let id = *g;
        *g += 1;
        id
    });
    SESSION_SUBSCRIBERS.with(|subs| {
        subs.borrow_mut()
            .entry(session_id.to_owned())
            .or_default()
            .push(SessionSubscriber {
                id: sub_id,
                structure_tick,
                data_tick,
                reader_tick,
            });
    });
    sub_id
}

pub fn unsubscribe_session(session_id: &str, sub_id: u64) {
    SESSION_SUBSCRIBERS.with(|subs| {
        let mut map = subs.borrow_mut();
        if let Some(list) = map.get_mut(session_id) {
            list.retain(|s| s.id != sub_id);
            if list.is_empty() {
                map.remove(session_id);
            }
        }
    });
}

pub fn notify_session(session_id: &str, kind: NotifyKind) {
    if kind == NotifyKind::None || try_global::<ReactiveProbe>().is_none() {
        return;
    }
    let subscribers: Vec<SessionSubscriber> = SESSION_SUBSCRIBERS.with(|subs| {
        subs.borrow()
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    });
    for sub in subscribers {
        match kind {
            NotifyKind::None => {}
            NotifyKind::Data => {
                sub.data_tick.update(|n| *n = n.wrapping_add(1));
            }
            NotifyKind::Reader => {
                sub.reader_tick.update(|n| *n = n.wrapping_add(1));
            }
            NotifyKind::Structure => {
                sub.structure_tick.update(|n| *n = n.wrapping_add(1));
            }
            NotifyKind::All => {
                sub.structure_tick.update(|n| *n = n.wrapping_add(1));
                sub.data_tick.update(|n| *n = n.wrapping_add(1));
                sub.reader_tick.update(|n| *n = n.wrapping_add(1));
            }
        }
    }
}

/// Key uniquely identifying one mounted NSH element instance inside `each`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MountKey {
    pub surface_id: String,
    pub component_id: String,
    pub catalog_id: String,
    pub state_or_type: String,
    pub data_path: String,
    pub occurrence: usize,
}

#[derive(Debug, Clone)]
pub struct LiveSurface {
    pub surface_id: String,
    pub default_catalog_id: String,
    pub components: BTreeMap<String, Value>,
    pub data_model: DataModel,
    pub theme_absent: bool,
    pub reported_diagnostics: BTreeSet<String>,
}

#[derive(Debug, Clone)]
pub struct PendingAgentCall {
    pub function_call_id: String,
    pub surface_id: String,
    pub outer_call: Map<String, Value>,
    pub arg_key: String,
    pub context_path: String,
    pub template_index: Option<usize>,
    pub user_activation: bool,
}

#[derive(Debug, Clone, Default)]
pub struct CheckEvaluation {
    pub has_checks: bool,
    pub is_valid: bool,
    pub validation_errors: Vec<String>,
    pub validation_results: Vec<Value>,
    pub hints: Vec<String>,
}

#[derive(Debug, Clone)]
pub enum ActionSideEffect {
    None,
    OpenUrl(String),
}

pub struct SessionState {
    pub catalogs: CatalogRegistry,
    pub policy: AdmissionPolicy,
    pub strict_mode: bool,
    pub reader_state: ReaderStateStore,
    pub surfaces: BTreeMap<String, LiveSurface>,
    pub active_surface_id: Option<String>,
    pub last_created_surface_id: Option<String>,
    pub unmounted: bool,
    pub actions: Vec<Value>,
    pub errors: Vec<Value>,
    pub outbound: Vec<Value>,
    pub last_call_id: Option<String>,
    pub pending_agent_calls: BTreeMap<String, PendingAgentCall>,
    pub live_mounts: BTreeMap<MountKey, u64>,
    pub active_subscriptions: usize,
    pub disposed_ids: BTreeSet<String>,
    /// Maps `(surface_id, trigger_component_id) -> modal_component_id`.
    pub modal_triggers: BTreeMap<(String, String), String>,
}

impl SessionState {
    pub fn new(
        basic_catalog_doc: Value,
        extra_catalogs: Vec<Value>,
        strict_mode: bool,
    ) -> Result<Self, String> {
        let mut catalogs = CatalogRegistry::new();
        let basic = register_v1_catalog(&basic_catalog_doc).map_err(|errs| {
            errs.into_iter()
                .map(|e| format!("{}: {}", e.pointer, e.message))
                .collect::<Vec<_>>()
                .join("; ")
        })?;
        catalogs.insert(basic);

        for extra in extra_catalogs {
            let compiled = register_v1_catalog(&extra).map_err(|errs| {
                errs.into_iter()
                    .map(|e| format!("{}: {}", e.pointer, e.message))
                    .collect::<Vec<_>>()
                    .join("; ")
            })?;
            catalogs.insert(compiled);
        }

        Ok(Self {
            catalogs,
            policy: AdmissionPolicy::a2ui_default(),
            strict_mode,
            reader_state: ReaderStateStore::new(),
            surfaces: BTreeMap::new(),
            active_surface_id: None,
            last_created_surface_id: None,
            unmounted: false,
            actions: Vec::new(),
            errors: Vec::new(),
            outbound: Vec::new(),
            last_call_id: None,
            pending_agent_calls: BTreeMap::new(),
            live_mounts: BTreeMap::new(),
            active_subscriptions: 0,
            disposed_ids: BTreeSet::new(),
            modal_triggers: BTreeMap::new(),
        })
    }

    pub fn has_component(&self, catalog_id: &str, component_type: &str) -> bool {
        self.catalogs
            .get(catalog_id)
            .is_some_and(|c| c.components.contains_key(component_type))
    }

    pub fn get_function(
        &self,
        catalog_id: &str,
        function_name: &str,
    ) -> Option<&gen_ui_core::catalog::RegisteredFunction> {
        self.catalogs
            .get(catalog_id)
            .and_then(|c| c.functions.get(function_name))
    }

    pub fn clear_step_buffers(&mut self) {
        self.actions.clear();
        self.errors.clear();
        self.outbound.clear();
    }

    pub fn visible_surface_id(&self) -> Option<&str> {
        if self.unmounted {
            None
        } else {
            self.active_surface_id.as_deref()
        }
    }

    pub fn register_mount(&mut self, key: MountKey, view_id: u64) {
        self.disposed_ids.remove(&key.component_id);
        let replaced = self.live_mounts.insert(key, view_id).is_some();
        if !replaced {
            self.active_subscriptions += 1;
        }
    }

    pub fn unregister_mount(&mut self, key: &MountKey, view_id: u64) {
        if self.live_mounts.get(key).copied() == Some(view_id) {
            self.live_mounts.remove(key);
            self.active_subscriptions = self.active_subscriptions.saturating_sub(1);
            let still_mounted = self
                .live_mounts
                .keys()
                .any(|k| k.component_id == key.component_id);
            if !still_mounted {
                self.disposed_ids.insert(key.component_id.clone());
            }
        }
    }

    pub fn unmount(&mut self) -> NotifyKind {
        if self.unmounted {
            return NotifyKind::None;
        }
        self.unmounted = true;
        if let Some(sid) = self.active_surface_id.take() {
            self.surfaces.remove(&sid);
        }
        NotifyKind::All
    }

    pub fn process_messages(&mut self, raw_batch: Value) -> (NotifyKind, Vec<ActionSideEffect>) {
        let mut notify = NotifyKind::None;
        let mut side_effects = Vec::new();

        let Some(messages) = raw_batch.as_array() else {
            self.errors.push(json!({
                "code": "VALIDATION_FAILED",
                "path": "",
                "message": "Expected a flat list of A2UI v1.0 messages; wrapped or single-message batches are not supported"
            }));
            return (notify, side_effects);
        };

        let parse_opts = ParseMessageOptions {
            strict_mode: self.strict_mode,
        };

        let mut parsed_msgs = Vec::with_capacity(messages.len());
        let mut parse_errors = Vec::new();
        for (idx, raw_msg) in messages.iter().enumerate() {
            let substituted = substitute_last_call_id(raw_msg, self.last_call_id.as_deref());
            let ptr = format!("/{idx}");
            match parse_message_with_options(&substituted, &ptr, parse_opts) {
                Ok(msg) => parsed_msgs.push(msg),
                Err(errs) => {
                    for err in errs {
                        let mut rec = Map::new();
                        rec.insert("code".to_owned(), Value::String("VALIDATION_FAILED".to_owned()));
                        rec.insert("path".to_owned(), Value::String(err.pointer));
                        rec.insert("message".to_owned(), Value::String(err.message));
                        if let Some(sid) = err.surface_id {
                            rec.insert("surfaceId".to_owned(), Value::String(sid));
                        }
                        parse_errors.push(Value::Object(rec));
                    }
                }
            }
        }

        if !parse_errors.is_empty() {
            self.errors.extend(parse_errors);
            return (notify, side_effects);
        }

        for msg in parsed_msgs {
            match msg {
                A2uiMessage::CreateSurface(payload) => {
                    let default_catalog_id = payload.catalog_id.unwrap_or_else(|| {
                        "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json".to_owned()
                    });
                    let mut components = BTreeMap::new();
                    for comp in payload.components.unwrap_or_default() {
                        if let Some(id) = comp.get("id").and_then(Value::as_str) {
                            components.insert(id.to_owned(), comp);
                        }
                    }
                    let data_model = DataModel::from_object(payload.data_model.unwrap_or_default());
                    let sid = payload.surface_id.clone();
                    let surface = LiveSurface {
                        surface_id: sid.clone(),
                        default_catalog_id,
                        components,
                        data_model,
                        theme_absent: true,
                        reported_diagnostics: BTreeSet::new(),
                    };
                    self.surfaces.insert(sid.clone(), surface);
                    self.active_surface_id = Some(sid.clone());
                    self.last_created_surface_id = Some(sid.clone());
                    self.unmounted = false;
                    self.reindex_modal_triggers(&sid);
                    notify = notify.merge(NotifyKind::All);
                }
                A2uiMessage::UpdateComponents(payload) => {
                    if let Some(surface) = self.surfaces.get_mut(&payload.surface_id) {
                        for comp in payload.components {
                            if let Some(id) = comp.get("id").and_then(Value::as_str) {
                                surface.components.insert(id.to_owned(), comp);
                            }
                        }
                        let sid = payload.surface_id.clone();
                        self.reindex_modal_triggers(&sid);
                        notify = notify.merge(NotifyKind::Structure);
                    }
                }
                A2uiMessage::UpdateDataModel(payload) => {
                    if let Some(surface) = self.surfaces.get_mut(&payload.surface_id) {
                        let target = payload.path.as_deref().unwrap_or("/");
                        if let Err(err) = surface.data_model.set(target, payload.value, false) {
                            self.push_surface_error(
                                &payload.surface_id,
                                "DATA_MODEL_ERROR",
                                &err.message,
                                true,
                            );
                        } else {
                            notify = notify.merge(NotifyKind::Data);
                        }
                    }
                }
                A2uiMessage::DeleteSurface(payload) => {
                    self.surfaces.remove(&payload.surface_id);
                    if self.active_surface_id.as_deref() == Some(payload.surface_id.as_str()) {
                        self.active_surface_id = None;
                        self.unmounted = true;
                    }
                    self.modal_triggers
                        .retain(|(sid, _), _| sid != &payload.surface_id);
                    notify = notify.merge(NotifyKind::All);
                }
                A2uiMessage::AgentFunctionResponse(body) => {
                    let (n, eff) = self.handle_agent_function_response(&body);
                    notify = notify.merge(n);
                    if !matches!(eff, ActionSideEffect::None) {
                        side_effects.push(eff);
                    }
                }
                A2uiMessage::CallRendererFunction(_) => {}
            }
        }

        // Walk active surface in declared order to emit UNKNOWN_COMPONENT_TYPE / CYCLIC_REFERENCE.
        if let Some(sid) = self.visible_surface_id().map(str::to_owned) {
            self.scan_surface_diagnostics(&sid);
        }

        (notify, side_effects)
    }

    fn reindex_modal_triggers(&mut self, surface_id: &str) {
        self.modal_triggers.retain(|(sid, _), _| sid != surface_id);
        let Some(surface) = self.surfaces.get(surface_id) else {
            return;
        };
        let pairs: Vec<(String, String)> = surface
            .components
            .iter()
            .filter_map(|(modal_id, raw)| {
                if raw.get("component").and_then(Value::as_str) != Some("Modal") {
                    return None;
                }
                let trigger_id = raw.get("trigger").and_then(Value::as_str)?;
                Some((trigger_id.to_owned(), modal_id.clone()))
            })
            .collect();
        for (trigger_id, modal_id) in pairs {
            self.modal_triggers
                .insert((surface_id.to_owned(), trigger_id), modal_id);
        }
    }

    fn push_surface_error(
        &mut self,
        surface_id: &str,
        code: &str,
        message: &str,
        emit_outbound: bool,
    ) {
        self.errors.push(json!({
            "code": code,
            "surfaceId": surface_id,
            "message": message,
        }));
        if emit_outbound {
            self.outbound.push(json!({
                "version": "1.0",
                "error": {
                    "code": code,
                    "surfaceId": surface_id,
                    "message": message,
                }
            }));
        }
    }

    fn scan_surface_diagnostics(&mut self, surface_id: &str) {
        let mut to_emit: Vec<(String, String, String)> = Vec::new();
        {
            let Some(surface) = self.surfaces.get(surface_id) else {
                return;
            };
            if surface.components.contains_key("root") {
                let mut ancestors = BTreeSet::new();
                self.scan_node_diagnostics(
                    surface,
                    "root",
                    "/",
                    &mut ancestors,
                    &mut to_emit,
                );
            }
        }

        let Some(surface) = self.surfaces.get_mut(surface_id) else {
            return;
        };
        let mut newly_emitted = Vec::new();
        for (dedup_key, code, msg) in to_emit {
            if surface.reported_diagnostics.insert(dedup_key) {
                newly_emitted.push((code, msg));
            }
        }
        for (code, msg) in newly_emitted {
            self.push_surface_error(surface_id, &code, &msg, true);
        }
    }

    fn scan_node_diagnostics(
        &self,
        surface: &LiveSurface,
        component_id: &str,
        data_path: &str,
        ancestors: &mut BTreeSet<String>,
        out: &mut Vec<(String, String, String)>,
    ) {
        if ancestors.contains(component_id) {
            out.push((
                format!("cyclic:{component_id}"),
                "CYCLIC_REFERENCE".to_owned(),
                format!("Cyclic component reference detected for '{component_id}'"),
            ));
            return;
        }
        let Some(raw) = surface.components.get(component_id) else {
            return;
        };
        let comp_type = raw.get("component").and_then(Value::as_str).unwrap_or("");
        let cat_id = raw
            .get("@catalogId")
            .and_then(Value::as_str)
            .unwrap_or(&surface.default_catalog_id);
        if !self.has_component(cat_id, comp_type) {
            out.push((
                format!("unknown:{component_id}:{comp_type}"),
                "UNKNOWN_COMPONENT_TYPE".to_owned(),
                format!("Unknown component type '{comp_type}' for component '{component_id}'"),
            ));
            return;
        }

        ancestors.insert(component_id.to_owned());
        for (child_id, child_path, _) in self.active_child_refs(surface, component_id, raw, data_path)
        {
            self.scan_node_diagnostics(surface, &child_id, &child_path, ancestors, out);
        }
        ancestors.remove(component_id);
    }

    /// Returns `(child_component_id, child_data_path, template_index)` for active children of `raw`.
    pub fn active_child_refs(
        &self,
        surface: &LiveSurface,
        component_id: &str,
        raw: &Value,
        data_path: &str,
    ) -> Vec<(String, String, Option<usize>)> {
        let comp_type = raw.get("component").and_then(Value::as_str).unwrap_or("");
        if comp_type == "Tabs" {
            if let Some(tabs) = raw.get("tabs").and_then(Value::as_array) {
                let stored = self
                    .reader_state
                    .get(CONFORMANCE_BOT_ID, CONFORMANCE_ITEM_KEY, component_id)
                    .and_then(Value::as_u64)
                    .map(|n| n as usize);
                let idx = match stored {
                    Some(i) if i < tabs.len() => i,
                    _ => 0,
                };
                if let Some(cid) = tabs
                    .get(idx)
                    .and_then(|t| t.get("child"))
                    .and_then(Value::as_str)
                {
                    return vec![(cid.to_owned(), data_path.to_owned(), None)];
                }
            }
            return Vec::new();
        }
        if comp_type == "Modal" {
            let mut out = Vec::new();
            if let Some(trigger) = raw.get("trigger").and_then(Value::as_str) {
                out.push((trigger.to_owned(), data_path.to_owned(), None));
            }
            let open = self
                .reader_state
                .get(CONFORMANCE_BOT_ID, CONFORMANCE_ITEM_KEY, component_id)
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if open
                && let Some(content) = raw.get("content").and_then(Value::as_str)
            {
                out.push((content.to_owned(), data_path.to_owned(), None));
            }
            return out;
        }

        let mut out = Vec::new();
        if let Some(child_id) = raw.get("child").and_then(Value::as_str) {
            out.push((child_id.to_owned(), data_path.to_owned(), None));
        }
        if let Some(children) = raw.get("children") {
            if let Some(arr) = children.as_array() {
                for cid in arr.iter().filter_map(Value::as_str) {
                    out.push((cid.to_owned(), data_path.to_owned(), None));
                }
            } else if let Some(obj) = children.as_object()
                && let Some(tpl_id) = obj.get("componentId").and_then(Value::as_str)
                && let Some(raw_path) = obj.get("path").and_then(Value::as_str)
            {
                let list_path = resolve_data_path(raw_path, data_path);
                match surface.data_model.get(&list_path).ok().flatten() {
                    Some(Value::Array(items)) => {
                        for idx in 0..items.len() {
                            let item_path = if list_path == "/" {
                                format!("/{idx}")
                            } else {
                                format!("{list_path}/{idx}")
                            };
                            out.push((tpl_id.to_owned(), item_path, Some(idx)));
                        }
                    }
                    Some(Value::Object(map)) => {
                        for (idx, key) in map.keys().enumerate() {
                            let escaped = key.replace('~', "~0").replace('/', "~1");
                            let item_path = if list_path == "/" {
                                format!("/{escaped}")
                            } else {
                                format!("{list_path}/{escaped}")
                            };
                            out.push((tpl_id.to_owned(), item_path, Some(idx)));
                        }
                    }
                    _ => {}
                }
            }
        }
        out
    }

    pub fn write_component_binding(
        &mut self,
        surface_id: &str,
        component_id: &str,
        prop_name: &str,
        data_path: &str,
        value: Value,
    ) -> NotifyKind {
        let Some(surface) = self.surfaces.get_mut(surface_id) else {
            return NotifyKind::None;
        };
        let Some(raw) = surface.components.get(component_id) else {
            return NotifyKind::None;
        };
        let Some(binding_val) = raw.get(prop_name) else {
            return NotifyKind::None;
        };
        let Ok(binding) = parse_data_binding(binding_val, prop_name) else {
            return NotifyKind::None;
        };
        if write_binding(&mut surface.data_model, &binding, data_path, value, &self.policy).is_ok()
        {
            NotifyKind::Data
        } else {
            NotifyKind::None
        }
    }

    pub fn invoke_action(
        &mut self,
        surface_id: &str,
        component_id: &str,
        data_path: &str,
        template_index: Option<usize>,
        user_activation: bool,
    ) -> (NotifyKind, ActionSideEffect) {
        let mut notify = NotifyKind::None;

        // Pressing a Modal's trigger opens the Modal first (matching basic catalog semantics).
        if user_activation
            && let Some(modal_id) = self
                .modal_triggers
                .get(&(surface_id.to_owned(), component_id.to_owned()))
                .cloned()
        {
            self.reader_state.set(
                CONFORMANCE_BOT_ID,
                CONFORMANCE_ITEM_KEY,
                &modal_id,
                Value::Bool(true),
            );
            notify = notify.merge(NotifyKind::Reader);
        }

        let action_opt = self
            .surfaces
            .get(surface_id)
            .and_then(|s| s.components.get(component_id))
            .and_then(|c| c.get("action"))
            .cloned();
        let Some(action) = action_opt else {
            return (notify, ActionSideEffect::None);
        };

        if let Some(event) = action.get("event").and_then(Value::as_object) {
            let Some(name) = event.get("name").and_then(Value::as_str) else {
                return (notify, ActionSideEffect::None);
            };
            let mut resolved_ctx = Map::new();
            if let Some(ctx_obj) = event.get("context").and_then(Value::as_object)
                && let Some(surface) = self.surfaces.get(surface_id)
            {
                let eval_cx = EvalContext {
                    data_model: &surface.data_model,
                    context_path: data_path,
                    index: template_index,
                };
                for (k, v) in ctx_obj {
                    let resolved = evaluate_dynamic_value(v, &eval_cx)
                        .ok()
                        .flatten()
                        .unwrap_or(Value::Null);
                    resolved_ctx.insert(k.clone(), resolved);
                }
            }
            let ctx_val = Value::Object(resolved_ctx);
            self.actions.push(json!({
                "name": name,
                "surfaceId": surface_id,
                "sourceComponentId": component_id,
                "context": ctx_val.clone(),
            }));

            let mut wire_action = Map::new();
            wire_action.insert("name".to_owned(), Value::String(name.to_owned()));
            wire_action.insert("surfaceId".to_owned(), Value::String(surface_id.to_owned()));
            wire_action.insert(
                "sourceComponentId".to_owned(),
                Value::String(component_id.to_owned()),
            );
            wire_action.insert("timestamp".to_owned(), Value::String(iso8601_now()));
            wire_action.insert("context".to_owned(), ctx_val);
            if let Some(um_raw) = event.get("userMessage")
                && let Some(surface) = self.surfaces.get(surface_id)
            {
                let eval_cx = EvalContext {
                    data_model: &surface.data_model,
                    context_path: data_path,
                    index: template_index,
                };
                if let Ok(Some(Value::String(um))) = evaluate_dynamic_value(um_raw, &eval_cx) {
                    wire_action.insert("userMessage".to_owned(), Value::String(um));
                }
            }
            self.outbound.push(json!({
                "version": "1.0",
                "action": Value::Object(wire_action),
            }));
            return (notify, ActionSideEffect::None);
        }

        if let Some(call) = action.get("functionCall").and_then(Value::as_object) {
            let (fn_notify, eff) = self.execute_function_call(
                surface_id,
                call,
                data_path,
                template_index,
                user_activation,
            );
            return (notify.merge(fn_notify), eff);
        }

        (notify, ActionSideEffect::None)
    }

    fn is_agent_routed_function(&self, surface_default_cat: &str, call: &Map<String, Value>) -> bool {
        let Some(name) = call.get("@call").and_then(Value::as_str) else {
            return false;
        };
        if matches!(
            name,
            "openUrl"
                | "incrementCounter"
                | "@index"
                | "required"
                | "regex"
                | "length"
                | "numeric"
                | "email"
                | "formatString"
                | "formatNumber"
                | "formatCurrency"
                | "formatDate"
                | "pluralize"
                | "and"
                | "or"
                | "not"
        ) {
            return false;
        }
        let cat_id = call
            .get("catalogId")
            .and_then(Value::as_str)
            .unwrap_or(surface_default_cat);
        self.get_function(cat_id, name)
            .is_some_and(|f| matches!(f.allowed_callers, AllowedCallers::AgentOnly | AllowedCallers::RendererOrAgent))
    }

    fn execute_function_call(
        &mut self,
        surface_id: &str,
        call: &Map<String, Value>,
        data_path: &str,
        template_index: Option<usize>,
        user_activation: bool,
    ) -> (NotifyKind, ActionSideEffect) {
        let Some(default_cat) = self
            .surfaces
            .get(surface_id)
            .map(|s| s.default_catalog_id.clone())
        else {
            return (NotifyKind::None, ActionSideEffect::None);
        };

        let Some(fn_name) = call.get("@call").and_then(Value::as_str) else {
            self.push_surface_error(
                surface_id,
                "EXPRESSION_ERROR",
                "FunctionCall missing '@call'",
                true,
            );
            return (NotifyKind::None, ActionSideEffect::None);
        };

        // Check if any direct argument is an agent-routed function call (defer outer execution).
        if let Some(args_obj) = call.get("args").and_then(Value::as_object) {
            for (arg_k, arg_v) in args_obj {
                if is_function_call(arg_v)
                    && let Some(inner_call) = arg_v.as_object()
                    && self.is_agent_routed_function(&default_cat, inner_call)
                {
                    let call_id = format!("fc-{}", NEXT_CALL_ID.fetch_add(1, Ordering::Relaxed));
                    let resolved_call = self.resolve_agent_call_args(
                        surface_id,
                        inner_call,
                        data_path,
                        template_index,
                    );
                    self.last_call_id = Some(call_id.clone());
                    self.pending_agent_calls.insert(
                        call_id.clone(),
                        PendingAgentCall {
                            function_call_id: call_id.clone(),
                            surface_id: surface_id.to_owned(),
                            outer_call: call.clone(),
                            arg_key: arg_k.clone(),
                            context_path: data_path.to_owned(),
                            template_index,
                            user_activation,
                        },
                    );
                    self.outbound.push(json!({
                        "version": "1.0",
                        "callAgentFunction": {
                            "surfaceId": surface_id,
                            "functionCallId": call_id,
                            "callFunction": Value::Object(resolved_call),
                        }
                    }));
                    return (NotifyKind::None, ActionSideEffect::None);
                }
            }
        }

        // Check requiresUserActivation on the registered catalog function (e.g. `openUrl`).
        let fn_cat = call
            .get("catalogId")
            .and_then(Value::as_str)
            .unwrap_or(&default_cat);
        let requires_activation = self
            .get_function(fn_cat, fn_name)
            .is_some_and(|f| f.requires_user_activation)
            || fn_name == "openUrl";
        if requires_activation && !user_activation {
            self.push_surface_error(
                surface_id,
                "EXPRESSION_ERROR",
                &format!("Function '{fn_name}' requires user activation"),
                true,
            );
            return (NotifyKind::None, ActionSideEffect::None);
        }

        // Evaluate arguments against the surface's DataModel.
        let mut evaluated_args = BTreeMap::new();
        if let Some(args_obj) = call.get("args").and_then(Value::as_object)
            && let Some(surface) = self.surfaces.get(surface_id)
        {
            let eval_cx = EvalContext {
                data_model: &surface.data_model,
                context_path: data_path,
                index: template_index,
            };
            for (k, v) in args_obj {
                match evaluate_dynamic_value(v, &eval_cx) {
                    Ok(opt) => {
                        evaluated_args.insert(k.clone(), opt.unwrap_or(Value::Null));
                    }
                    Err(err) => {
                        self.push_surface_error(surface_id, "EXPRESSION_ERROR", &err.message, true);
                        return (NotifyKind::None, ActionSideEffect::None);
                    }
                }
            }
        }

        match fn_name {
            "openUrl" => {
                if let Some(url) = evaluated_args.get("url").and_then(Value::as_str) {
                    (NotifyKind::None, ActionSideEffect::OpenUrl(url.to_owned()))
                } else {
                    self.push_surface_error(
                        surface_id,
                        "EXPRESSION_ERROR",
                        "openUrl requires a string 'url' argument",
                        true,
                    );
                    (NotifyKind::None, ActionSideEffect::None)
                }
            }
            "incrementCounter" => {
                let target_path = evaluated_args
                    .get("path")
                    .and_then(Value::as_str)
                    .or_else(|| evaluated_args.get("targetPath").and_then(Value::as_str))
                    .unwrap_or("/counter")
                    .to_owned();
                let delta = evaluated_args
                    .get("step")
                    .and_then(Value::as_f64)
                    .or_else(|| evaluated_args.get("amount").and_then(Value::as_f64))
                    .unwrap_or(1.0);
                if let Some(surface) = self.surfaces.get_mut(surface_id) {
                    let current = surface
                        .data_model
                        .get(&target_path)
                        .ok()
                        .flatten()
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    let next = json_number(current + delta);
                    if let Err(err) = surface.data_model.set(&target_path, next, false) {
                        self.push_surface_error(surface_id, "EXPRESSION_ERROR", &err.message, true);
                        return (NotifyKind::None, ActionSideEffect::None);
                    }
                    return (NotifyKind::Data, ActionSideEffect::None);
                }
                (NotifyKind::None, ActionSideEffect::None)
            }
            other => {
                if let Some(surface) = self.surfaces.get(surface_id) {
                    let eval_cx = EvalContext {
                        data_model: &surface.data_model,
                        context_path: data_path,
                        index: template_index,
                    };
                    if let Err(err) = invoke_builtin_function(other, &evaluated_args, &eval_cx) {
                        self.push_surface_error(surface_id, "EXPRESSION_ERROR", &err.message, true);
                    }
                }
                (NotifyKind::None, ActionSideEffect::None)
            }
        }
    }

    fn resolve_agent_call_args(
        &self,
        surface_id: &str,
        inner_call: &Map<String, Value>,
        data_path: &str,
        template_index: Option<usize>,
    ) -> Map<String, Value> {
        let mut out = inner_call.clone();
        if let Some(args_obj) = inner_call.get("args").and_then(Value::as_object)
            && let Some(surface) = self.surfaces.get(surface_id)
        {
            let eval_cx = EvalContext {
                data_model: &surface.data_model,
                context_path: data_path,
                index: template_index,
            };
            let mut resolved_args = Map::new();
            for (k, v) in args_obj {
                let resolved = evaluate_dynamic_value(v, &eval_cx)
                    .ok()
                    .flatten()
                    .unwrap_or(Value::Null);
                resolved_args.insert(k.clone(), resolved);
            }
            out.insert("args".to_owned(), Value::Object(resolved_args));
        }
        out
    }

    fn handle_agent_function_response(&mut self, body: &Value) -> (NotifyKind, ActionSideEffect) {
        let Some(call_id) = body.get("functionCallId").and_then(Value::as_str) else {
            return (NotifyKind::None, ActionSideEffect::None);
        };
        let Some(pending) = self.pending_agent_calls.remove(call_id) else {
            return (NotifyKind::None, ActionSideEffect::None);
        };

        if let Some(err_obj) = body.get("error").and_then(Value::as_object) {
            let err_code = err_obj
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("EXECUTION_ERROR");
            let err_msg = err_obj
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Agent function execution failed");
            let full_msg = format!("Agent function error ({err_code}): {err_msg}");
            self.errors.push(json!({
                "code": "EXPRESSION_ERROR",
                "surfaceId": pending.surface_id,
                "message": full_msg.clone(),
            }));
            // Per renderer_to_agent.json Generic Error `oneOf`, an error with `functionCallId`
            // must omit `surfaceId`.
            self.outbound.push(json!({
                "version": "1.0",
                "error": {
                    "code": "EXPRESSION_ERROR",
                    "functionCallId": pending.function_call_id,
                    "message": full_msg,
                }
            }));
            return (NotifyKind::None, ActionSideEffect::None);
        }

        let resolved_val = body.get("value").cloned().unwrap_or(Value::Null);
        let mut resumed = pending.outer_call;
        let args = resumed
            .entry("args".to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(args_map) = args.as_object_mut() {
            args_map.insert(pending.arg_key, resolved_val);
        }
        self.execute_function_call(
            &pending.surface_id,
            &resumed,
            &pending.context_path,
            pending.template_index,
            pending.user_activation,
        )
    }

    pub fn snapshot_state(&self, disposed_check_ids: &[String]) -> Value {
        let mut view_identities = Map::new();
        let mut mounted_nodes = Map::new();

        let view_tree = if let Some(sid) = self.visible_surface_id()
            && let Some(surface) = self.surfaces.get(sid)
            && surface.components.contains_key("root")
        {
            let mut ancestors = BTreeSet::new();
            Some(self.serialize_view_node(
                surface,
                "root",
                "/",
                None,
                "root",
                0,
                &mut ancestors,
                &mut view_identities,
                &mut mounted_nodes,
            ))
        } else {
            None
        };

        let target_surface_id = self
            .last_created_surface_id
            .as_deref()
            .unwrap_or("adapter_surface");

        let mut disposed = Map::new();
        for id in disposed_check_ids {
            disposed.insert(id.clone(), Value::Bool(self.disposed_ids.contains(id)));
        }

        let data_model = self
            .active_surface_id
            .as_deref()
            .and_then(|sid| self.surfaces.get(sid))
            .map(|s| s.data_model.snapshot())
            .unwrap_or(Value::Null);

        let theme_absent = self
            .active_surface_id
            .as_deref()
            .and_then(|sid| self.surfaces.get(sid))
            .is_none_or(|s| s.theme_absent);

        let surface_ids: Vec<Value> = self
            .surfaces
            .keys()
            .map(|k| Value::String(k.clone()))
            .collect();

        json!({
            "viewTree": view_tree,
            "viewIdentities": Value::Object(view_identities),
            "mountedNodes": Value::Object(mounted_nodes),
            "dataModel": data_model,
            "actions": self.actions,
            "errors": self.errors,
            "outbound": self.outbound,
            "activeSubscriptions": self.active_subscriptions,
            "surfaceRemoved": !self.surfaces.contains_key(target_surface_id),
            "surfaceIds": surface_ids,
            "themeAbsent": theme_absent,
            "disposed": Value::Object(disposed),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn serialize_view_node(
        &self,
        surface: &LiveSurface,
        component_id: &str,
        data_path: &str,
        template_index: Option<usize>,
        node_path: &str,
        occurrence: usize,
        ancestors: &mut BTreeSet<String>,
        view_identities: &mut Map<String, Value>,
        mounted_nodes: &mut Map<String, Value>,
    ) -> Value {
        let test_id = make_test_id(CONFORMANCE_ITEM_KEY, component_id, data_path);

        if ancestors.contains(component_id) {
            let declared_type = surface
                .components
                .get(component_id)
                .and_then(|c| c.get("component"))
                .and_then(Value::as_str)
                .unwrap_or("Placeholder");
            return json!({
                "path": node_path,
                "id": component_id,
                "testID": test_id,
                "type": declared_type,
                "state": "cyclic",
                "props": {},
                "hints": [],
                "children": [],
            });
        }

        let Some(raw) = surface.components.get(component_id) else {
            let mount_key = MountKey {
                surface_id: surface.surface_id.clone(),
                component_id: component_id.to_owned(),
                catalog_id: surface.default_catalog_id.clone(),
                state_or_type: "pending".to_owned(),
                data_path: data_path.to_owned(),
                occurrence,
            };
            if let Some(&vid) = self.live_mounts.get(&mount_key) {
                view_identities.insert(node_path.to_owned(), Value::from(vid));
                mounted_nodes.insert(
                    node_path.to_owned(),
                    json!({
                        "path": node_path,
                        "componentId": component_id,
                        "type": "Placeholder",
                        "state": "pending",
                        "testID": test_id,
                        "viewId": vid,
                    }),
                );
            }
            return json!({
                "path": node_path,
                "id": component_id,
                "testID": test_id,
                "type": "Placeholder",
                "state": "pending",
                "props": {},
                "hints": [],
                "children": [],
            });
        };

        let comp_type = raw
            .get("component")
            .and_then(Value::as_str)
            .unwrap_or("Placeholder");
        let cat_id = raw
            .get("@catalogId")
            .and_then(Value::as_str)
            .unwrap_or(&surface.default_catalog_id);

        if !self.has_component(cat_id, comp_type) {
            return json!({
                "path": node_path,
                "id": component_id,
                "testID": test_id,
                "type": comp_type,
                "state": "unknown-type",
                "props": {},
                "hints": [],
                "children": [],
            });
        }

        let mount_key = MountKey {
            surface_id: surface.surface_id.clone(),
            component_id: component_id.to_owned(),
            catalog_id: cat_id.to_owned(),
            state_or_type: comp_type.to_owned(),
            data_path: data_path.to_owned(),
            occurrence,
        };
        if let Some(&vid) = self.live_mounts.get(&mount_key) {
            view_identities.insert(node_path.to_owned(), Value::from(vid));
            if data_path == "/" {
                view_identities.insert(component_id.to_owned(), Value::from(vid));
            }
            mounted_nodes.insert(
                node_path.to_owned(),
                json!({
                    "path": node_path,
                    "componentId": component_id,
                    "type": comp_type,
                    "state": "resolved",
                    "testID": test_id,
                    "viewId": vid,
                }),
            );
        }

        let resolved =
            resolve_component_props(raw, &surface.data_model, data_path, template_index);
        let mut plain_props = Map::new();
        if let Some(obj) = resolved.as_object() {
            for (k, v) in obj {
                if matches!(
                    k.as_str(),
                    "children" | "child" | "tabs" | "trigger" | "content" | "action"
                ) {
                    continue;
                }
                plain_props.insert(k.clone(), v.clone());
            }
        }

        let checks = evaluate_checks(raw, &surface.data_model, data_path, template_index);
        if checks.has_checks {
            plain_props.insert("isValid".to_owned(), Value::Bool(checks.is_valid));
            plain_props.insert(
                "validationErrors".to_owned(),
                Value::Array(
                    checks
                        .validation_errors
                        .iter()
                        .cloned()
                        .map(Value::String)
                        .collect(),
                ),
            );
            plain_props.insert(
                "validationResults".to_owned(),
                Value::Array(checks.validation_results.clone()),
            );
        }

        ancestors.insert(component_id.to_owned());
        let child_refs = self.active_child_refs(surface, component_id, raw, data_path);
        let mut seen_occ: HashMap<(String, String, String, String), usize> = HashMap::new();
        let mut children = Vec::with_capacity(child_refs.len());
        for (idx, (child_id, child_path, child_tpl_idx)) in child_refs.into_iter().enumerate() {
            let (child_cat, child_state_or_type) = match surface.components.get(&child_id) {
                Some(craw) => (
                    craw.get("@catalogId")
                        .and_then(Value::as_str)
                        .unwrap_or(&surface.default_catalog_id)
                        .to_owned(),
                    craw.get("component")
                        .and_then(Value::as_str)
                        .unwrap_or("Placeholder")
                        .to_owned(),
                ),
                None => (surface.default_catalog_id.clone(), "pending".to_owned()),
            };
            let occ_key = (
                child_id.clone(),
                child_cat,
                child_state_or_type,
                child_path.clone(),
            );
            let occ = *seen_occ.get(&occ_key).unwrap_or(&0);
            seen_occ.insert(occ_key, occ + 1);
            let child_node_path = format!("{node_path}/children/{idx}");
            children.push(self.serialize_view_node(
                surface,
                &child_id,
                &child_path,
                child_tpl_idx,
                &child_node_path,
                occ,
                ancestors,
                view_identities,
                mounted_nodes,
            ));
        }
        ancestors.remove(component_id);

        json!({
            "path": node_path,
            "id": component_id,
            "testID": test_id,
            "type": comp_type,
            "state": "resolved",
            "props": Value::Object(plain_props),
            "hints": checks.hints,
            "children": children,
        })
    }
}

/// Evaluates `@checks` on a checkable component against `model` at `context_path`.
pub fn evaluate_checks(
    raw: &Value,
    model: &DataModel,
    context_path: &str,
    index: Option<usize>,
) -> CheckEvaluation {
    let Some(checks) = raw.get("@checks").and_then(Value::as_array) else {
        return CheckEvaluation {
            has_checks: false,
            is_valid: true,
            ..CheckEvaluation::default()
        };
    };

    let eval_cx = EvalContext {
        data_model: model,
        context_path,
        index,
    };

    let mut is_valid = true;
    let mut validation_errors = Vec::new();
    let mut validation_results = Vec::new();
    let mut hints = Vec::new();

    for check in checks {
        let Some(cond) = check.get("condition") else {
            continue;
        };
        let fallback_msg = check.get("message").and_then(Value::as_str);
        let evaluated = evaluate_dynamic_value(cond, &eval_cx)
            .ok()
            .flatten()
            .unwrap_or(Value::Bool(false));

        match evaluated {
            Value::Bool(true) => {}
            Value::Bool(false) => {
                let msg = fallback_msg.unwrap_or("Validation failed").to_owned();
                is_valid = false;
                validation_errors.push(msg.clone());
                validation_results.push(json!({
                    "valid": false,
                    "message": msg,
                    "severity": "error",
                }));
            }
            Value::Object(mut obj) => {
                let valid = obj.get("valid").and_then(Value::as_bool).unwrap_or(false);
                if !valid {
                    let severity = obj
                        .get("severity")
                        .and_then(Value::as_str)
                        .unwrap_or("error")
                        .to_owned();
                    let msg = fallback_msg
                        .or_else(|| obj.get("message").and_then(Value::as_str))
                        .unwrap_or("Validation failed")
                        .to_owned();
                    if !obj.contains_key("message") {
                        obj.insert("message".to_owned(), Value::String(msg.clone()));
                    }
                    if !obj.contains_key("severity") {
                        obj.insert("severity".to_owned(), Value::String(severity.clone()));
                    }
                    validation_results.push(Value::Object(obj));
                    match severity.as_str() {
                        "error" => {
                            is_valid = false;
                            validation_errors.push(msg);
                        }
                        "info" => {
                            hints.push(msg);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    CheckEvaluation {
        has_checks: true,
        is_valid,
        validation_errors,
        validation_results,
        hints,
    }
}

/// Infers an implicit accessible label for a container (such as `Button`) from descendant `Text` nodes.
pub fn infer_implicit_label(
    surface: &LiveSurface,
    component_id: &str,
    data_path: &str,
    index: Option<usize>,
) -> Option<String> {
    let mut visited = BTreeSet::new();
    let mut parts = Vec::new();
    collect_child_text(surface, component_id, data_path, index, &mut visited, &mut parts);
    let joined = parts.join(" ").trim().to_owned();
    (!joined.is_empty()).then_some(joined)
}

fn collect_child_text(
    surface: &LiveSurface,
    component_id: &str,
    data_path: &str,
    index: Option<usize>,
    visited: &mut BTreeSet<String>,
    out: &mut Vec<String>,
) {
    if !visited.insert(component_id.to_owned()) {
        return;
    }
    let Some(raw) = surface.components.get(component_id) else {
        return;
    };
    if raw.get("component").and_then(Value::as_str) == Some("Text") {
        let props = resolve_component_props(raw, &surface.data_model, data_path, index);
        if let Some(txt) = props.get("text").and_then(Value::as_str)
            && !txt.is_empty()
        {
            out.push(txt.to_owned());
        }
        return;
    }
    if let Some(cid) = raw.get("child").and_then(Value::as_str) {
        collect_child_text(surface, cid, data_path, index, visited, out);
    }
    if let Some(arr) = raw.get("children").and_then(Value::as_array) {
        for cid in arr.iter().filter_map(Value::as_str) {
            collect_child_text(surface, cid, data_path, index, visited, out);
        }
    }
}

pub fn json_number(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n >= (i64::MIN as f64) && n <= (i64::MAX as f64) {
        Value::from(n as i64)
    } else {
        json!(n)
    }
}

fn substitute_last_call_id(value: &Value, last_call_id: Option<&str>) -> Value {
    if let Some(obj) = value.as_object()
        && obj.len() == 1
        && obj.get("$ref").and_then(Value::as_str) == Some("lastCallId")
    {
        return last_call_id
            .map(|id| Value::String(id.to_owned()))
            .unwrap_or(Value::Null);
    }
    match value {
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|v| substitute_last_call_id(v, last_call_id))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), substitute_last_call_id(v, last_call_id)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn iso8601_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Civil date conversion from Unix epoch seconds (Howard Hinnant's algorithm, UTC).
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}
