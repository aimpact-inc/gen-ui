//! Pure data-in / events-out `<GenUiSurface>` component and `GenUiBridge` module (ADR-0001 D4–D5).
//!
//! - Pure inputs: `bot_id`, `item_key`, committed `surface` (`createSurface` JSON), independent
//!   `projection` (`rev`, `accepted_actions`), external `reader_state_id`, optional
//!   `catalog_registry_id`, `profile`, `strings`, optional `card_class` / `card_style` /
//!   `design_recipe` overrides, and hybrid TSX `render_leaf` / `render_fallback` slots.
//! - Pure outputs: `on_action`, `on_retry`, `on_diagnostic`, `on_open_link` events only.
//!   No async `source.read` callback crosses the Rust boundary.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use gen_ui_core::binding::{
    DataBinding, SubmitLockTable, SubmitOutcome, read_binding, write_binding,
};
use gen_ui_core::data_model::DataModel;
use gen_ui_core::expressions::{EvalContext, evaluate_dynamic_value};
use gen_ui_core::pointer::{path_matches_prefix, resolve_data_path};
use gen_ui_core::policy::AdmissionPolicy;
use gen_ui_core::protocol::{A2uiMessage, CreateSurfacePayload, parse_message};
use gen_ui_core::visibility::{is_visible, selection_of, validate_visible_when};
use nsh_core::{
    JsonValue,
    element::{Renderer, Style},
    prelude::*,
};
use serde_json::{Map, Value};

use crate::reader_state::{
    ReaderStateHandle, lookup_store, notify_store, subscribe_store, unsubscribe_store,
};
use crate::registry::{
    ComponentImplKind, NativeRenderContext, RustCatalogRegistry, STANDARD_CATALOG_ID,
    snapshot_registry,
};
use crate::standard_catalog::{render_standard_component, upgrade_notice_view, wrap_block_status};
use crate::types::{
    BlockStatusInfo, ComponentFallbackProps, DesignRecipe, DiagnosticKind, LeafAccessibility,
    LeafRenderProps, NarrativeLabel, NarrativePreview, StandardStrings, SurfaceActionEvent,
    SurfaceDiagnosticEvent, SurfaceDismissEvent, SurfaceOpenLinkEvent, SurfaceProjection,
    SurfaceRetryEvent, UpgradeRequiredInfo,
};

// --- Active Surface Bridge (engine-thread-local for TSX leaf writes/actions) -

static NEXT_HANDLE_ID: AtomicU64 = AtomicU64::new(1);

type WritePathCallback = Rc<dyn Fn(&str, Value) -> Result<bool, String>>;
type DispatchActionCallback = Rc<dyn Fn(&str, &str, Value) -> Result<(), String>>;
type ComponentIdCallback = Rc<dyn Fn(&str)>;
type ComponentErrorCallback = Rc<dyn Fn(&str, &str)>;

struct BridgeCallbacks {
    write_path: WritePathCallback,
    dispatch_action: DispatchActionCallback,
    retry_block: ComponentIdCallback,
    report_error: ComponentErrorCallback,
    clear_error: ComponentIdCallback,
}

thread_local! {
    static SURFACE_BRIDGES: RefCell<HashMap<String, BridgeCallbacks>> =
        RefCell::new(HashMap::new());
}

fn allocate_surface_handle() -> SharedString {
    let n = NEXT_HANDLE_ID.fetch_add(1, Ordering::Relaxed);
    SharedString::from(format!("surf-{n}"))
}

/// Bridge module enabling TSX leaf components (rendered via `Renderer<LeafRenderProps>`) to
/// write `/ui` Data Model paths, dispatch actions, request block retries, and trigger
/// component-level error fallback slots cleanly without crossing async/container boundaries.
#[module]
pub struct GenUiBridge;

#[module]
impl GenUiBridge {
    /// Writes `value` to an RFC 6901 `path` on the mounted surface identified by `surfaceHandleId`.
    ///
    /// Runs as an ordered UI op inside the reactive runtime, enforcing `profile` (`/bindings`
    /// and `/status` read-only) and `AdmissionPolicy` write-path rules, persisting `/ui` drafts
    /// into `ReaderStateStore`, and emitting `write_blocked` diagnostics when refused.
    pub fn write_path(
        surface_handle_id: SharedString,
        path: SharedString,
        value: JsonValue,
        _cx: &mut ModuleCx,
    ) {
        let cb = SURFACE_BRIDGES.with(|b| {
            b.borrow()
                .get(surface_handle_id.as_str())
                .map(|c| Rc::clone(&c.write_path))
        });
        if let Some(cb) = cb {
            let _ = cb(&path, value);
        }
    }

    /// Dispatches a user action from a TSX leaf component (`componentId`, `name`, `context`).
    pub fn dispatch_action(
        surface_handle_id: SharedString,
        component_id: SharedString,
        name: SharedString,
        context: Option<JsonValue>,
        _cx: &mut ModuleCx,
    ) {
        let cb = SURFACE_BRIDGES.with(|b| {
            b.borrow()
                .get(surface_handle_id.as_str())
                .map(|c| Rc::clone(&c.dispatch_action))
        });
        if let Some(cb) = cb {
            let _ = cb(
                &component_id,
                &name,
                context.unwrap_or_else(|| Value::Object(Map::new())),
            );
        }
    }

    /// Emits `onRetry` for `componentId` on the mounted surface identified by `surfaceHandleId`.
    pub fn retry_block(
        surface_handle_id: SharedString,
        component_id: SharedString,
        _cx: &mut ModuleCx,
    ) {
        let cb = SURFACE_BRIDGES.with(|b| {
            b.borrow()
                .get(surface_handle_id.as_str())
                .map(|c| Rc::clone(&c.retry_block))
        });
        if let Some(cb) = cb {
            cb(&component_id);
        }
    }

    /// Activates the component-level error fallback slot (`renderFallback`) for `componentId`.
    pub fn report_component_error(
        surface_handle_id: SharedString,
        component_id: SharedString,
        error: SharedString,
        _cx: &mut ModuleCx,
    ) {
        let cb = SURFACE_BRIDGES.with(|b| {
            b.borrow()
                .get(surface_handle_id.as_str())
                .map(|c| Rc::clone(&c.report_error))
        });
        if let Some(cb) = cb {
            cb(&component_id, &error);
        }
    }

    /// Clears a previously reported component-level error fallback for `componentId`.
    pub fn clear_component_error(
        surface_handle_id: SharedString,
        component_id: SharedString,
        _cx: &mut ModuleCx,
    ) {
        let cb = SURFACE_BRIDGES.with(|b| {
            b.borrow()
                .get(surface_handle_id.as_str())
                .map(|c| Rc::clone(&c.clear_error))
        });
        if let Some(cb) = cb {
            cb(&component_id);
        }
    }

    /// Notifies mounted `<GenUiSurface>` instances after external JS writes to `storeId`.
    pub fn notify_reader_state(store_id: SharedString, _cx: &mut ModuleCx) {
        notify_store(&store_id);
    }
}

// --- Surface Props & Events -------------------------------------------------

/// Props of the pure data-in / events-out [`GenUiSurface`] component.
#[derive(Debug, Clone, PartialEq, Props)]
pub struct GenUiSurfaceProps {
    /// Owning bot identifier (keys external `ReaderStateStore`).
    #[prop(default = SharedString::new_static("default"))]
    pub bot_id: Prop<SharedString>,
    /// Owning item key (keys external `ReaderStateStore` and deterministic `testID`s).
    #[prop(default = SharedString::new_static("item"))]
    pub item_key: Prop<SharedString>,
    /// Committed A2UI v1.0 surface snapshot (`createSurface` envelope or inner payload).
    pub surface: Prop<Option<JsonValue>>,
    /// Override only the addressed Narrative body, without changing the surface or revision.
    pub narrative_preview: Prop<Option<NarrativePreview>>,
    /// Header of each addressed Narrative or Callout. The app derives it from facts it owns, such
    /// as what the passage cites; the others keep `strings.aiInterpretation`.
    #[prop(default)]
    pub narrative_labels: Prop<Vec<NarrativeLabel>>,
    /// Independent item projection (`rev` and `acceptedActions`). Updating `acceptedActions`
    /// locks accepted forms without remounting the surface.
    pub projection: Prop<Option<SurfaceProjection>>,
    /// When `false`, every action dispatch is refused and the `Form` submit and `Confirm`
    /// confirm buttons are disabled. Inputs and `Confirm` cancel stay enabled, and toggling
    /// it keeps the mounted surface and its drafts.
    #[prop(default = true)]
    pub actions_enabled: Prop<bool>,
    /// Opaque handle ID from `ReaderStateStore.id()` (or `ReaderStateHandle::id()`).
    pub reader_state_id: Prop<Option<SharedString>>,
    /// Opaque handle ID from `NativeCatalogRegistry.id()` (or `CatalogRegistryHandle::id()`).
    /// When omitted, the built-in native Rust standard catalog is used.
    pub catalog_registry_id: Prop<Option<SharedString>>,
    /// When `true` (default), `/bindings` and `/status` are read-only for reader writes.
    #[prop(default = true)]
    pub profile: Prop<bool>,
    /// Localized standard catalog strings (defaults to clean English strings).
    pub strings: Prop<Option<StandardStrings>>,
    /// Optional host-owned Tailwind classes for `Card` surfaces (`gen-ui#58`).
    pub card_class: Prop<Option<SharedString>>,
    /// Optional host-owned typed `Style` override for `Card` surfaces.
    #[prop(default)]
    pub card_style: Prop<Style>,
    /// Optional design-system recipe overrides (`nsh-design#11` D0–D2 convergence hook).
    pub design_recipe: Prop<Option<DesignRecipe>>,
    /// Optional surface root style override.
    #[prop(default)]
    pub surface_style: Prop<Style>,
    /// Optional item-level `UpgradeRequired` info (shown in place of `surface` when set).
    pub upgrade_required: Prop<Option<UpgradeRequiredInfo>>,
    /// Hybrid TSX leaf component renderer slot (`Renderer<LeafRenderProps>`).
    pub render_leaf: Prop<Option<Renderer<LeafRenderProps>>>,
    /// Component-level error fallback slot (`Renderer<ComponentFallbackProps>`, e.g. `DataView`).
    pub render_fallback: Prop<Option<Renderer<ComponentFallbackProps>>>,
    /// Optional item-level `UpgradeRequired` custom renderer slot.
    pub render_upgrade_required: Prop<Option<Renderer<UpgradeRequiredInfo>>>,
    /// Optional Host-bound block status chrome override.
    pub render_block_status: Prop<Option<Renderer<BlockStatusInfo>>>,
}

/// Pure events-out surface events.
#[derive(Debug, Clone, PartialEq, Event)]
pub enum GenUiSurfaceEvent {
    /// Emitted when the reader submits a `Form`, confirms a `Confirm`, or a leaf dispatches an action.
    Action(SurfaceActionEvent),
    /// Emitted when the reader presses Retry on a failed Host-bound block.
    Retry(SurfaceRetryEvent),
    /// Emitted on A2UI errors, unknown components, blocked writes, or rejected model-text markup.
    Diagnostic(SurfaceDiagnosticEvent),
    /// Emitted when the reader activates a `Link` (host enforces its external URL allow-list).
    OpenLink(SurfaceOpenLinkEvent),
    /// Emitted when the reader cancels a `Confirm`.
    Dismiss(SurfaceDismissEvent),
}

// --- Parsed Surface Snapshot ------------------------------------------------

#[derive(PartialEq)]
struct ParsedSurface {
    surface_id: String,
    default_catalog_id: String,
    components_vec: Vec<Value>,
    components_by_id: BTreeMap<String, Value>,
    initial_data_model: Map<String, Value>,
}

fn parse_surface_input(raw: &Value) -> Result<ParsedSurface, String> {
    let payload: CreateSurfacePayload = if raw.get("createSurface").is_some() {
        match parse_message(raw, "") {
            Ok(A2uiMessage::CreateSurface(p)) => p,
            Ok(_) => return Err("Expected createSurface message".to_owned()),
            Err(errs) => {
                return Err(errs
                    .into_iter()
                    .map(|e| format!("{}: {}", e.pointer, e.message))
                    .collect::<Vec<_>>()
                    .join("; "));
            }
        }
    } else if raw.get("surfaceId").is_some() {
        serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?
    } else {
        return Err(
            "Surface prop must be an A2UI v1.0 createSurface message or payload".to_owned(),
        );
    };

    let components_vec = payload.components.unwrap_or_default();
    let mut components_by_id = BTreeMap::new();
    for comp in &components_vec {
        if let Some(id) = comp.get("id").and_then(Value::as_str) {
            components_by_id.insert(id.to_owned(), comp.clone());
        }
    }
    let default_catalog_id = payload
        .catalog_id
        .unwrap_or_else(|| STANDARD_CATALOG_ID.to_owned());
    let initial_data_model = payload.data_model.unwrap_or_default();

    Ok(ParsedSurface {
        surface_id: payload.surface_id,
        default_catalog_id,
        components_vec,
        components_by_id,
        initial_data_model,
    })
}

/// Props that a standard component follows in place. A new value of one of them keeps the element,
/// so text that streams in and a list that grows never remount what the reader already sees.
fn live_props(component_type: &str) -> &'static [&'static str] {
    match component_type {
        "Text" | "Narrative" | "Callout" => &["text"],
        "MetricTile" => &["valueText"],
        "Progress" => &["fraction"],
        "Column" | "Row" | "List" => &["children"],
        _ => &[],
    }
}

/// Inputs bind their own `value`, so typing never remounts the element, and resolve every other
/// prop once.
fn is_input(component_type: &str) -> bool {
    matches!(component_type, "TextField" | "ChoicePicker")
}

/// What a mounted component is built from. It is built again only when this changes.
#[derive(Clone, PartialEq)]
struct NodeShape {
    /// The component without its live props.
    raw: Value,
    /// The snapshot's data, for an input that resolves a prop other than `value` from it.
    input_data: Option<Map<String, Value>>,
    /// The Host's `/status/<componentId>`.
    block_status: Option<String>,
}

/// The Data Model of `surface` with the reader's `/ui` draft of the same revision over it.
/// Drops stored tab indices and filter options that `surface` no longer has.
fn open_data_model(
    store_id: &str,
    bot_id: &str,
    item_key: &str,
    rev: u64,
    surface: &ParsedSurface,
) -> DataModel {
    let mut model = DataModel::from_object(surface.initial_data_model.clone());
    if let Some(store) = lookup_store(store_id)
        && let Ok(mut guard) = store.lock()
    {
        guard.revalidate_components(bot_id, item_key, &surface.components_vec);
        if let Some(draft_ui) = guard.ui_draft(bot_id, item_key, rev).cloned() {
            let _ = model.set("/ui", draft_ui, false);
        }
    }
    model
}

// --- Shared Surface Runtime Context -----------------------------------------

#[derive(Clone)]
struct SurfaceEnv {
    handle_id: SharedString,
    bot_id: String,
    item_key: String,
    surface_id: String,
    rev: u64,
    profile: bool,
    store_id: SharedString,
    registry: Rc<RustCatalogRegistry>,
    default_catalog_id: String,
    /// The snapshot that shows. Each mounted component follows its own part of it.
    surface: Signal<Rc<ParsedSurface>>,
    data_model: Signal<DataModel>,
    submit_locks: Signal<SubmitLockTable>,
    reader_tick: Signal<u64>,
    component_errors: Signal<BTreeMap<String, String>>,
    narrative_preview: Prop<Option<NarrativePreview>>,
    narrative_labels: Prop<Vec<NarrativeLabel>>,
    projection: Prop<Option<SurfaceProjection>>,
    actions_enabled: Prop<bool>,
    strings: StandardStrings,
    design_recipe: Prop<Option<DesignRecipe>>,
    card_class: Prop<Option<SharedString>>,
    card_style: Prop<Style>,
    render_leaf: Option<Renderer<LeafRenderProps>>,
    render_fallback: Option<Renderer<ComponentFallbackProps>>,
    render_block_status: Option<Renderer<BlockStatusInfo>>,
    emit_action: Rc<dyn Fn(SurfaceActionEvent)>,
    emit_retry: Rc<dyn Fn(SurfaceRetryEvent)>,
    emit_diagnostic: Rc<dyn Fn(SurfaceDiagnosticEvent)>,
    emit_open_link: Rc<dyn Fn(SurfaceOpenLinkEvent)>,
    emit_dismiss: Rc<dyn Fn(SurfaceDismissEvent)>,
    reported_unknowns: Rc<RefCell<BTreeSet<String>>>,
    reported_cycles: Rc<RefCell<BTreeSet<String>>>,
    /// `component_id|error` pairs already sent as `COMPONENT_ERROR`; a fallback re-renders with
    /// its reactive scope.
    reported_component_errors: Rc<RefCell<BTreeSet<String>>>,
    input_focus: Rc<RefCell<InputFocus>>,
}

/// Which text input holds the keyboard focus, kept outside the component tree because a new
/// `rev` rebuilds every element, and a changed component its own.
#[derive(Default)]
struct InputFocus {
    builds: u64,
    /// `(build_id, input test id)`. The build tells a late blur of a replaced input from a
    /// blur of the input that took its place.
    focused: Option<(u64, String)>,
    /// Input of the replaced tree whose successor takes the focus when it is built.
    restore: Option<String>,
}

impl InputFocus {
    fn begin_tree(&mut self) {
        // An unclaimed restore stays: `Tabs` builds its panel late, so a rebuild for `projection`
        // can be replaced by the one for `surface` before the input exists.
        if let Some((_, id)) = self.focused.take() {
            self.restore = Some(id);
        }
    }

    fn next_build(&mut self) -> u64 {
        self.builds += 1;
        self.builds
    }
}

impl SurfaceEnv {
    /// Shows a newer snapshot of the same surface and revision in place. The Host's state starts
    /// over as on a new tree; the components follow by what changed in each.
    fn show(&self, surface: Rc<ParsedSurface>) {
        let model = open_data_model(
            &self.store_id,
            &self.bot_id,
            &self.item_key,
            self.rev,
            &surface,
        );
        self.reported_unknowns.borrow_mut().clear();
        self.reported_cycles.borrow_mut().clear();
        self.reported_component_errors.borrow_mut().clear();
        batch(|| {
            if self.data_model.with_untracked(|m| *m != model) {
                self.data_model.set(model);
            }
            self.submit_locks.set(SubmitLockTable::new());
            self.component_errors.set(BTreeMap::new());
            self.surface.set(surface);
        });
    }

    /// What `component_id` is built from, or `None` while the snapshot does not have it.
    fn node_shape(&self, component_id: &str) -> Option<NodeShape> {
        self.surface.with(|s| {
            let mut raw = s.components_by_id.get(component_id)?.clone();
            let mut input_data = None;
            let builtin = raw
                .get("component")
                .and_then(Value::as_str)
                .filter(|kind| {
                    let implementation = self.registry.lookup(self.catalog_id_of(&raw), kind);
                    matches!(
                        implementation,
                        Some((ComponentImplKind::BuiltinStandard, _))
                    )
                })
                .map(|kind| (live_props(kind), is_input(kind)));
            if let (Some((props, input)), Some(obj)) = (builtin, raw.as_object_mut()) {
                if input
                    && obj
                        .iter()
                        .any(|(k, v)| k != "value" && is_dynamic_render_prop(k, v))
                {
                    input_data = Some(s.initial_data_model.clone());
                }
                // A child template keeps its own keyed rows; only a list of ids is live.
                obj.retain(|key, v| {
                    !props.contains(&key.as_str()) || (key == "children" && !v.is_array())
                });
            }
            let block_status = s
                .initial_data_model
                .get("status")
                .and_then(|status| status.pointer(&format!("/{component_id}")))
                .and_then(Value::as_str)
                .map(str::to_owned);
            Some(NodeShape {
                raw,
                input_data,
                block_status,
            })
        })
    }

    fn catalog_id_of<'a>(&'a self, raw: &'a Value) -> &'a str {
        raw.get("@catalogId")
            .and_then(Value::as_str)
            .unwrap_or(&self.default_catalog_id)
    }

    /// Every resolved prop of `component_id` now, for a fallback that shows the component's data.
    fn resolved_props_untracked(
        &self,
        component_id: &str,
        data_path: &str,
        index: Option<TemplateIndex>,
    ) -> Value {
        self.surface.with_untracked(|s| {
            let raw = s.components_by_id.get(component_id).unwrap_or(&Value::Null);
            self.data_model.with_untracked(|model| {
                resolve_component_props(
                    raw,
                    model,
                    data_path,
                    index.map(TemplateIndex::get_untracked),
                )
            })
        })
    }

    fn write_data_path(&self, resolved_path: &str, value: Value) -> Result<bool, String> {
        if self.profile
            && (path_matches_prefix(resolved_path, "/bindings")
                || path_matches_prefix(resolved_path, "/status"))
        {
            (self.emit_diagnostic)(SurfaceDiagnosticEvent {
                kind: DiagnosticKind::WriteBlocked,
                surface_id: Some(SharedString::from(self.surface_id.clone())),
                component_id: None,
                code: Some(SharedString::new_static("WRITE_BLOCKED")),
                message: Some(SharedString::from(format!(
                    "Reader write to Host-owned path '{resolved_path}' blocked under profile mode"
                ))),
                path: Some(SharedString::from(resolved_path.to_owned())),
                prop: None,
                offset: None,
                component_type: None,
            });
            return Ok(false);
        }

        let binding = DataBinding {
            path: resolved_path.to_owned(),
        };
        let policy: &AdmissionPolicy = self.registry.policy();
        let mut write_result: Result<String, String> = Ok(String::new());
        let mut updated_ui: Option<Value> = None;

        self.data_model.update(
            |model| match write_binding(model, &binding, "/", value, policy) {
                Ok(written_path) => {
                    if path_matches_prefix(&written_path, "/ui")
                        && let Ok(Some(ui_val)) = model.get("/ui")
                    {
                        updated_ui = Some(ui_val.clone());
                    }
                    write_result = Ok(written_path);
                }
                Err(err) => {
                    write_result = Err(err.message);
                }
            },
        );

        match write_result {
            Ok(_) => {
                if let Some(ui) = updated_ui
                    && let Some(store) = lookup_store(&self.store_id)
                    && let Ok(mut guard) = store.lock()
                {
                    guard.set_ui_draft(&self.bot_id, &self.item_key, self.rev, ui);
                }
                Ok(true)
            }
            Err(msg) => {
                (self.emit_diagnostic)(SurfaceDiagnosticEvent {
                    kind: DiagnosticKind::WriteBlocked,
                    surface_id: Some(SharedString::from(self.surface_id.clone())),
                    component_id: None,
                    code: Some(SharedString::new_static("WRITE_BLOCKED")),
                    message: Some(SharedString::from(msg)),
                    path: Some(SharedString::from(resolved_path.to_owned())),
                    prop: None,
                    offset: None,
                    component_type: None,
                });
                Ok(false)
            }
        }
    }

    fn is_component_locked(&self, component_id: &str) -> bool {
        let accepted = self.projection.with(|p| {
            p.as_ref().is_some_and(|proj| {
                proj.accepted_actions
                    .iter()
                    .any(|a| a.source_component_id.as_str() == component_id)
            })
        });
        if accepted {
            return true;
        }
        self.submit_locks
            .with(|locks| locks.state(component_id).is_some())
    }

    fn dispatch_resolved_action(&self, component_id: &str, name: &str, context: Value) {
        if !self.actions_enabled.get_untracked() || self.is_component_locked(component_id) {
            return;
        }
        let policy = self.registry.policy();
        let mut locked_ok = true;
        self.submit_locks.update(|locks| {
            if locks
                .record_submit(
                    component_id,
                    SubmitOutcome::Sent,
                    policy,
                    Some(&self.surface_id),
                )
                .is_err()
            {
                locked_ok = false;
            }
        });
        if !locked_ok {
            return;
        }
        (self.emit_action)(SurfaceActionEvent {
            bot_id: SharedString::from(self.bot_id.clone()),
            item_key: SharedString::from(self.item_key.clone()),
            rev: self.rev,
            surface_id: SharedString::from(self.surface_id.clone()),
            name: SharedString::from(name.to_owned()),
            source_component_id: SharedString::from(component_id.to_owned()),
            context,
        });
    }

    fn read_reader_value(&self, component_id: &str) -> Option<Value> {
        let store = lookup_store(&self.store_id)?;
        let guard = store.lock().ok()?;
        guard
            .get(&self.bot_id, &self.item_key, component_id)
            .cloned()
    }

    fn write_reader_value(&self, component_id: &str, value: Value) {
        if let Some(store) = lookup_store(&self.store_id)
            && let Ok(mut guard) = store.lock()
        {
            guard.set(&self.bot_id, &self.item_key, component_id, value);
        }
        notify_store(&self.store_id);
    }

    fn current_filter_selection(&self) -> BTreeMap<String, String> {
        let _ = self.reader_tick.get();
        let store = lookup_store(&self.store_id);
        self.surface.with(|surface| {
            if let Some(store) = store
                && let Ok(guard) = store.lock()
            {
                return selection_of(&surface.components_vec, |comp_id| {
                    guard.get(&self.bot_id, &self.item_key, comp_id)
                });
            }
            selection_of(&surface.components_vec, |_| None)
        })
    }

    fn emit_unknown_once(&self, component_id: &str, component_type: &str) {
        let key = format!("{}|{}|{}", self.surface_id, component_id, component_type);
        if self.reported_unknowns.borrow_mut().insert(key) {
            (self.emit_diagnostic)(SurfaceDiagnosticEvent {
                kind: DiagnosticKind::UnknownComponent,
                surface_id: Some(SharedString::from(self.surface_id.clone())),
                component_id: Some(SharedString::from(component_id.to_owned())),
                code: Some(SharedString::new_static("UNKNOWN_COMPONENT")),
                message: Some(SharedString::from(format!(
                    "Unknown component type '{component_type}' for component '{component_id}'"
                ))),
                path: None,
                prop: None,
                offset: None,
                component_type: Some(SharedString::from(component_type.to_owned())),
            });
        }
    }

    fn emit_component_error_once(&self, component_id: &str, component_type: &str, error: &str) {
        let key = format!("{component_id}|{error}");
        if self.reported_component_errors.borrow_mut().insert(key) {
            (self.emit_diagnostic)(SurfaceDiagnosticEvent {
                kind: DiagnosticKind::A2uiError,
                surface_id: Some(SharedString::from(self.surface_id.clone())),
                component_id: Some(SharedString::from(component_id.to_owned())),
                code: Some(SharedString::new_static("COMPONENT_ERROR")),
                message: Some(SharedString::from(error.to_owned())),
                path: None,
                prop: None,
                offset: None,
                component_type: Some(SharedString::from(component_type.to_owned())),
            });
        }
    }

    fn emit_cycle_once(&self, component_id: &str) {
        let key = format!("{}|{}", self.surface_id, component_id);
        if self.reported_cycles.borrow_mut().insert(key) {
            (self.emit_diagnostic)(SurfaceDiagnosticEvent {
                kind: DiagnosticKind::CyclicReference,
                surface_id: Some(SharedString::from(self.surface_id.clone())),
                component_id: Some(SharedString::from(component_id.to_owned())),
                code: Some(SharedString::new_static("CYCLIC_REFERENCE")),
                message: Some(SharedString::from(format!(
                    "Cyclic component reference detected at component '{component_id}'"
                ))),
                path: None,
                prop: None,
                offset: None,
                component_type: None,
            });
        }
    }
}

/// Template repeater row index (static for imperative native child calls, reactive for keyed `each`).
#[derive(Clone, Copy)]
pub(crate) enum TemplateIndex {
    Static(usize),
    Reactive(ReadSignal<usize>),
}

impl TemplateIndex {
    pub(crate) fn get(self) -> usize {
        match self {
            Self::Static(i) => i,
            Self::Reactive(sig) => sig.get(),
        }
    }

    pub(crate) fn get_untracked(self) -> usize {
        match self {
            Self::Static(i) => i,
            Self::Reactive(sig) => sig.get_untracked(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct TemplateEntry {
    key: String,
    data_path: String,
}

/// Per-node render context shared between `surface.rs` and `standard_catalog.rs`.
#[derive(Clone)]
pub(crate) struct NodeRenderCtx {
    env: Rc<SurfaceEnv>,
    pub(crate) surface_id: String,
    pub(crate) component_id: String,
    pub(crate) component_type: String,
    pub(crate) test_id: String,
    pub(crate) data_path: String,
    pub(crate) template_index: Option<TemplateIndex>,
    pub(crate) raw: Value,
    pub(crate) props: Value,
    pub(crate) schema: Option<Value>,
    pub(crate) accessibility: LeafAccessibility,
    pub(crate) strings: StandardStrings,
    pub(crate) form_locked: Rc<dyn Fn() -> bool>,
    ancestors: Rc<BTreeSet<String>>,
    /// Identifies this build of the component in `InputFocus::focused`.
    build_id: u64,
}

impl NodeRenderCtx {
    /// Whether this input replaces the one that held the focus before it was rebuilt, on its own
    /// or with the tree.
    pub(crate) fn take_restored_focus(&self) -> bool {
        let mut focus = self.env.input_focus.borrow_mut();
        let restored = focus.restore.as_deref() == Some(self.test_id.as_str())
            || focus
                .focused
                .as_ref()
                .is_some_and(|(_, id)| *id == self.test_id);
        if restored {
            // Recorded now, not on the focus event: `surface` and `projection` often change one
            // after the other, and the second rebuild runs before that event arrives.
            focus.focused = Some((self.build_id, self.test_id.clone()));
            focus.restore = None;
        }
        restored
    }

    pub(crate) fn input_focused(&self) {
        let mut focus = self.env.input_focus.borrow_mut();
        focus.focused = Some((self.build_id, self.test_id.clone()));
        focus.restore = None;
    }

    pub(crate) fn input_blurred(&self) {
        let mut focus = self.env.input_focus.borrow_mut();
        if focus
            .focused
            .as_ref()
            .is_some_and(|(build, id)| *build == self.build_id && *id == self.test_id)
        {
            focus.focused = None;
        }
    }

    /// The resolved value of one of the component's [`live_props`], which follows the snapshot and
    /// the Data Model while the element stays mounted.
    pub(crate) fn live_prop(&self, name: &'static str) -> Memo<Option<Value>> {
        let env = Rc::clone(&self.env);
        let component_id = self.component_id.clone();
        let data_path = self.data_path.clone();
        let index = self.template_index;
        computed(move || {
            let value = env.surface.with(|s| {
                let raw = s.components_by_id.get(&component_id)?;
                raw.get(name).cloned()
            })?;
            if !contains_dynamic_expr(&value) {
                return Some(value);
            }
            env.data_model.with(|data_model| {
                Some(resolve_recursive(
                    &value,
                    &EvalContext {
                        data_model,
                        context_path: &data_path,
                        index: index.map(TemplateIndex::get),
                    },
                ))
            })
        })
    }

    pub(crate) fn narrative_prefix(&self) -> Memo<Option<SharedString>> {
        let preview = self.env.narrative_preview;
        let surface_id = self.surface_id.clone();
        let component_id = self.component_id.clone();
        computed(move || {
            preview.with(|p| {
                p.as_ref()
                    .filter(|p| {
                        p.surface_id.as_str() == surface_id
                            && p.component_id.as_str() == component_id
                    })
                    .map(|p| p.text.clone())
            })
        })
    }

    /// The header this passage shows: its own label when the app gave one, else the shared one.
    pub(crate) fn narrative_label(&self) -> Memo<SharedString> {
        let labels = self.env.narrative_labels;
        let component_id = self.component_id.clone();
        let shared = self.strings.ai_interpretation.clone();
        computed(move || {
            labels.with(|labels| {
                labels
                    .iter()
                    .find(|l| l.component_id.as_str() == component_id && !l.label.is_empty())
                    .map_or_else(|| shared.clone(), |l| l.label.clone())
            })
        })
    }

    pub(crate) fn design_recipe_prop(&self) -> Prop<Option<DesignRecipe>> {
        self.env.design_recipe
    }

    pub(crate) fn card_class_prop(&self) -> Prop<Option<SharedString>> {
        self.env.card_class
    }

    pub(crate) fn card_style_prop(&self) -> Prop<Style> {
        self.env.card_style
    }

    pub(crate) fn has_dynamic_accessibility(&self) -> bool {
        self.raw
            .get("@accessibility")
            .is_some_and(contains_dynamic_expr)
    }

    pub(crate) fn resolve_accessibility_reactive(&self) -> LeafAccessibility {
        let idx = self.template_index.map(TemplateIndex::get);
        self.env
            .data_model
            .with(|m| resolve_accessibility(&self.raw, m, &self.data_path, idx))
    }

    pub(crate) fn with_form_locked(&self, locked: Rc<dyn Fn() -> bool>) -> Self {
        let mut next = self.clone();
        next.form_locked = locked;
        next
    }

    pub(crate) fn track_reader_state(&self) {
        let _ = self.env.reader_tick.get();
    }

    pub(crate) fn read_reader_value(&self) -> Option<Value> {
        self.env.read_reader_value(&self.component_id)
    }

    pub(crate) fn write_reader_value(&self, value: Value) {
        self.env.write_reader_value(&self.component_id, value);
    }

    pub(crate) fn read_binding_reactive(&self, binding: &DataBinding) -> Option<Value> {
        self.env.data_model.with(|m| {
            read_binding(m, binding, &self.data_path)
                .ok()
                .flatten()
                .cloned()
        })
    }

    pub(crate) fn read_binding_untracked(&self, binding: &DataBinding) -> Option<Value> {
        self.env.data_model.with_untracked(|m| {
            read_binding(m, binding, &self.data_path)
                .ok()
                .flatten()
                .cloned()
        })
    }

    pub(crate) fn write_binding_value(&self, binding: &DataBinding, value: Value) -> bool {
        let resolved = resolve_data_path(&binding.path, &self.data_path);
        self.env.write_data_path(&resolved, value).unwrap_or(false)
    }

    pub(crate) fn is_component_locked(&self, component_id: &str) -> bool {
        self.env.is_component_locked(component_id)
    }

    pub(crate) fn emit_diagnostic(&self, diag: SurfaceDiagnosticEvent) {
        (self.env.emit_diagnostic)(diag);
    }

    /// Reactive read of the `actions_enabled` prop.
    pub(crate) fn actions_enabled(&self) -> bool {
        self.env.actions_enabled.get()
    }

    pub(crate) fn emit_dismiss(&self) {
        (self.env.emit_dismiss)(SurfaceDismissEvent {
            bot_id: SharedString::from(self.env.bot_id.clone()),
            item_key: SharedString::from(self.env.item_key.clone()),
            rev: self.env.rev,
            surface_id: SharedString::from(self.surface_id.clone()),
            source_component_id: SharedString::from(self.component_id.clone()),
        });
    }

    pub(crate) fn emit_open_link(&self, url: &str) {
        (self.env.emit_open_link)(SurfaceOpenLinkEvent {
            surface_id: SharedString::from(self.surface_id.clone()),
            component_id: SharedString::from(self.component_id.clone()),
            url: SharedString::from(url.to_owned()),
        });
    }

    pub(crate) fn dispatch_component_action(&self, action_prop: &str) {
        let Some(action) = self.raw.get(action_prop) else {
            return;
        };
        let Some(event) = action.get("event").and_then(Value::as_object) else {
            self.emit_diagnostic(SurfaceDiagnosticEvent {
                kind: DiagnosticKind::A2uiError,
                surface_id: Some(SharedString::from(self.surface_id.clone())),
                component_id: Some(SharedString::from(self.component_id.clone())),
                code: Some(SharedString::new_static("UNSUPPORTED_ACTION")),
                message: Some(SharedString::new_static(
                    "Only `event` actions are supported; this action was not sent",
                )),
                path: None,
                prop: Some(SharedString::from(action_prop.to_owned())),
                offset: None,
                component_type: Some(SharedString::from(self.component_type.clone())),
            });
            return;
        };
        let Some(name) = event.get("name").and_then(Value::as_str) else {
            return;
        };
        let mut resolved_ctx = Map::new();
        if let Some(ctx_obj) = event.get("context").and_then(Value::as_object) {
            let model = self.env.data_model.get_untracked();
            let eval_cx = EvalContext {
                data_model: &model,
                context_path: &self.data_path,
                index: self.template_index.map(TemplateIndex::get_untracked),
            };
            for (k, v) in ctx_obj {
                let resolved = evaluate_dynamic_value(v, &eval_cx)
                    .ok()
                    .flatten()
                    .unwrap_or(Value::Null);
                resolved_ctx.insert(k.clone(), resolved);
            }
        }
        self.env
            .dispatch_resolved_action(&self.component_id, name, Value::Object(resolved_ctx));
    }

    pub(crate) fn render_child(
        &self,
        child_id: &str,
        data_path: &str,
        template_index: Option<TemplateIndex>,
    ) -> AnyElement {
        render_node(
            Rc::clone(&self.env),
            child_id,
            data_path,
            template_index,
            Rc::clone(&self.form_locked),
            Rc::clone(&self.ancestors),
        )
    }

    /// The children of a container whose `children` is a live prop. A child stays mounted while
    /// the list around it changes.
    pub(crate) fn render_live_children(&self) -> Vec<AnyElement> {
        // Only a template is left in the shape; a list of ids is live.
        if let Some(template) = self.raw.get("children") {
            return self.render_child_list(template);
        }
        let children = self.live_prop("children");
        let node = self.clone();
        vec![each(
            move || -> Vec<(String, usize)> {
                let mut seen = BTreeMap::new();
                children.with(|c| {
                    c.as_ref()
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(|id| {
                            let nth = seen.entry(id.to_owned()).or_insert(0);
                            *nth += 1;
                            (id.to_owned(), *nth)
                        })
                        .collect()
                })
            },
            Clone::clone,
            move |child: ReadSignal<(String, usize)>, _: ReadSignal<usize>| {
                let (id, _) = child.get_untracked();
                node.render_child(&id, &node.data_path, node.template_index)
            },
        )]
    }

    pub(crate) fn render_child_list(&self, children_val: &Value) -> Vec<AnyElement> {
        if let Some(arr) = children_val.as_array() {
            return arr
                .iter()
                .filter_map(Value::as_str)
                .map(|cid| self.render_child(cid, &self.data_path, self.template_index))
                .collect();
        }
        if let Some(obj) = children_val.as_object()
            && let Some(template_comp_id) = obj.get("componentId").and_then(Value::as_str)
            && let Some(raw_path) = obj.get("path").and_then(Value::as_str)
        {
            let resolved_list_path = resolve_data_path(raw_path, &self.data_path);
            let env_items = Rc::clone(&self.env);
            let env_row = Rc::clone(&self.env);
            let tpl_id = template_comp_id.to_owned();
            let form_locked = Rc::clone(&self.form_locked);
            let ancestors = Rc::clone(&self.ancestors);
            return vec![each(
                move || -> Vec<TemplateEntry> {
                    env_items.data_model.with(|model| {
                        match model.get(&resolved_list_path).ok().flatten() {
                            Some(Value::Array(arr)) => (0..arr.len())
                                .map(|idx| {
                                    let p = if resolved_list_path == "/" {
                                        format!("/{idx}")
                                    } else {
                                        format!("{resolved_list_path}/{idx}")
                                    };
                                    TemplateEntry {
                                        key: p.clone(),
                                        data_path: p,
                                    }
                                })
                                .collect(),
                            Some(Value::Object(map)) => map
                                .keys()
                                .map(|key| {
                                    let escaped = key.replace('~', "~0").replace('/', "~1");
                                    let p = if resolved_list_path == "/" {
                                        format!("/{escaped}")
                                    } else {
                                        format!("{resolved_list_path}/{escaped}")
                                    };
                                    TemplateEntry {
                                        key: p.clone(),
                                        data_path: p,
                                    }
                                })
                                .collect(),
                            _ => Vec::new(),
                        }
                    })
                },
                |entry: &TemplateEntry| entry.key.clone(),
                move |entry_sig: ReadSignal<TemplateEntry>, idx_sig: ReadSignal<usize>| {
                    let entry = entry_sig.get_untracked();
                    render_node(
                        Rc::clone(&env_row),
                        &tpl_id,
                        &entry.data_path,
                        Some(TemplateIndex::Reactive(idx_sig)),
                        Rc::clone(&form_locked),
                        Rc::clone(&ancestors),
                    )
                },
            )];
        }
        Vec::new()
    }
}

/// Computes the deterministic A2UI test ID (`a2ui-<itemKey>-<componentId>` or scoped template suffix).
#[must_use]
pub fn make_test_id(item_key: &str, component_id: &str, data_path: &str) -> String {
    if !data_path.is_empty() && data_path != "/" {
        let mut suffix = String::with_capacity(data_path.len());
        let mut prev_underscore = false;
        for ch in data_path.chars() {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                suffix.push(ch);
                prev_underscore = false;
            } else if !prev_underscore {
                suffix.push('_');
                prev_underscore = true;
            }
        }
        let trimmed = suffix.trim_matches('_');
        if !trimmed.is_empty() {
            return format!("a2ui-{item_key}-{component_id}-{trimmed}");
        }
    }
    format!("a2ui-{item_key}-{component_id}")
}

/// Resolves all non-reserved properties of a raw component instance against `model` at `context_path`.
#[must_use]
pub fn resolve_component_props(
    raw: &Value,
    model: &DataModel,
    context_path: &str,
    index: Option<usize>,
) -> Value {
    let Some(obj) = raw.as_object() else {
        return Value::Object(Map::new());
    };
    let eval_cx = EvalContext {
        data_model: model,
        context_path,
        index,
    };
    let mut out = Map::new();
    for (key, val) in obj {
        if matches!(
            key.as_str(),
            "id" | "component" | "@catalogId" | "@accessibility" | "@metadata" | "@checks"
        ) {
            continue;
        }
        let resolved = resolve_recursive(val, &eval_cx);
        out.insert(key.clone(), resolved);
    }
    Value::Object(out)
}

fn resolve_recursive(val: &Value, eval_cx: &EvalContext<'_>) -> Value {
    if gen_ui_core::binding::is_data_binding(val) || gen_ui_core::expressions::is_function_call(val)
    {
        return evaluate_dynamic_value(val, eval_cx)
            .ok()
            .flatten()
            .unwrap_or(Value::Null);
    }
    match val {
        Value::Array(arr) => {
            Value::Array(arr.iter().map(|v| resolve_recursive(v, eval_cx)).collect())
        }
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), resolve_recursive(v, eval_cx)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Evaluates A2UI v1.0 `@accessibility` attributes (`label`, `description`, `live`, `hidden`)
/// against `model` at `context_path`. Falls back to legacy `"liveRegion"` if `"live"` is absent.
#[must_use]
pub fn resolve_accessibility(
    raw: &Value,
    model: &DataModel,
    context_path: &str,
    index: Option<usize>,
) -> LeafAccessibility {
    let Some(a11y) = raw.get("@accessibility").and_then(Value::as_object) else {
        return LeafAccessibility::default();
    };
    let eval_cx = EvalContext {
        data_model: model,
        context_path,
        index,
    };
    let eval_str = |key: &str| -> Option<SharedString> {
        let v = a11y.get(key)?;
        let resolved = evaluate_dynamic_value(v, &eval_cx).ok().flatten()?;
        resolved.as_str().map(|s| SharedString::from(s.to_owned()))
    };
    let hidden = a11y
        .get("hidden")
        .and_then(|v| evaluate_dynamic_value(v, &eval_cx).ok().flatten())
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    LeafAccessibility {
        label: eval_str("label"),
        description: eval_str("description"),
        live_region: eval_str("live").or_else(|| eval_str("liveRegion")),
        hidden,
    }
}

/// Returns whether a raw component instance has any dynamic `@path`/`@call` render properties.
#[must_use]
pub fn contains_dynamic_render_props(raw: &Value) -> bool {
    let Some(obj) = raw.as_object() else {
        return false;
    };
    obj.iter().any(|(k, v)| is_dynamic_render_prop(k, v))
}

fn is_dynamic_render_prop(name: &str, value: &Value) -> bool {
    !matches!(
        name,
        "id" | "component"
            | "@catalogId"
            | "@metadata"
            | "@checks"
            | "action"
            | "children"
            | "child"
            | "visibleWhen"
    ) && contains_dynamic_expr(value)
}

fn contains_dynamic_expr(val: &Value) -> bool {
    if gen_ui_core::binding::is_data_binding(val) || gen_ui_core::expressions::is_function_call(val)
    {
        return true;
    }
    match val {
        Value::Array(arr) => arr.iter().any(contains_dynamic_expr),
        Value::Object(map) => map.values().any(contains_dynamic_expr),
        _ => false,
    }
}

fn render_node(
    env: Rc<SurfaceEnv>,
    component_id: &str,
    data_path: &str,
    template_index: Option<TemplateIndex>,
    form_locked: Rc<dyn Fn() -> bool>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    // Guard against cyclic component graphs (fail closed with diagnostic, takes no layout).
    if ancestors.contains(component_id) {
        env.emit_cycle_once(component_id);
        return view().into_element();
    }
    let shape = {
        let env = Rc::clone(&env);
        let component_id = component_id.to_owned();
        computed(move || env.node_shape(&component_id))
    };
    let component_id = component_id.to_owned();
    let data_path = data_path.to_owned();
    dynamic(move || {
        let Some(shape) = shape.get() else {
            return view().into_element();
        };
        untracked(|| {
            render_shaped_node(
                Rc::clone(&env),
                &component_id,
                &data_path,
                template_index,
                &shape,
                Rc::clone(&form_locked),
                Rc::clone(&ancestors),
            )
        })
    })
}

fn render_shaped_node(
    env: Rc<SurfaceEnv>,
    component_id: &str,
    data_path: &str,
    template_index: Option<TemplateIndex>,
    shape: &NodeShape,
    form_locked: Rc<dyn Fn() -> bool>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let raw = &shape.raw;
    let Some(component_type) = raw
        .get("component")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return view().into_element();
    };
    let catalog_id = env.catalog_id_of(raw).to_owned();

    let Some((impl_kind, schema_meta)) = env.registry.lookup(&catalog_id, &component_type) else {
        env.emit_unknown_once(component_id, &component_type);
        return view().into_element();
    };
    let impl_kind = impl_kind.clone();
    let schema = schema_meta.map(|m| m.schema.clone());

    let mut next_ancestors = (*ancestors).clone();
    next_ancestors.insert(component_id.to_owned());
    let next_ancestors = Rc::new(next_ancestors);

    render_resolved_component(
        env,
        component_id,
        &component_type,
        &catalog_id,
        data_path,
        template_index,
        shape,
        &impl_kind,
        &schema,
        form_locked,
        next_ancestors,
    )
}

#[allow(clippy::too_many_arguments)]
fn render_resolved_component(
    env: Rc<SurfaceEnv>,
    component_id: &str,
    component_type: &str,
    catalog_id: &str,
    data_path: &str,
    template_index: Option<TemplateIndex>,
    shape: &NodeShape,
    impl_kind: &ComponentImplKind,
    schema: &Option<Value>,
    form_locked: Rc<dyn Fn() -> bool>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let test_id = make_test_id(&env.item_key, component_id, data_path);

    // Reactive visibility check for components carrying `visibleWhen`.
    if let Some(vw_val) = shape.raw.get("visibleWhen").filter(|v| !v.is_null()) {
        let Ok(rule) = validate_visible_when(vw_val, "/visibleWhen") else {
            return view().into_element();
        };
        let env_vis = Rc::clone(&env);
        let env_body = Rc::clone(&env);
        let cid = component_id.to_owned();
        let ctype = component_type.to_owned();
        let cat_id = catalog_id.to_owned();
        let dp = data_path.to_owned();
        let shape_clone = shape.clone();
        let kind_clone = impl_kind.clone();
        let schema_clone = schema.clone();
        return when(
            move || {
                let selection = env_vis.current_filter_selection();
                is_visible(Some(&rule), &selection)
            },
            move || {
                render_visible_component(
                    Rc::clone(&env_body),
                    &cid,
                    &ctype,
                    &cat_id,
                    &test_id,
                    &dp,
                    template_index,
                    &shape_clone,
                    &kind_clone,
                    &schema_clone,
                    Rc::clone(&form_locked),
                    Rc::clone(&ancestors),
                )
            },
        )
        .into_element();
    }

    render_visible_component(
        env,
        component_id,
        component_type,
        catalog_id,
        &test_id,
        data_path,
        template_index,
        shape,
        impl_kind,
        schema,
        form_locked,
        ancestors,
    )
}

#[allow(clippy::too_many_arguments)]
fn render_visible_component(
    env: Rc<SurfaceEnv>,
    component_id: &str,
    component_type: &str,
    catalog_id: &str,
    test_id: &str,
    data_path: &str,
    template_index: Option<TemplateIndex>,
    shape: &NodeShape,
    impl_kind: &ComponentImplKind,
    schema: &Option<Value>,
    form_locked: Rc<dyn Fn() -> bool>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let make_inner = {
        let env = Rc::clone(&env);
        let cid = component_id.to_owned();
        let ctype = component_type.to_owned();
        let cat_id = catalog_id.to_owned();
        let tid = test_id.to_owned();
        let dp = data_path.to_owned();
        let raw_c = shape.raw.clone();
        let block_status = shape.block_status.clone();
        let kind_c = impl_kind.clone();
        let schema_c = schema.clone();
        let fl = Rc::clone(&form_locked);
        let anc = Rc::clone(&ancestors);

        move || -> AnyElement {
            // Check if a component-level fallback error was explicitly reported for this component.
            let explicit_error = env.component_errors.with(|m| m.get(&cid).cloned());
            if let Some(err_msg) = explicit_error {
                let resolved_props = env.resolved_props_untracked(&cid, &dp, template_index);
                return render_component_fallback(
                    &env,
                    &cat_id,
                    &ctype,
                    &cid,
                    &tid,
                    &err_msg,
                    resolved_props,
                );
            }

            // Construct inside NSH `catch_error` so panics during component render trigger fallback.
            let env_el = Rc::clone(&env);
            let cat_el = cat_id.clone();
            let ctype_el = ctype.clone();
            let cid_el = cid.clone();
            let tid_el = tid.clone();
            let dp_el = dp.clone();
            let raw_el = raw_c.clone();
            let kind_el = kind_c.clone();
            let schema_el = schema_c.clone();
            let fl_el = Rc::clone(&fl);
            let anc_el = Rc::clone(&anc);

            let env_fb = Rc::clone(&env);
            let cat_fb = cat_id.clone();
            let ctype_fb = ctype.clone();
            let cid_fb = cid.clone();
            let tid_fb = tid.clone();
            let dp_fb = dp.clone();
            let guarded = catch_error(
                move || match &kind_el {
                    ComponentImplKind::BuiltinStandard => {
                        // Standard components with dynamic `@path`/`@call` re-evaluate inside a
                        // fine-grained `dynamic` wrapper, except inputs.
                        let has_dynamic =
                            !is_input(&ctype_el) && contains_dynamic_render_props(&raw_el);
                        if has_dynamic {
                            let env_d = Rc::clone(&env_el);
                            let cid_d = cid_el.clone();
                            let ctype_d = ctype_el.clone();
                            let tid_d = tid_el.clone();
                            let dp_d = dp_el.clone();
                            let raw_d = raw_el.clone();
                            let schema_d = schema_el.clone();
                            let fl_d = Rc::clone(&fl_el);
                            let anc_d = Rc::clone(&anc_el);
                            dynamic(move || {
                                let model = env_d.data_model.get();
                                let idx = template_index.map(TemplateIndex::get);
                                let resolved_props =
                                    resolve_component_props(&raw_d, &model, &dp_d, idx);
                                let a11y = resolve_accessibility(&raw_d, &model, &dp_d, idx);
                                let ctx = build_node_ctx(
                                    Rc::clone(&env_d),
                                    &cid_d,
                                    &ctype_d,
                                    &tid_d,
                                    &dp_d,
                                    template_index,
                                    raw_d.clone(),
                                    resolved_props,
                                    schema_d.clone(),
                                    a11y,
                                    Rc::clone(&fl_d),
                                    Rc::clone(&anc_d),
                                );
                                render_standard_component(&ctx)
                            })
                        } else {
                            let model = env_el.data_model.get_untracked();
                            let idx = template_index.map(TemplateIndex::get_untracked);
                            let resolved_props =
                                resolve_component_props(&raw_el, &model, &dp_el, idx);
                            let a11y = resolve_accessibility(&raw_el, &model, &dp_el, idx);
                            let ctx = build_node_ctx(
                                Rc::clone(&env_el),
                                &cid_el,
                                &ctype_el,
                                &tid_el,
                                &dp_el,
                                template_index,
                                raw_el.clone(),
                                resolved_props,
                                schema_el.clone(),
                                a11y,
                                Rc::clone(&fl_el),
                                Rc::clone(&anc_el),
                            );
                            render_standard_component(&ctx)
                        }
                    }
                    ComponentImplKind::Native(renderer_fn) => {
                        let renderer_fn = Arc::clone(renderer_fn);
                        let env_n = Rc::clone(&env_el);
                        let cid_n = cid_el.clone();
                        let ctype_n = ctype_el.clone();
                        let cat_n = cat_el.clone();
                        let tid_n = tid_el.clone();
                        let dp_n = dp_el.clone();
                        let raw_n = raw_el.clone();
                        let schema_n = schema_el.clone();
                        let fl_n = Rc::clone(&fl_el);
                        let anc_n = Rc::clone(&anc_el);
                        let is_dynamic = contains_dynamic_render_props(&raw_el);
                        let render_once = move || {
                            let model = if is_dynamic {
                                env_n.data_model.get()
                            } else {
                                env_n.data_model.get_untracked()
                            };
                            let idx = if is_dynamic {
                                template_index.map(TemplateIndex::get)
                            } else {
                                template_index.map(TemplateIndex::get_untracked)
                            };
                            let resolved_props =
                                resolve_component_props(&raw_n, &model, &dp_n, idx);
                            let a11y = resolve_accessibility(&raw_n, &model, &dp_n, idx);
                            let node_ctx = Rc::new(build_node_ctx(
                                Rc::clone(&env_n),
                                &cid_n,
                                &ctype_n,
                                &tid_n,
                                &dp_n,
                                template_index,
                                raw_n.clone(),
                                resolved_props.clone(),
                                schema_n.clone(),
                                a11y.clone(),
                                Rc::clone(&fl_n),
                                Rc::clone(&anc_n),
                            ));
                            let render_child_fn =
                                |child_id: &str, path: &str, idx: Option<usize>| {
                                    node_ctx.render_child(
                                        child_id,
                                        path,
                                        idx.map(TemplateIndex::Static),
                                    )
                                };
                            let render_child_list_fn =
                                |val: &Value| node_ctx.render_child_list(val);
                            let reader_val_fn = || node_ctx.read_reader_value();
                            let set_reader_val_fn = |v: Value| node_ctx.write_reader_value(v);
                            let write_bind_fn = |prop_name: &str, v: Value| {
                                raw_n
                                    .get(prop_name)
                                    .and_then(|b| {
                                        gen_ui_core::binding::parse_data_binding(b, prop_name).ok()
                                    })
                                    .is_some_and(|b| node_ctx.write_binding_value(&b, v))
                            };
                            let dispatch_fn: Rc<dyn Fn(&str)> = {
                                let node_ctx = Rc::clone(&node_ctx);
                                Rc::new(move |action_prop: &str| {
                                    node_ctx.dispatch_component_action(action_prop);
                                })
                            };
                            let open_link_fn: Rc<dyn Fn(&str)> = {
                                let node_ctx = Rc::clone(&node_ctx);
                                Rc::new(move |url: &str| node_ctx.emit_open_link(url))
                            };
                            let diag_fn: Rc<dyn Fn(SurfaceDiagnosticEvent)> = {
                                let node_ctx = Rc::clone(&node_ctx);
                                Rc::new(move |d: SurfaceDiagnosticEvent| {
                                    node_ctx.emit_diagnostic(d)
                                })
                            };
                            let accepted_fn = || node_ctx.is_component_locked(&cid_n);

                            let native_cx = NativeRenderContext {
                                bot_id: &env_n.bot_id,
                                item_key: &env_n.item_key,
                                surface_id: &env_n.surface_id,
                                rev: env_n.rev,
                                catalog_id: &cat_n,
                                component_id: &cid_n,
                                component_type: &ctype_n,
                                test_id: &tid_n,
                                data_path: &dp_n,
                                props: &resolved_props,
                                raw: &raw_n,
                                accessibility: &a11y,
                                strings: &env_n.strings,
                                design_recipe: env_n.design_recipe,
                                card_class: env_n.card_class,
                                card_style: env_n.card_style,
                                actions_enabled: env_n.actions_enabled,
                                schema: schema_n.as_ref(),
                                render_child: &render_child_fn,
                                render_child_list: &render_child_list_fn,
                                reader_value: &reader_val_fn,
                                set_reader_value: &set_reader_val_fn,
                                write_binding_prop: &write_bind_fn,
                                dispatch_action: dispatch_fn,
                                open_link: open_link_fn,
                                emit_diagnostic: diag_fn,
                                is_accepted: &accepted_fn,
                            };
                            let rendered = renderer_fn(&native_cx);
                            drop(native_cx);
                            match rendered {
                                Ok(el) => el,
                                Err(message) => render_component_fallback(
                                    &env_n,
                                    &cat_n,
                                    &ctype_n,
                                    &cid_n,
                                    &tid_n,
                                    &message,
                                    resolved_props,
                                ),
                            }
                        };
                        // Always its own reactive scope: a static component still re-renders when its
                        // renderer reads a live style prop, and one that reads none never does.
                        dynamic(render_once)
                    }
                    ComponentImplKind::TsxLeaf => {
                        let Some(ref leaf_renderer) = env_el.render_leaf else {
                            env_el.emit_unknown_once(&cid_el, &ctype_el);
                            return view().into_element();
                        };
                        let leaf_renderer = leaf_renderer.clone();
                        let env_l = Rc::clone(&env_el);
                        let cid_l = cid_el.clone();
                        let ctype_l = ctype_el.clone();
                        let cat_l = cat_el.clone();
                        let tid_l = tid_el.clone();
                        let dp_l = dp_el.clone();
                        let raw_l = raw_el.clone();
                        dynamic(move || {
                            let model = env_l.data_model.get();
                            let idx = template_index.map(TemplateIndex::get);
                            let resolved_props =
                                resolve_component_props(&raw_l, &model, &dp_l, idx);
                            let a11y = resolve_accessibility(&raw_l, &model, &dp_l, idx);
                            let payload = LeafRenderProps {
                                surface_handle_id: env_l.handle_id.clone(),
                                catalog_id: SharedString::from(cat_l.clone()),
                                component_type: SharedString::from(ctype_l.clone()),
                                component_id: SharedString::from(cid_l.clone()),
                                test_id: SharedString::from(tid_l.clone()),
                                surface_id: SharedString::from(env_l.surface_id.clone()),
                                item_key: SharedString::from(env_l.item_key.clone()),
                                data_path: SharedString::from(dp_l.clone()),
                                props: resolved_props,
                                accessibility: a11y,
                            };
                            let key = format!("{}:{}:{}:{dp_l}", env_l.surface_id, cat_l, cid_l);
                            leaf_renderer.render(key, payload).into_element()
                        })
                    }
                },
                move |err, reset| {
                    // The next snapshot can bring the data that the component failed on.
                    let failed_on = env_fb.surface.get_untracked();
                    let env_retry = Rc::clone(&env_fb);
                    effect(move || {
                        if !Rc::ptr_eq(&env_retry.surface.get(), &failed_on) {
                            untracked(|| reset.reset());
                        }
                    });
                    let resolved_props =
                        env_fb.resolved_props_untracked(&cid_fb, &dp_fb, template_index);
                    render_component_fallback(
                        &env_fb,
                        &cat_fb,
                        &ctype_fb,
                        &cid_fb,
                        &tid_fb,
                        &err.message,
                        resolved_props,
                    )
                },
            );

            // Wrap Host-bound blocks carrying `/status/<componentId>` with standard block chrome
            // (or optional `render_block_status` override).
            if let Some(status) = block_status.clone() {
                if let Some(ref custom_status) = env.render_block_status {
                    let info = BlockStatusInfo {
                        surface_handle_id: env.handle_id.clone(),
                        component_id: SharedString::from(cid.clone()),
                        status: SharedString::from(status.clone()),
                    };
                    let key = format!("status:{}:{cid}:{status}", env.surface_id);
                    if status == "failed" {
                        return custom_status.render(key, info).into_element();
                    }
                    return view()
                        .flex_col()
                        .gap(px(4.0))
                        .child(guarded)
                        .child(custom_status.render(key, info))
                        .into_element();
                }
                let env_retry = Rc::clone(&env);
                let cid_retry = cid.clone();
                return wrap_block_status(
                    cid.clone(),
                    status,
                    env.strings.clone(),
                    move || {
                        (env_retry.emit_retry)(SurfaceRetryEvent {
                            bot_id: SharedString::from(env_retry.bot_id.clone()),
                            item_key: SharedString::from(env_retry.item_key.clone()),
                            surface_id: SharedString::from(env_retry.surface_id.clone()),
                            component_id: SharedString::from(cid_retry.clone()),
                        });
                    },
                    guarded,
                );
            }

            guarded
        }
    };

    // Re-render when explicit component error map changes for this component.
    if env.render_fallback.is_some() || !matches!(impl_kind, ComponentImplKind::BuiltinStandard) {
        let env_err_watch = Rc::clone(&env);
        let cid_watch = component_id.to_owned();
        let err_memo = computed(move || {
            env_err_watch
                .component_errors
                .with(|m| m.get(&cid_watch).cloned())
        });
        return dynamic(move || {
            let _ = err_memo.get();
            untracked(&make_inner)
        });
    }

    make_inner()
}

fn render_component_fallback(
    env: &SurfaceEnv,
    catalog_id: &str,
    component_type: &str,
    component_id: &str,
    test_id: &str,
    error: &str,
    props: Value,
) -> AnyElement {
    env.emit_component_error_once(component_id, component_type, error);
    if let Some(ref fallback) = env.render_fallback {
        let payload = ComponentFallbackProps {
            catalog_id: SharedString::from(catalog_id.to_owned()),
            component_type: SharedString::from(component_type.to_owned()),
            component_id: SharedString::from(component_id.to_owned()),
            test_id: SharedString::from(test_id.to_owned()),
            surface_id: SharedString::from(env.surface_id.clone()),
            error: SharedString::from(error.to_owned()),
            props,
        };
        let key = format!("fallback:{}:{component_id}", env.surface_id);
        return fallback.render(key, payload).into_element();
    }
    view()
        .test_id(&format!("fallback-{component_id}"))
        .flex_col()
        .gap(px(4.0))
        .p(px(8.0))
        .rounded(move || nsh_base::theme().radius)
        .bg(move || nsh_base::theme().muted)
        .child(
            text(SharedString::from(format!(
                "Component {component_type} ({component_id}) failed: {error}"
            )))
            .text_xs()
            .text_color(move || nsh_base::theme().muted_foreground),
        )
        .into_element()
}

#[allow(clippy::too_many_arguments)]
fn build_node_ctx(
    env: Rc<SurfaceEnv>,
    component_id: &str,
    component_type: &str,
    test_id: &str,
    data_path: &str,
    template_index: Option<TemplateIndex>,
    raw: Value,
    props: Value,
    schema: Option<Value>,
    accessibility: LeafAccessibility,
    form_locked: Rc<dyn Fn() -> bool>,
    ancestors: Rc<BTreeSet<String>>,
) -> NodeRenderCtx {
    let build_id = env.input_focus.borrow_mut().next_build();
    NodeRenderCtx {
        build_id,
        surface_id: env.surface_id.clone(),
        component_id: component_id.to_owned(),
        component_type: component_type.to_owned(),
        test_id: test_id.to_owned(),
        data_path: data_path.to_owned(),
        template_index,
        raw,
        props,
        schema,
        accessibility,
        strings: env.strings.clone(),
        form_locked,
        ancestors,
        env,
    }
}

/// Pure data-in / events-out A2UI v1.0 generative UI surface component.
///
/// Renders committed `surface` snapshots natively in Rust using `gen-ui-core` for expressions,
/// `@path` bindings, `visibleWhen`, and external `ReaderStateStore` persistence, emitting only
/// `onAction`, `onRetry`, `onDiagnostic`, `onOpenLink`, and `onDismiss` events.
#[component]
pub fn GenUiSurface(props: GenUiSurfaceProps, cx: Scope<GenUiSurfaceEvent>) -> impl IntoElement {
    let fallback_store = Rc::new(ReaderStateHandle::new());
    let reader_tick = signal(0u64);
    let handle_id = allocate_surface_handle();

    let emit_action: Rc<dyn Fn(SurfaceActionEvent)> = Rc::new(move |ev| {
        cx.emit(GenUiSurfaceEvent::Action(ev));
    });
    let emit_retry: Rc<dyn Fn(SurfaceRetryEvent)> = Rc::new(move |ev| {
        cx.emit(GenUiSurfaceEvent::Retry(ev));
    });
    let emit_diagnostic: Rc<dyn Fn(SurfaceDiagnosticEvent)> = Rc::new(move |ev| {
        cx.emit(GenUiSurfaceEvent::Diagnostic(ev));
    });
    let emit_open_link: Rc<dyn Fn(SurfaceOpenLinkEvent)> = Rc::new(move |ev| {
        cx.emit(GenUiSurfaceEvent::OpenLink(ev));
    });
    let emit_dismiss: Rc<dyn Fn(SurfaceDismissEvent)> = Rc::new(move |ev| {
        cx.emit(GenUiSurfaceEvent::Dismiss(ev));
    });

    // Subscribe to the active external `ReaderStateStore` handle (re-subscribes if handle ID changes).
    let active_store_id = computed(move || {
        props
            .reader_state_id
            .get()
            .filter(|id| !id.is_empty() && lookup_store(id).is_some())
            .unwrap_or_else(|| fallback_store.id())
    });

    effect(move || {
        let sid = active_store_id.get();
        let sub_id = subscribe_store(&sid, reader_tick);
        cleanup(move || {
            unsubscribe_store(&sid, sub_id);
        });
    });

    let cleanup_handle_id = handle_id.clone();
    cleanup(move || {
        SURFACE_BRIDGES.with(|b| {
            b.borrow_mut().remove(cleanup_handle_id.as_str());
        });
    });

    // Memoize `projection.rev` so updating `acceptedActions` at the same `rev` never remounts
    // the surface, while advancing `rev` triggers revalidation and drops stale `/ui` drafts.
    let active_rev = computed(move || props.projection.get().map_or(1, |proj| proj.rev.max(1)));

    // A snapshot of the same surface updates the mounted tree. Only another surface, item,
    // revision or registry builds a new one.
    let parsed = computed(move || {
        props
            .surface
            .with(|s| s.as_ref().map(|raw| parse_surface_input(raw).map(Rc::new)))
    });
    let identity = computed(move || {
        parsed.with(|p| {
            p.as_ref().map(|parsed| match parsed {
                Ok(s) => Ok((s.surface_id.clone(), s.default_catalog_id.clone())),
                Err(message) => Err(message.clone()),
            })
        })
    });

    let input_focus = Rc::new(RefCell::new(InputFocus::default()));
    let body = dynamic(move || {
        let bot_id = props.bot_id.get().to_string();
        let item_key = props.item_key.get().to_string();
        let strings = props.strings.get().unwrap_or_default();

        if let Some(upg) = props.upgrade_required.get() {
            if let Some(ref custom_upg) = props.render_upgrade_required.get() {
                return custom_upg
                    .render(format!("upgrade:{item_key}"), upg)
                    .into_element();
            }
            let detail = upg
                .missing_catalog_id
                .as_deref()
                .or(upg.missing_component.as_deref())
                .or(upg.reason.as_deref());
            return upgrade_notice_view(&strings, detail, Some(&format!("upgrade-{item_key}")))
                .into_element();
        }

        let (surface_id, default_catalog_id) = match identity.get() {
            None => return view().into_element(),
            Some(Ok(identity)) => identity,
            Some(Err(msg)) => {
                // Two invalid snapshots can fail with one message; each is reported.
                props.surface.with(|_| ());
                (emit_diagnostic)(SurfaceDiagnosticEvent {
                    kind: DiagnosticKind::A2uiError,
                    surface_id: None,
                    component_id: None,
                    code: Some(SharedString::new_static("INVALID_SURFACE")),
                    message: Some(SharedString::from(msg)),
                    path: None,
                    prop: None,
                    offset: None,
                    component_type: None,
                });
                return view().into_element();
            }
        };
        let Some(Ok(surface)) = parsed.get_untracked() else {
            return view().into_element();
        };

        let store_id = active_store_id.get();
        let rev = active_rev.get();
        let initial_dm = open_data_model(&store_id, &bot_id, &item_key, rev, &surface);

        let registry = props
            .catalog_registry_id
            .get()
            .and_then(|id| snapshot_registry(&id))
            .unwrap_or_else(RustCatalogRegistry::with_standard);

        // Keep `design_recipe`, `card_class`, and `card_style` as reactive `Prop`s on
        // `SurfaceEnv` (like `projection`) so live theme/brand/recipe switches update
        // styles in-place without remounting `<GenUiSurface>` or dropping input focus.
        let env = Rc::new(SurfaceEnv {
            handle_id: handle_id.clone(),
            bot_id,
            item_key: item_key.clone(),
            surface_id,
            rev,
            profile: props.profile.get(),
            store_id,
            registry: Rc::new(registry),
            default_catalog_id,
            surface: signal(surface),
            data_model: signal_with(initial_dm, SignalEquals::Never),
            submit_locks: signal_with(SubmitLockTable::new(), SignalEquals::Never),
            reader_tick,
            component_errors: signal_with(BTreeMap::new(), SignalEquals::Never),
            narrative_preview: props.narrative_preview,
            narrative_labels: props.narrative_labels,
            projection: props.projection,
            actions_enabled: props.actions_enabled,
            strings,
            design_recipe: props.design_recipe,
            card_class: props.card_class,
            card_style: props.card_style,
            render_leaf: props.render_leaf.get(),
            render_fallback: props.render_fallback.get(),
            render_block_status: props.render_block_status.get(),
            emit_action: Rc::clone(&emit_action),
            emit_retry: Rc::clone(&emit_retry),
            emit_diagnostic: Rc::clone(&emit_diagnostic),
            emit_open_link: Rc::clone(&emit_open_link),
            emit_dismiss: Rc::clone(&emit_dismiss),
            reported_unknowns: Rc::new(RefCell::new(BTreeSet::new())),
            reported_cycles: Rc::new(RefCell::new(BTreeSet::new())),
            reported_component_errors: Rc::new(RefCell::new(BTreeSet::new())),
            input_focus: Rc::clone(&input_focus),
        });
        input_focus.borrow_mut().begin_tree();

        // An effect runs after this scope does, so a snapshot that comes with another item or
        // revision builds the new tree and never reaches this one.
        let shown = Rc::clone(&env);
        effect(move || {
            if let Some(Ok(next)) = parsed.get()
                && !shown.surface.with_untracked(|s| Rc::ptr_eq(s, &next))
            {
                untracked(|| shown.show(next));
            }
        });

        // Register active bridge callbacks for TSX leaf components.
        {
            let env_w = Rc::clone(&env);
            let env_a = Rc::clone(&env);
            let env_r = Rc::clone(&env);
            let env_e = Rc::clone(&env);
            let env_c = Rc::clone(&env);
            SURFACE_BRIDGES.with(|bridges| {
                bridges.borrow_mut().insert(
                    env.handle_id.to_string(),
                    BridgeCallbacks {
                        write_path: Rc::new(move |path, val| env_w.write_data_path(path, val)),
                        dispatch_action: Rc::new(move |cid, name, ctx| {
                            env_a.dispatch_resolved_action(cid, name, ctx);
                            Ok(())
                        }),
                        retry_block: Rc::new(move |cid| {
                            (env_r.emit_retry)(SurfaceRetryEvent {
                                bot_id: SharedString::from(env_r.bot_id.clone()),
                                item_key: SharedString::from(env_r.item_key.clone()),
                                surface_id: SharedString::from(env_r.surface_id.clone()),
                                component_id: SharedString::from(cid.to_owned()),
                            });
                        }),
                        report_error: Rc::new(move |cid, err| {
                            env_e.component_errors.update(|m| {
                                m.insert(cid.to_owned(), err.to_owned());
                            });
                        }),
                        clear_error: Rc::new(move |cid| {
                            env_c.component_errors.update(|m| {
                                m.remove(cid);
                            });
                        }),
                    },
                );
            });
        }

        let default_locked: Rc<dyn Fn() -> bool> = Rc::new(|| false);
        let root_el = untracked(|| {
            render_node(
                Rc::clone(&env),
                "root",
                "/",
                None,
                default_locked,
                Rc::new(BTreeSet::new()),
            )
        });

        view()
            .test_id(&format!("surface-{item_key}"))
            .w_full()
            .child(root_el)
            .into_element()
    });

    view()
        .w_full()
        .inline_style(props.surface_style)
        .child(body)
}
