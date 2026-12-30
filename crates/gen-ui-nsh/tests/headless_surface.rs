#![forbid(unsafe_code)]
//! Pure-Rust headless NSH integration tests for `gen-ui-nsh` (Zero QuickJS).

use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use gen_ui_nsh::{
    AcceptedAction, CatalogRegistryHandle, ComponentFallbackProps, DesignRecipe, DiagnosticKind,
    NarrativeLabel, NarrativePreview, NativeComponentRenderer, ReaderStateHandle, StandardStrings,
    SurfaceActionEvent, SurfaceDiagnosticEvent, SurfaceDismissEvent, SurfaceOpenLinkEvent,
    SurfaceProjection, SurfaceRetryEvent, compute_visible_ids, data_as_of, gen_ui_surface,
    upgrade_notice, value_text, value_text_view,
};
use nsh_base::button;
use nsh_core::element::EngineContext;
use nsh_core::prelude::*;
use nsh_engine::EngineConfig;
use nsh_testing::{Headless, windowed_root};
use serde_json::{Value, json};

fn create_surface(surface_id: &str, components: Value, data_model: Value) -> Value {
    json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": surface_id,
            "catalogId": "aimpact-inc/gen-ui/standard/v1",
            "components": components,
            "dataModel": data_model,
        }
    })
}

fn start_with_context<C, T>(ctx_val: T) -> Headless
where
    C: Component<Props = ()>,
    T: Send + Sync + 'static,
{
    let config = EngineConfig {
        viewport: Size::new(Points(1000.0), Points(2400.0)),
        context: EngineContext::default().with(ctx_val),
        ..EngineConfig::new(windowed_root::<C>())
    };
    Headless::start(config).expect("headless engine starts")
}

// --- Test 1: All standard + D-G2 components, interactive inputs, forms, Confirm, FilterBar, Link ---

#[derive(Clone, Default)]
struct FullCatalogHarness {
    actions: Arc<Mutex<Vec<SurfaceActionEvent>>>,
    links: Arc<Mutex<Vec<SurfaceOpenLinkEvent>>>,
    dismissals: Arc<Mutex<Vec<SurfaceDismissEvent>>>,
    diagnostics: Arc<Mutex<Vec<SurfaceDiagnosticEvent>>>,
    store: ReaderStateHandle,
}

struct FullCatalogApp;

impl Component for FullCatalogApp {
    type Props = ();
    type Event = NoEvent;

    fn view(_: (), _cx: Scope<NoEvent>) -> impl IntoElement {
        let harness = engine_context::<FullCatalogHarness>()
            .expect("FullCatalogHarness in EngineContext")
            .as_ref()
            .clone();
        let accepted = signal(Vec::<AcceptedAction>::new());
        let actions_enabled = signal(true);

        let components = json!([
            {
                "id": "root",
                "component": "Column",
                "children": [
                    "flt", "nar_ann", "nar_qtr", "txt", "cal", "tbl", "kv",
                    "mt", "mt_missing", "badge", "st_failed", "st_ready",
                    "prog", "lnk_ok", "mode_form", "form", "confirm", "upg",
                    "img", "vid", "aud", "tabs", "card", "row", "lst", "fn_confirm"
                ]
            },
            {
                "id": "flt",
                "component": "FilterBar",
                "filterId": "period",
                "label": "Period",
                "defaultValue": "annual",
                "options": [
                    { "label": "Annual", "value": "annual" },
                    { "label": "Quarterly", "value": "quarterly" }
                ]
            },
            {
                "id": "nar_ann",
                "component": "Narrative",
                "title": "Outlook",
                "text": "Annual revenue rose **12%**.",
                "citations": ["mt"],
                "visibleWhen": { "filter": "period", "in": ["annual"] }
            },
            {
                "id": "nar_qtr",
                "component": "Narrative",
                "text": "Quarterly revenue rose 3%.",
                "visibleWhen": { "filter": "period", "in": ["quarterly"] }
            },
            { "id": "txt", "component": "Text", "text": "Margin was `41.5%`." },
            { "id": "cal", "component": "Callout", "tone": "warning", "text": "Costs grew *9%*." },
            {
                "id": "tbl",
                "component": "Table",
                "title": "Segments",
                "columns": [{ "label": "Segment" }, { "label": "Revenue", "align": "end" }],
                "rows": [[{ "valueText": "Cloud" }, { "valueText": "88.2" }], [{ "valueText": "Devices" }, {}]]
            },
            {
                "id": "kv",
                "component": "KeyValue",
                "title": "Facts",
                "entries": [{ "label": "Employees", "valueText": "1200" }, { "label": "Offices" }]
            },
            { "id": "mt", "component": "MetricTile", "label": "Revenue", "valueText": "125.5", "caption": "FY2026", "tone": "positive" },
            { "id": "mt_missing", "component": "MetricTile", "label": "Net cash" },
            { "id": "badge", "component": "Badge", "label": "Top 10", "tone": "neutral" },
            { "id": "st_failed", "component": "Status", "state": "failed" },
            { "id": "st_ready", "component": "Status", "state": "ready", "label": "Loaded" },
            { "id": "prog", "component": "Progress", "label": "Coverage 40%", "fraction": 0.4 },
            { "id": "lnk_ok", "component": "Link", "label": "Allowed source", "url": "https://example.org/allowed" },
            {
                "id": "mode_form",
                "component": "Form",
                "children": ["choice"],
                "submitLabel": "Set mode",
                "action": { "event": { "name": "set_mode", "context": { "mode": { "@path": "/ui/mode" } } } }
            },
            {
                "id": "choice",
                "component": "ChoicePicker",
                "label": "Mode",
                "options": [{ "label": "Brief", "value": "brief" }, { "label": "Full", "value": "full" }],
                "value": { "@path": "/ui/mode" }
            },
            {
                "id": "form",
                "component": "Form",
                "title": "Feedback",
                "children": ["fields"],
                "submitLabel": "Send",
                "action": {
                    "event": {
                        "name": "send_feedback",
                        "context": {
                            "frequency": { "@path": "/ui/frequency" },
                            "note": { "@path": "/ui/note" }
                        }
                    }
                }
            },
            { "id": "fields", "component": "Column", "children": ["frequency", "note"] },
            {
                "id": "frequency",
                "component": "ChoicePicker",
                "label": "Frequency",
                "options": [{ "label": "Weekly", "value": "weekly" }, { "label": "Monthly", "value": "monthly" }],
                "value": { "@path": "/ui/frequency" }
            },
            {
                "id": "note",
                "component": "TextField",
                "label": "Note",
                "value": { "@path": "/ui/note" },
                "placeholder": "Write a note"
            },
            {
                "id": "confirm",
                "component": "Confirm",
                "message": "Run the refresh?",
                "confirmLabel": "Run",
                "cancelLabel": "Dismiss",
                "action": { "event": { "name": "refresh" } }
            },
            { "id": "upg", "component": "UpgradeRequired", "missingCatalogId": "example.org/other/v2" },
            { "id": "img", "component": "Image", "url": "https://example.org/pic.png", "altText": "Summary visual" },
            { "id": "vid", "component": "Video", "url": "https://example.org/clip.mp4", "title": "Clip" },
            { "id": "aud", "component": "AudioPlayer", "url": "https://example.org/note.mp3", "title": "Briefing" },
            { "id": "tabs", "component": "Tabs", "tabs": [{ "title": "First", "child": "tab_a" }, { "title": "Second", "child": "tab_b" }] },
            { "id": "tab_a", "component": "Text", "text": "First tab body" },
            { "id": "tab_b", "component": "Text", "text": "Second tab body" },
            { "id": "card", "component": "Card", "title": "Card 7", "child": "card_body" },
            { "id": "card_body", "component": "Text", "text": "Inside the card" },
            { "id": "row", "component": "Row", "children": ["row_a", "row_b"], "justify": "spaceBetween" },
            { "id": "row_a", "component": "Badge", "label": "Left" },
            { "id": "row_b", "component": "Badge", "label": "Right" },
            { "id": "lst", "component": "List", "children": ["lst_a"] },
            { "id": "lst_a", "component": "Text", "text": "List item" },
            {
                "id": "fn_confirm",
                "component": "Confirm",
                "message": "Open the source?",
                "confirmLabel": "Open",
                "action": { "functionCall": { "@call": "openUrl", "url": "https://example.org/allowed" } }
            }
        ]);

        let surface = create_surface(
            "cat.r1",
            components,
            json!({ "bindings": {}, "status": {}, "ui": { "mode": "brief", "frequency": "weekly", "note": "" } }),
        );

        let actions_out = Arc::clone(&harness.actions);
        let links_out = Arc::clone(&harness.links);
        let dismissals_out = Arc::clone(&harness.dismissals);
        let diags_out = Arc::clone(&harness.diagnostics);
        let store_id = harness.store.id();

        view()
            .flex_col()
            .w_full()
            .child(
                button()
                    .test_id("accept-feedback")
                    .on_press(move || {
                        accepted.set(vec![AcceptedAction {
                            source_component_id: SharedString::new_static("form"),
                            name: SharedString::new_static("send_feedback"),
                        }]);
                    })
                    .child(text("Accept feedback")),
            )
            .child(
                button()
                    .test_id("toggle-actions")
                    .on_press(move || actions_enabled.update(|on| *on = !*on))
                    .child(text("Toggle actions")),
            )
            .child(
                data_as_of()
                    .test_id("as-of-line")
                    .snapshot(Some(json!({ "asOf": "2026-12-14" })))
                    .as_of(SharedString::new_static("/asOf")),
            )
            .child(
                gen_ui_surface()
                    .bot_id(SharedString::new_static("bot1"))
                    .item_key(SharedString::new_static("cat"))
                    .surface(Some(surface))
                    .projection(move || {
                        Some(SurfaceProjection {
                            rev: 1,
                            accepted_actions: accepted.get(),
                        })
                    })
                    .actions_enabled(move || actions_enabled.get())
                    .reader_state_id(Some(store_id))
                    .strings(Some(StandardStrings::default()))
                    .design_recipe(Some(DesignRecipe {
                        radius: Some(6.0),
                        ..DesignRecipe::default()
                    }))
                    .on_action(move |ev: &SurfaceActionEvent| {
                        actions_out.lock().expect("actions").push(ev.clone());
                    })
                    .on_open_link(move |ev: &SurfaceOpenLinkEvent| {
                        links_out.lock().expect("links").push(ev.clone());
                    })
                    .on_dismiss(move |ev: &SurfaceDismissEvent| {
                        dismissals_out.lock().expect("dismissals").push(ev.clone());
                    })
                    .on_diagnostic(move |ev: &SurfaceDiagnosticEvent| {
                        diags_out.lock().expect("diags").push(ev.clone());
                    }),
            )
    }
}

#[test]
fn rust_only_renders_all_standard_and_dg2_components() {
    let harness = FullCatalogHarness::default();
    let mut app = start_with_context::<FullCatalogApp, _>(harness.clone());

    app.wait_for("text:List item").expect("surface rendered");
    let has_text =
        |app: &Headless, needle: &str| app.screen().texts().iter().any(|t| t.contains(needle));
    assert!(app.shows("Data as of 2026-12-14"));
    assert!(app.shows("Inside the card"));
    assert!(has_text(&app, "Annual revenue rose 12%."));
    assert!(has_text(&app, "[1]"));
    assert!(!has_text(&app, "Quarterly revenue rose 3%."));
    assert!(app.shows("First tab body"));
    assert!(!app.shows("Second tab body"));
    assert!(app.shows("example.org/other/v2"));
    assert!(harness.diagnostics.lock().expect("diags").is_empty());

    // FilterBar switches visibleWhen reactively.
    app.press("id:a2ui-cat-flt-option-quarterly")
        .expect("press quarterly");
    app.wait_for("text:Quarterly revenue rose 3%.")
        .expect("quarterly shown");
    assert!(!has_text(&app, "Annual revenue rose 12%."));

    // Tabs switch and persist to external ReaderStateHandle.
    app.press("id:a2ui-cat-tabs-tab-1")
        .expect("press second tab");
    app.wait_for("text:Second tab body")
        .expect("second tab shown");
    assert_eq!(harness.store.get("bot1", "cat", "tabs"), Some(json!(1)));

    // Link emits on_open_link instead of calling open_url directly.
    app.press("id:a2ui-cat-lnk_ok-link").expect("press link");
    assert!(app.screen().opened_urls().is_empty());
    {
        let links = harness.links.lock().expect("links");
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].url.as_str(), "https://example.org/allowed");
    }

    // ChoicePicker + TextField update @path bindings and submit Form with resolved context.
    app.press("id:a2ui-cat-frequency-option-monthly")
        .expect("pick monthly");
    app.type_text("id:a2ui-cat-note-input", "looks great")
        .expect("type note");
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-cat-note-input")
            .expect("input text"),
        Some("looks great")
    );

    // A held send disables only the send buttons, and the drafts survive the toggle.
    app.press("id:toggle-actions").expect("hold actions");
    let enabled = |app: &Headless, id: &str| app.screen().enabled(id).unwrap();
    assert!(!enabled(&app, "id:a2ui-cat-form-submit"));
    assert!(!enabled(&app, "id:a2ui-cat-confirm-confirm"));
    assert!(enabled(&app, "id:a2ui-cat-confirm-cancel"));
    assert!(enabled(&app, "id:a2ui-cat-note-input"));
    let _ = app.press("id:a2ui-cat-form-submit");
    assert!(harness.actions.lock().expect("actions").is_empty());
    app.type_text("id:a2ui-cat-note-input", "!")
        .expect("type while held");
    app.press("id:toggle-actions").expect("release actions");
    assert!(enabled(&app, "id:a2ui-cat-form-submit"));
    assert!(enabled(&app, "id:a2ui-cat-confirm-confirm"));
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-cat-note-input")
            .expect("input text"),
        Some("looks great!")
    );

    app.press("id:a2ui-cat-form-submit").expect("submit form");
    app.press("id:a2ui-cat-confirm-confirm")
        .expect("confirm action");

    {
        let actions = harness.actions.lock().expect("actions");
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0].name.as_str(), "send_feedback");
        assert_eq!(actions[0].source_component_id.as_str(), "form");
        assert_eq!(
            actions[0].context,
            json!({ "frequency": "monthly", "note": "looks great!" })
        );
        assert_eq!(actions[1].name.as_str(), "refresh");
        assert_eq!(actions[1].source_component_id.as_str(), "confirm");
    }

    // Host acceptance locks ONLY `form`'s inputs, leaving `mode_form`'s submit button enabled.
    app.press("id:accept-feedback").expect("accept feedback");
    assert!(!app.screen().enabled("id:a2ui-cat-form-submit").unwrap());
    assert!(
        app.screen()
            .enabled("id:a2ui-cat-mode_form-submit")
            .unwrap()
    );

    // A `functionCall` action is not executed, and says so instead of failing silently.
    app.press("id:a2ui-cat-fn_confirm-confirm")
        .expect("confirm function call");
    assert_eq!(harness.actions.lock().expect("actions").len(), 2);
    {
        let diags = harness.diagnostics.lock().expect("diags");
        assert_eq!(diags.len(), 1);
        assert_eq!(diags[0].code.as_deref(), Some("UNSUPPORTED_ACTION"));
        assert_eq!(diags[0].component_id.as_deref(), Some("fn_confirm"));
    }

    // Confirm cancel folds away via ReaderStateStore and tells the host once.
    app.press("id:a2ui-cat-confirm-cancel")
        .expect("cancel confirm");
    assert!(!app.shows("Run the refresh?"));
    assert_eq!(
        *harness.dismissals.lock().expect("dismissals"),
        [SurfaceDismissEvent {
            bot_id: SharedString::new_static("bot1"),
            item_key: SharedString::new_static("cat"),
            rev: 1,
            surface_id: SharedString::new_static("cat.r1"),
            source_component_id: SharedString::new_static("confirm"),
        }]
    );
    assert_eq!(harness.actions.lock().expect("actions").len(), 2);
}

// --- Test 2: External ReaderStateStore survival across unmount/remount & rev revalidation ---

struct LifecycleApp;

impl Component for LifecycleApp {
    type Props = ();
    type Event = NoEvent;

    fn view(_: (), _cx: Scope<NoEvent>) -> impl IntoElement {
        let store = engine_context::<ReaderStateHandle>()
            .expect("ReaderStateHandle in EngineContext")
            .as_ref()
            .clone();
        let mounted = signal(true);
        let rev = signal(1u64);
        let store_id = store.id();

        let rev1_surface = create_surface(
            "item1.r1",
            json!([
                { "id": "root", "component": "Column", "children": ["flt", "tabs", "note", "ann", "qtr"] },
                {
                    "id": "flt",
                    "component": "FilterBar",
                    "filterId": "period",
                    "label": "Period",
                    "defaultValue": "annual",
                    "options": [
                        { "label": "Annual", "value": "annual" },
                        { "label": "Quarterly", "value": "quarterly" }
                    ]
                },
                { "id": "tabs", "component": "Tabs", "tabs": [{ "title": "Tab0", "child": "t0" }, { "title": "Tab1", "child": "t1" }] },
                { "id": "t0", "component": "Text", "text": "Panel Zero" },
                { "id": "t1", "component": "Text", "text": "Panel One" },
                { "id": "note", "component": "TextField", "label": "Draft", "value": { "@path": "/ui/draft" } },
                { "id": "ann", "component": "Text", "text": "Annual Branch", "visibleWhen": { "filter": "period", "in": ["annual"] } },
                { "id": "qtr", "component": "Text", "text": "Quarterly Branch", "visibleWhen": { "filter": "period", "in": ["quarterly"] } }
            ]),
            json!({ "ui": { "draft": "initial" } }),
        );

        let rev2_surface = create_surface(
            "item1.r2",
            json!([
                { "id": "root", "component": "Column", "children": ["flt", "tabs", "note", "ann"] },
                {
                    "id": "flt",
                    "component": "FilterBar",
                    "filterId": "period",
                    "label": "Period",
                    "defaultValue": "annual",
                    "options": [{ "label": "Annual", "value": "annual" }]
                },
                { "id": "tabs", "component": "Tabs", "tabs": [{ "title": "Tab0", "child": "t0" }] },
                { "id": "t0", "component": "Text", "text": "Panel Zero Rev2" },
                { "id": "note", "component": "TextField", "label": "Draft", "value": { "@path": "/ui/draft" } },
                { "id": "ann", "component": "Text", "text": "Annual Branch Rev2", "visibleWhen": { "filter": "period", "in": ["annual"] } }
            ]),
            json!({ "ui": { "draft": "fresh-r2" } }),
        );

        view()
            .flex_col()
            .w_full()
            .child(
                button()
                    .test_id("toggle-mount")
                    .on_press(move || mounted.update(|m| *m = !*m))
                    .child(text("Toggle")),
            )
            .child(
                button()
                    .test_id("bump-rev2")
                    .on_press(move || rev.set(2))
                    .child(text("Rev2")),
            )
            .child(when(
                move || mounted.get(),
                move || {
                    let s1 = rev1_surface.clone();
                    let s2 = rev2_surface.clone();
                    let sid = store_id.clone();
                    gen_ui_surface()
                        .bot_id(SharedString::new_static("bot"))
                        .item_key(SharedString::new_static("item1"))
                        .reader_state_id(Some(sid))
                        .surface(move || {
                            Some(if rev.get() == 1 {
                                s1.clone()
                            } else {
                                s2.clone()
                            })
                        })
                        .projection(move || {
                            Some(SurfaceProjection {
                                rev: rev.get(),
                                accepted_actions: Vec::new(),
                            })
                        })
                },
            ))
    }
}

#[test]
fn external_reader_state_survives_unmount_remount_and_revalidates_across_rev() {
    let store = ReaderStateHandle::new();
    let mut app = start_with_context::<LifecycleApp, _>(store.clone());

    app.wait_for("text:Panel Zero").expect("mounted rev 1");
    app.press("id:a2ui-item1-flt-option-quarterly")
        .expect("select quarterly");
    app.press("id:a2ui-item1-tabs-tab-1").expect("select tab 1");
    app.clear("id:a2ui-item1-note-input").expect("clear input");
    app.type_text("id:a2ui-item1-note-input", "edited-in-r1")
        .expect("type draft");

    app.wait_for("text:Quarterly Branch").expect("qtr visible");
    app.wait_for("text:Panel One").expect("tab 1 visible");

    // Unmount and remount at the same rev (1): tab, filter, and `/ui` draft survive.
    app.press("id:toggle-mount").expect("unmount");
    assert!(!app.shows("Panel One"));
    app.press("id:toggle-mount").expect("remount");
    app.wait_for("text:Panel One").expect("tab 1 survived");
    assert!(app.shows("Quarterly Branch"));
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-item1-note-input")
            .expect("draft text"),
        Some("edited-in-r1")
    );

    // Sync select helper agrees with mounted filter state.
    let visible = compute_visible_ids(
        Some(store.id().as_str()),
        "bot",
        "item1",
        &[
            json!({ "id": "root", "component": "Column", "children": ["flt", "ann", "qtr"] }),
            json!({
                "id": "flt",
                "component": "FilterBar",
                "filterId": "period",
                "label": "Period",
                "defaultValue": "annual",
                "options": [{ "label": "Annual", "value": "annual" }, { "label": "Quarterly", "value": "quarterly" }]
            }),
            json!({ "id": "ann", "component": "Text", "text": "A", "visibleWhen": { "filter": "period", "in": ["annual"] } }),
            json!({ "id": "qtr", "component": "Text", "text": "Q", "visibleWhen": { "filter": "period", "in": ["quarterly"] } }),
        ],
        "root",
    );
    assert_eq!(visible, vec!["flt", "qtr", "root"]);

    // Advance to rev 2: invalid tab/filter reset and rev-1 `/ui` draft resets to rev-2 `/ui`.
    app.press("id:bump-rev2").expect("bump rev 2");
    app.wait_for("text:Panel Zero Rev2")
        .expect("revalidated to tab 0");
    assert!(app.shows("Annual Branch Rev2"));
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-item1-note-input")
            .expect("rev 2 fresh draft"),
        Some("fresh-r2")
    );
    assert_eq!(store.get("bot", "item1", "tabs"), None);
    assert_eq!(store.get("bot", "item1", "flt"), None);
}

// --- Test 3: Native Rust domain catalog, component panic fallback, Host block retry, unknown component ---

#[derive(Clone, Default)]
struct DomainHarness {
    registry: CatalogRegistryHandle,
    actions: Arc<Mutex<Vec<SurfaceActionEvent>>>,
    retries: Arc<Mutex<Vec<SurfaceRetryEvent>>>,
    diagnostics: Arc<Mutex<Vec<SurfaceDiagnosticEvent>>>,
    links: Arc<Mutex<Vec<SurfaceOpenLinkEvent>>>,
}

struct DomainApp;

impl Component for DomainApp {
    type Props = ();
    type Event = NoEvent;

    fn view(_: (), _cx: Scope<NoEvent>) -> impl IntoElement {
        let harness = engine_context::<DomainHarness>()
            .expect("DomainHarness in EngineContext")
            .as_ref()
            .clone();

        let surface = create_surface(
            "dom.r1",
            json!([
                { "id": "root", "component": "Column", "children": ["ok_tile", "broken_viz", "bad_snapshot", "src_link", "failed_blk", "degraded_blk", "mystery"] },
                {
                    "id": "ok_tile",
                    "component": "KpiBanner",
                    "@catalogId": "example.org/fin-rust/v1",
                    "headline": { "@path": "/bindings/headline" },
                    "action": { "event": { "name": "ack_kpi", "context": {} } }
                },
                { "id": "broken_viz", "component": "BrokenViz", "@catalogId": "example.org/fin-rust/v1", "rows": { "@path": "/bindings/rows" } },
                { "id": "bad_snapshot", "component": "BadSnapshot", "@catalogId": "example.org/fin-rust/v1" },
                { "id": "src_link", "component": "SourceLink", "@catalogId": "example.org/fin-rust/v1", "url": "https://example.org/filing" },
                { "id": "failed_blk", "component": "Text", "text": "Hidden when failed" },
                { "id": "degraded_blk", "component": "Text", "text": "Partial data" },
                { "id": "mystery", "component": "NoSuchWidget" }
            ]),
            json!({
                "bindings": { "headline": "FY26 ARR $42M", "rows": ["Q1: 10", "Q2: 12"] },
                "status": { "failed_blk": "failed", "degraded_blk": "degraded" },
                "ui": {}
            }),
        );

        let actions_out = Arc::clone(&harness.actions);
        let retries_out = Arc::clone(&harness.retries);
        let diags_out = Arc::clone(&harness.diagnostics);
        let links_out = Arc::clone(&harness.links);

        gen_ui_surface()
            .bot_id(SharedString::new_static("bot"))
            .item_key(SharedString::new_static("dom"))
            .surface(Some(surface))
            .projection(Some(SurfaceProjection {
                rev: 1,
                accepted_actions: vec![AcceptedAction {
                    source_component_id: SharedString::new_static("ok_tile"),
                    name: SharedString::new_static("ack_kpi"),
                }],
            }))
            .catalog_registry_id(Some(harness.registry.id()))
            .render_fallback(|fb: &ComponentFallbackProps| {
                let rows_count = fb
                    .props
                    .get("rows")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                view()
                    .test_id(&format!("dataview-fallback-{}", fb.component_id))
                    .child(text(SharedString::from(format!(
                        "DataView fallback ({rows_count} rows): {}",
                        fb.error
                    ))))
            })
            .on_action(move |ev: &SurfaceActionEvent| {
                actions_out.lock().expect("actions").push(ev.clone());
            })
            .on_retry(move |ev: &SurfaceRetryEvent| {
                retries_out.lock().expect("retries").push(ev.clone());
            })
            .on_diagnostic(move |ev: &SurfaceDiagnosticEvent| {
                diags_out.lock().expect("diags").push(ev.clone());
            })
            .on_open_link(move |ev: &SurfaceOpenLinkEvent| {
                links_out.lock().expect("links").push(ev.clone());
            })
    }
}

#[test]
fn native_rust_domain_catalog_fallback_block_retry_and_unknown_component() {
    let registry = CatalogRegistryHandle::with_standard();
    let domain_def = json!({
        "protocolVersion": "1.0",
        "catalogId": "example.org/fin-rust/v1",
        "components": {
            "KpiBanner": {
                "type": "object",
                "properties": {
                    "component": { "const": "KpiBanner" },
                    "headline": { "type": "string" },
                    "action": { "type": "object" }
                },
                "required": ["component", "headline"]
            },
            "BrokenViz": {
                "type": "object",
                "properties": {
                    "component": { "const": "BrokenViz" },
                    "rows": { "type": "array" }
                },
                "required": ["component"]
            },
            "BadSnapshot": {
                "type": "object",
                "properties": { "component": { "const": "BadSnapshot" } },
                "required": ["component"]
            },
            "SourceLink": {
                "type": "object",
                "properties": {
                    "component": { "const": "SourceLink" },
                    "url": { "type": "string" }
                },
                "required": ["component", "url"]
            }
        }
    });
    let mut renderers: BTreeMap<String, NativeComponentRenderer> = BTreeMap::new();
    renderers.insert(
        "BadSnapshot".to_owned(),
        Arc::new(|_ctx| Err("snapshot did not decode".to_owned())),
    );
    renderers.insert(
        "SourceLink".to_owned(),
        Arc::new(|ctx| {
            let url = ctx
                .props
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let open_link = Rc::clone(&ctx.open_link);
            Ok(button()
                .test_id(&format!("{}-open", ctx.test_id))
                .on_press(move || open_link(&url))
                .child(text("Open filing"))
                .into_element())
        }),
    );
    renderers.insert(
        "KpiBanner".to_owned(),
        Arc::new(|ctx| {
            let headline = ctx
                .props
                .get("headline")
                .and_then(Value::as_str)
                .unwrap_or("");
            // Attempt to dispatch an action for a component already accepted in `projection.accepted_actions`.
            (ctx.dispatch_action)("action");
            Ok(view()
                .test_id(ctx.test_id)
                .child(text(SharedString::from(format!("NATIVE: {headline}"))))
                .into_element())
        }),
    );
    renderers.insert(
        "BrokenViz".to_owned(),
        Arc::new(|_ctx| {
            panic!("simulated visualization renderer failure");
        }),
    );
    registry
        .with_mut(|reg| reg.register_native_catalog(&domain_def, renderers))
        .expect("native domain catalog registers");

    let harness = DomainHarness {
        registry,
        actions: Arc::new(Mutex::new(Vec::new())),
        retries: Arc::new(Mutex::new(Vec::new())),
        diagnostics: Arc::new(Mutex::new(Vec::new())),
        links: Arc::new(Mutex::new(Vec::new())),
    };
    let mut app = start_with_context::<DomainApp, _>(harness.clone());

    // Native domain component renders with resolved `@path` and ignores duplicate accepted action.
    app.wait_for("text:NATIVE: FY26 ARR $42M")
        .expect("native domain component shown");
    assert!(
        harness.actions.lock().expect("actions").is_empty(),
        "already-accepted component must not emit duplicate actions"
    );

    // Panicking component falls back cleanly via component-level fallback slot with resolved props.
    app.wait_for("id:dataview-fallback-broken_viz")
        .expect("fallback rendered");
    assert!(app.shows("DataView fallback (2 rows): simulated visualization renderer failure"));

    // A native renderer's `Err` draws the fallback slot for its own block only, once diagnosed.
    app.wait_for("id:dataview-fallback-bad_snapshot")
        .expect("native error fallback rendered");
    assert!(app.shows("DataView fallback (0 rows): snapshot did not decode"));
    assert!(app.shows("NATIVE: FY26 ARR $42M"));
    assert!(app.shows("Open filing"));
    for sibling in ["ok_tile", "src_link"] {
        assert!(
            !app.screen()
                .matches(&format!("id:dataview-fallback-{sibling}"))
                .unwrap()
        );
    }
    {
        let diags = harness.diagnostics.lock().expect("diags");
        let reported: Vec<_> = diags
            .iter()
            .filter(|d| d.code.as_deref() == Some("COMPONENT_ERROR"))
            .filter(|d| d.component_id.as_deref() == Some("bad_snapshot"))
            .collect();
        assert_eq!(reported.len(), 1);
        assert_eq!(reported[0].kind, DiagnosticKind::A2uiError);
        assert_eq!(reported[0].component_type.as_deref(), Some("BadSnapshot"));
        assert_eq!(
            reported[0].message.as_deref(),
            Some("snapshot did not decode")
        );
    }

    // A press handler holding a clone of `ctx.open_link` reaches the surface's `on_open_link`.
    app.press("id:a2ui-dom-src_link-open")
        .expect("press native link");
    assert!(app.screen().opened_urls().is_empty());
    {
        let links = harness.links.lock().expect("links");
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].component_id.as_str(), "src_link");
        assert_eq!(links[0].url.as_str(), "https://example.org/filing");
    }

    // Failed block shows failed chrome + retry button; degraded block shows content + degraded notice.
    assert!(app.shows("⚠ This block could not be loaded"));
    assert!(!app.shows("Hidden when failed"));
    assert!(app.shows("Partial data"));
    assert!(app.shows("◑ Part of this data is missing"));

    app.press("id:block-retry-failed_blk")
        .expect("press retry button");
    {
        let retries = harness.retries.lock().expect("retries");
        assert_eq!(retries.len(), 1);
        assert_eq!(retries[0].component_id.as_str(), "failed_blk");
    }

    // Unknown component failed closed with diagnostic and took no layout.
    assert!(!app.screen().matches("id:a2ui-dom-mystery").unwrap());
    {
        let diags = harness.diagnostics.lock().expect("diags");
        assert!(diags.iter().any(|d| {
            d.kind == DiagnosticKind::UnknownComponent
                && d.component_id.as_deref() == Some("mystery")
                && d.component_type.as_deref() == Some("NoSuchWidget")
        }));
        assert!(diags.iter().any(|d| {
            d.code.as_deref() == Some("COMPONENT_ERROR")
                && d.component_id.as_deref() == Some("broken_viz")
        }));
    }
}

// --- Test 4: Reactive card_class/design_recipe without remounting or focus loss + Standard primitives ---

#[derive(Clone, Default)]
struct ReactiveStyleHarness {
    native_mounts: Arc<Mutex<usize>>,
    registry: CatalogRegistryHandle,
}

struct ReactiveStyleApp;

impl Component for ReactiveStyleApp {
    type Props = ();
    type Event = NoEvent;

    fn view(_: (), _cx: Scope<NoEvent>) -> impl IntoElement {
        let harness = engine_context::<ReactiveStyleHarness>()
            .expect("ReactiveStyleHarness in EngineContext")
            .as_ref()
            .clone();
        let use_alt_style = signal(false);
        let value_present = signal(false);
        let preview_step = signal(0_u8);

        let surface = create_surface(
            "style.r1",
            json!([
                { "id": "root", "component": "Column", "children": ["probe", "recipe", "card", "flt", "choice", "note", "summary", "alert"] },
                { "id": "summary", "component": "Narrative", "text": "**Reported** results", "citations": ["card_txt"] },
                { "id": "alert", "component": "Callout", "tone": "warning", "text": "Keep this callout" },
                { "id": "probe", "component": "MountProbe", "@catalogId": "example.org/probe/v1" },
                { "id": "recipe", "component": "RecipeProbe", "@catalogId": "example.org/probe/v1" },
                { "id": "card", "component": "Card", "title": "Live card", "child": "card_txt" },
                { "id": "card_txt", "component": "Text", "text": "Inside live card" },
                {
                    "id": "flt",
                    "component": "FilterBar",
                    "filterId": "period",
                    "label": "Period",
                    "defaultValue": "annual",
                    "options": [
                        { "label": "Annual", "value": "annual" },
                        { "label": "Quarterly", "value": "quarterly" }
                    ]
                },
                {
                    "id": "choice",
                    "component": "ChoicePicker",
                    "label": "Mode",
                    "options": [
                        { "label": "Brief", "value": "brief" },
                        { "label": "Full", "value": "full" }
                    ],
                    "value": { "@path": "/ui/mode" }
                },
                { "id": "note", "component": "TextField", "label": "Draft", "value": { "@path": "/ui/note" } }
            ]),
            json!({ "ui": { "mode": "brief", "note": "" } }),
        );

        view()
            .flex_col()
            .w_full()
            .child(
                button()
                    .test_id("toggle-style")
                    .on_press(move || use_alt_style.update(|v| *v = !*v))
                    .child(text("Toggle style")),
            )
            .child(
                button()
                    .test_id("next-preview")
                    .on_press(move || preview_step.update(|step| *step += 1))
                    .child(text("Next preview")),
            )
            .child(
                button()
                    .test_id("toggle-val")
                    .on_press(move || value_present.update(|v| *v = !*v))
                    .child(text("Toggle val")),
            )
            .child(
                data_as_of()
                    .test_id("rust-as-of")
                    .snapshot(Some(json!({ "asOf": "2026-12-14" })))
                    .as_of(SharedString::new_static("/asOf")),
            )
            .child(
                value_text()
                    .test_id("rust-val-comp")
                    .value(move || {
                        value_present
                            .get()
                            .then(|| SharedString::new_static("$99.5M"))
                    })
                    .label(SharedString::new_static("ARR"))
                    .no_value(SharedString::new_static("no value")),
            )
            .child(value_text_view(
                Some("rust-val-helper-missing"),
                None,
                "Helper missing",
                "no value",
                false,
            ))
            .child(
                upgrade_notice()
                    .test_id("rust-upgrade-comp")
                    .detail(Some(SharedString::new_static("example.org/future/v3"))),
            )
            .child(
                gen_ui_surface()
                    .bot_id(SharedString::new_static("bot"))
                    .item_key(SharedString::new_static("live"))
                    .surface(Some(surface))
                    .narrative_preview(move || {
                        let (surface_id, component_id, text) = match preview_step.get() {
                            1 => ("other", "summary", "Wrong surface"),
                            2 => ("style.r1", "alert", "Wrong component"),
                            3 => ("style.r1", "summary", "**"),
                            4 => ("style.r1", "summary", "**partial"),
                            5 => ("style.r1", "summary", "**partial*"),
                            6 => (
                                "style.r1",
                                "summary",
                                "**partial** [link](https://example.org)",
                            ),
                            7 => (
                                "style.r1",
                                "summary",
                                "**partial** [link](https://example.org)\n\n- First item",
                            ),
                            8 => (
                                "style.r1",
                                "summary",
                                "**partial** [link](https://example.org)\n\n- First item\n- **Sec",
                            ),
                            9 => (
                                "style.r1",
                                "summary",
                                "**partial** [link](https://example.org)\n\n- First item\n- **Second** item",
                            ),
                            _ => return None,
                        };
                        Some(NarrativePreview {
                            surface_id: SharedString::new_static(surface_id),
                            component_id: SharedString::new_static(component_id),
                            text: SharedString::new_static(text),
                        })
                    })
                    .catalog_registry_id(Some(harness.registry.id()))
                    .card_class(move || {
                        use_alt_style
                            .get()
                            .then(|| SharedString::new_static("gap-2 rounded-lg bg-muted p-3"))
                    })
                    .design_recipe(move || {
                        use_alt_style.get().then(|| DesignRecipe {
                            button_secondary_class: Some(SharedString::new_static(
                                "bg-destructive",
                            )),
                            button_primary_class: Some(SharedString::new_static("bg-primary")),
                            radius: Some(10.0),
                            ..DesignRecipe::default()
                        })
                    }),
            )
    }
}

fn reactive_style_harness() -> ReactiveStyleHarness {
    let mounts = Arc::new(Mutex::new(0usize));
    let mounts_cb = Arc::clone(&mounts);
    let registry = CatalogRegistryHandle::with_standard();
    let probe_def = json!({
        "protocolVersion": "1.0",
        "catalogId": "example.org/probe/v1",
        "components": {
            "MountProbe": {
                "type": "object",
                "properties": { "component": { "const": "MountProbe" } },
                "required": ["component"]
            },
            "RecipeProbe": {
                "type": "object",
                "properties": { "component": { "const": "RecipeProbe" } },
                "required": ["component"]
            },
            "NeedsHeadline": {
                "type": "object",
                "properties": {
                    "component": { "const": "NeedsHeadline" },
                    "headline": { "type": "string" }
                },
                "required": ["component", "headline"]
            }
        }
    });
    let mut renderers: BTreeMap<String, NativeComponentRenderer> = BTreeMap::new();
    renderers.insert(
        "MountProbe".to_owned(),
        Arc::new(move |ctx| {
            *mounts_cb.lock().expect("mounts") += 1;
            Ok(view()
                .test_id(ctx.test_id)
                .child(text("Probe mounted"))
                .into_element())
        }),
    );
    renderers.insert(
        "RecipeProbe".to_owned(),
        Arc::new(|ctx| {
            let radius = ctx.design_recipe.get().and_then(|r| r.radius);
            Ok(text(SharedString::from(format!("recipe radius {radius:?}"))).into_element())
        }),
    );
    renderers.insert(
        "NeedsHeadline".to_owned(),
        Arc::new(|ctx| {
            let headline = ctx.props["headline"].as_str().expect("no headline");
            Ok(text(SharedString::from(headline.to_owned())).into_element())
        }),
    );
    registry
        .with_mut(|r| r.register_native_catalog(&probe_def, renderers))
        .expect("register probe");

    ReactiveStyleHarness {
        native_mounts: mounts,
        registry,
    }
}

#[test]
fn narrative_prefix_formats_scoped_markdown_and_clears_without_remounting() {
    let harness = reactive_style_harness();
    let mut app = start_with_context::<ReactiveStyleApp, _>(harness.clone());
    let has =
        |app: &Headless, needle: &str| app.screen().texts().iter().any(|t| t.contains(needle));
    app.wait_for("text:Inside live card").unwrap();
    for _ in 0..2 {
        app.press("id:next-preview").unwrap();
        assert!(has(&app, "Reported results") && has(&app, "Keep this callout"));
        assert!(!has(&app, "Wrong"));
    }
    app.press("id:next-preview").unwrap();
    assert!(!has(&app, "**"));
    for _ in 0..2 {
        app.press("id:next-preview").unwrap();
        assert!(app.shows("partial") && !has(&app, "*partial"));
    }
    assert!(!has(&app, "Reported results") && !has(&app, "[1]"));
    app.press("id:next-preview").unwrap();
    let paragraph = "partial [link](https://example.org)";
    assert!(app.shows(paragraph));
    let weight = |app: &Headless, word: &str| {
        app.screen()
            .span_style(&format!("text:{word}"))
            .unwrap()
            .font_weight
    };
    assert_eq!(weight(&app, "partial"), FontWeight::SEMIBOLD.0);
    assert!(weight(&app, "[link]") < FontWeight::SEMIBOLD.0);
    let preview = app
        .screen()
        .layout_nodes()
        .into_iter()
        .filter_map(|node| node.text)
        .find(|run| run.text.text == paragraph)
        .expect("preview paragraph");
    assert!(preview.text.links.is_empty());

    let bullets = |app: &Headless| {
        app.screen()
            .count("id:a2ui-live-summary >> text:•")
            .unwrap()
    };
    app.press("id:next-preview").unwrap();
    assert!(app.shows("First item"));
    assert_eq!(bullets(&app), 1);
    app.press("id:next-preview").unwrap();
    assert!(app.shows(paragraph) && app.shows("First item") && app.shows("Sec"));
    assert_eq!(bullets(&app), 2);
    assert_eq!(weight(&app, "partial"), FontWeight::SEMIBOLD.0);
    app.press("id:next-preview").unwrap();
    assert!(app.shows(paragraph) && app.shows("First item") && app.shows("Second item"));
    assert_eq!(bullets(&app), 2);
    assert_eq!(weight(&app, "Second"), FontWeight::SEMIBOLD.0);
    assert!(has(&app, "Keep this callout") && !has(&app, "[1]"));

    app.press("id:next-preview").unwrap();
    assert!(!has(&app, "partial") && !has(&app, "First item") && !has(&app, "Second item"));
    assert!(has(&app, "Reported results") && has(&app, "[1]"));
    assert_eq!(weight(&app, "Reported"), FontWeight::SEMIBOLD.0);
    assert_eq!(*harness.native_mounts.lock().unwrap(), 1);
}

#[test]
fn reactive_style_updates_preserve_focus_without_remount_and_primitives_work() {
    let harness = reactive_style_harness();
    let mut app = start_with_context::<ReactiveStyleApp, _>(harness.clone());

    app.wait_for("text:Inside live card")
        .expect("live surface mounted");
    assert_eq!(*harness.native_mounts.lock().expect("mounts"), 1);

    // Primitives: DataAsOf test_id, ValueText missing (zero text child) vs present, UpgradeNotice.
    assert!(app.screen().matches("id:rust-as-of").unwrap());
    assert!(app.shows("Data as of 2026-12-14"));
    assert!(app.screen().matches("id:rust-val-comp").unwrap());
    assert!(!app.shows("$99.5M"));
    assert!(app.screen().matches("id:rust-val-helper-missing").unwrap());
    assert!(app.screen().matches("id:rust-upgrade-comp").unwrap());
    assert!(app.shows("example.org/future/v3"));

    app.press("id:toggle-val").expect("toggle val present");
    app.wait_for("text:$99.5M").expect("value text shown");
    app.press("id:toggle-val").expect("toggle val missing");
    assert!(!app.shows("$99.5M"));

    // Focus TextField and type before switching card_class / design_recipe.
    app.type_text("id:a2ui-live-note-input", "abc")
        .expect("type into text field");
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-live-note-input")
            .unwrap(),
        Some("abc")
    );

    let bg_before = app
        .screen()
        .view_style("id:a2ui-live-card")
        .unwrap()
        .and_then(|s| s.background_color);

    assert!(app.shows("recipe radius None"));
    app.press("id:toggle-style").expect("toggle live style");
    assert!(
        app.shows("recipe radius Some(10.0)"),
        "a native component without dynamic props must follow the live recipe"
    );
    let bg_after = app
        .screen()
        .view_style("id:a2ui-live-card")
        .unwrap()
        .and_then(|s| s.background_color);
    assert_ne!(
        bg_before, bg_after,
        "card background must update reactively when card_class switches"
    );
    assert_eq!(
        *harness.native_mounts.lock().expect("mounts"),
        1,
        "switching card_class and design_recipe must NEVER remount GenUiSurface"
    );
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-live-note-input")
            .unwrap(),
        Some("abc")
    );
}

// --- Test 5: Buttons with long model labels stay inside a narrow surface ---

struct NarrowApp;

impl Component for NarrowApp {
    type Props = ();
    type Event = NoEvent;

    fn view(_: (), _cx: Scope<NoEvent>) -> impl IntoElement {
        let long = "a very long label that the model wrote for this button and that cannot fit";
        let surface = create_surface(
            "narrow.r1",
            json!([
                { "id": "root", "component": "Column", "children": ["flt", "form", "confirm"] },
                {
                    "id": "flt",
                    "component": "FilterBar",
                    "filterId": "period",
                    "label": "Period",
                    "defaultValue": "long",
                    "options": [{ "label": long, "value": "long" }]
                },
                {
                    "id": "form",
                    "component": "Form",
                    "children": ["choice"],
                    "submitLabel": long,
                    "action": { "event": { "name": "pick", "context": { "pick": { "@path": "/ui/pick" } } } }
                },
                {
                    "id": "choice",
                    "component": "ChoicePicker",
                    "label": "Pick",
                    "options": [{ "label": long, "value": "long" }],
                    "value": { "@path": "/ui/pick" }
                },
                {
                    "id": "confirm",
                    "component": "Confirm",
                    "message": "Go?",
                    "confirmLabel": long,
                    "cancelLabel": long,
                    "action": { "event": { "name": "go" } }
                }
            ]),
            json!({ "ui": { "pick": "long" } }),
        );
        view().test_id("narrow-host").w(px(220.0)).child(
            gen_ui_surface()
                .bot_id(SharedString::new_static("bot"))
                .item_key(SharedString::new_static("narrow"))
                .surface(Some(surface))
                .projection(Some(SurfaceProjection {
                    rev: 1,
                    accepted_actions: Vec::new(),
                })),
        )
    }
}

#[test]
fn buttons_with_long_model_labels_stay_inside_a_narrow_surface() {
    let mut app = start_with_context::<NarrowApp, _>(());
    app.wait_for("text:Go?").expect("narrow surface mounted");
    let nodes = app.screen().layout_nodes();
    let right_edge = |id: &str| {
        let b = nodes
            .iter()
            .find(|n| n.test_id.as_deref() == Some(id))
            .unwrap_or_else(|| panic!("{id} rendered"))
            .bounds;
        b.origin.x.0 + b.size.width.0
    };
    let host = right_edge("narrow-host");
    for id in [
        "a2ui-narrow-flt-option-long",
        "a2ui-narrow-choice-option-long",
        "a2ui-narrow-form-submit",
        "a2ui-narrow-confirm-confirm",
        "a2ui-narrow-confirm-cancel",
    ] {
        assert!(right_edge(id) <= host + 0.5, "{id} drew past the surface");
    }
    // The label text inside each button wraps too: nothing under the host draws past it.
    let host_id = nodes
        .iter()
        .find(|n| n.test_id.as_deref() == Some("narrow-host"))
        .expect("host")
        .id;
    let under_host = |start: &nsh_testing::LayoutNode| {
        let mut parent = start.parent;
        while let Some(p) = nodes.iter().find(|p| p.id == parent) {
            if p.id == host_id {
                return true;
            }
            parent = p.parent;
        }
        false
    };
    for n in nodes.iter().filter(|n| under_host(n)) {
        assert!(
            n.bounds.origin.x.0 + n.bounds.size.width.0 <= host + 0.5,
            "{:?} drew past the surface: {:?}",
            n.test_id,
            n.bounds
        );
    }
}

#[test]
fn a_second_press_clears_a_single_choice() {
    let harness = FullCatalogHarness::default();
    let mut app = start_with_context::<FullCatalogApp, _>(harness.clone());
    app.wait_for("text:List item").expect("surface rendered");

    // "weekly" starts picked. Clearing it leaves the other form's choice alone.
    app.press("id:a2ui-cat-frequency-option-weekly")
        .expect("clear weekly");
    app.press("id:a2ui-cat-form-submit").expect("submit form");
    // A cleared picker takes a new choice, and an unpicked option replaces a picked one.
    app.press("id:a2ui-cat-choice-option-brief")
        .expect("clear brief");
    app.press("id:a2ui-cat-choice-option-brief")
        .expect("pick brief");
    app.press("id:a2ui-cat-choice-option-full")
        .expect("pick full");
    app.press("id:a2ui-cat-mode_form-submit")
        .expect("submit mode");

    let actions = harness.actions.lock().expect("actions");
    let contexts: Vec<&Value> = actions.iter().map(|a| &a.context).collect();
    assert_eq!(
        contexts,
        [
            &json!({ "frequency": null, "note": "" }),
            &json!({ "mode": "full" })
        ]
    );
    assert!(harness.diagnostics.lock().expect("diags").is_empty());
}

#[component]
fn NarrativeLabelsApp(_cx: Scope<NoEvent>) -> impl IntoElement {
    let labels = signal(vec![
        NarrativeLabel {
            component_id: SharedString::new_static("web"),
            label: SharedString::new_static("Based on web sources"),
        },
        NarrativeLabel {
            component_id: SharedString::new_static("empty"),
            label: SharedString::default(),
        },
    ]);
    let surface = create_surface(
        "labels.r1",
        json!([
            { "id": "root", "component": "Column", "children": ["plain", "web", "empty", "call", "note"] },
            { "id": "plain", "component": "Narrative", "text": "Plain passage" },
            { "id": "web", "component": "Narrative", "text": "Web passage" },
            { "id": "empty", "component": "Narrative", "text": "Empty label" },
            { "id": "call", "component": "Callout", "tone": "warning", "text": "Callout passage" },
            { "id": "note", "component": "TextField", "label": "Draft", "value": { "@path": "/ui/note" } }
        ]),
        json!({ "ui": { "note": "" } }),
    );
    view()
        .flex_col()
        .w_full()
        .child(
            button()
                .test_id("label-callout")
                .on_press(move || {
                    labels.set(vec![NarrativeLabel {
                        component_id: SharedString::new_static("call"),
                        label: SharedString::new_static("Based on web sources"),
                    }]);
                })
                .child(text("Label callout")),
        )
        .child(
            gen_ui_surface()
                .bot_id(SharedString::new_static("bot"))
                .item_key(SharedString::new_static("labels"))
                .surface(Some(surface))
                .narrative_labels(move || labels.get()),
        )
}

#[test]
fn a_labelled_passage_takes_its_own_header_and_the_others_keep_the_shared_one() {
    let mut app = start_with_context::<NarrativeLabelsApp, _>(());
    app.wait_for("text:Web passage").unwrap();
    let count = |app: &Headless, sel: &str| app.screen().count(sel).unwrap();
    let header = |id: &str, label: &str| format!("id:a2ui-labels-{id} >> text:{label}");
    assert_eq!(count(&app, &header("web", "Based on web sources")), 1);
    for id in ["plain", "empty"] {
        assert_eq!(count(&app, &header(id, "AI interpretation")), 1, "{id}");
    }
    assert_eq!(count(&app, &header("call", "! AI interpretation")), 1);

    // A label change keeps the mounted surface: the draft stays.
    app.type_text("id:a2ui-labels-note-input", "kept").unwrap();
    app.press("id:label-callout").unwrap();
    assert_eq!(count(&app, &header("call", "! Based on web sources")), 1);
    assert_eq!(count(&app, &header("web", "AI interpretation")), 1);
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-labels-note-input")
            .unwrap(),
        Some("kept")
    );
}

// --- Test 7: A newer snapshot of the same revision updates the mounted tree ---

struct GrowingSurfaceApp;

impl Component for GrowingSurfaceApp {
    type Props = ();
    type Event = NoEvent;

    fn view(_: (), _cx: Scope<NoEvent>) -> impl IntoElement {
        let harness = engine_context::<ReactiveStyleHarness>()
            .expect("ReactiveStyleHarness in EngineContext")
            .as_ref()
            .clone();
        let step = signal(0_u8);
        let surface = move || {
            let step = step.get();
            let mut children = vec!["probe", "note", "summary", "bar", "tile", "headline"];
            if step >= 1 {
                children.insert(0, "title");
            }
            Some(create_surface(
                "growing.r1",
                json!([
                    { "id": "root", "component": "Column", "children": children },
                    { "id": "title", "component": "Text", "text": "Late title" },
                    { "id": "probe", "component": "MountProbe", "@catalogId": "example.org/probe/v1" },
                    {
                        "id": "headline",
                        "component": "NeedsHeadline",
                        "@catalogId": "example.org/probe/v1",
                        "headline": { "@path": "/headline" }
                    },
                    {
                        "id": "note",
                        "component": "TextField",
                        "label": if step >= 2 { json!({ "@path": "/noteLabel" }) } else { json!("Draft") },
                        "value": { "@path": "/ui/note" }
                    },
                    {
                        "id": "summary",
                        "component": "Narrative",
                        "text": if step == 0 { "Revenue" } else { "Revenue **grew**" }
                    },
                    { "id": "bar", "component": "Progress", "fraction": if step == 0 { 0.25 } else { 0.75 } },
                    if step == 0 {
                        json!({ "id": "tile", "component": "MetricTile", "label": "Margin" })
                    } else {
                        json!({ "id": "tile", "component": "MetricTile", "label": "Margin", "valueText": "42.5%" })
                    }
                ]),
                json!({
                    "ui": { "note": "" },
                    "noteLabel": if step == 3 { "Renamed by data" } else { "Renamed" },
                    "headline": if step == 3 { json!("Q3 is in") } else { json!(null) }
                }),
            ))
        };
        view()
            .flex_col()
            .w_full()
            .child(
                button()
                    .test_id("next-snapshot")
                    .on_press(move || step.update(|s| *s += 1))
                    .child(text("Next snapshot")),
            )
            .child(
                gen_ui_surface()
                    .bot_id(SharedString::new_static("bot"))
                    .item_key(SharedString::new_static("grow"))
                    .surface(surface)
                    .catalog_registry_id(Some(harness.registry.id())),
            )
    }
}

#[test]
fn a_newer_snapshot_of_the_same_revision_updates_the_mounted_tree() {
    let harness = reactive_style_harness();
    let mut app = start_with_context::<GrowingSurfaceApp, _>(harness.clone());
    app.wait_for("text:Revenue").unwrap();
    // The view that draws `text`, or the one with this test id.
    let node = |app: &Headless, name: &str| {
        app.screen()
            .layout_nodes()
            .into_iter()
            .find(|n| {
                n.test_id.as_deref() == Some(name)
                    || n.text.as_ref().is_some_and(|t| t.text.text == name)
            })
            .unwrap_or_else(|| panic!("{name} is on screen"))
            .id
    };
    // The indicator is the innermost view of the bar.
    let percent = |app: &Headless| {
        let nodes = app.screen().layout_nodes();
        let mut id = node(app, "a2ui-grow-bar");
        let track = nodes.iter().find(|n| n.id == id).unwrap().bounds;
        let mut width = track.size.width;
        while let Some(inner) = nodes.iter().find(|n| n.parent == id) {
            (id, width) = (inner.id, inner.bounds.size.width);
        }
        (width.0 / track.size.width.0 * 100.0).round()
    };
    app.type_text("id:a2ui-grow-note-input", "abc").unwrap();
    let mounted = [
        "a2ui-grow-note-input",
        "a2ui-grow-summary",
        "a2ui-grow-bar",
        "a2ui-grow-tile",
        "a2ui-grow-tile-value",
    ];
    let before = mounted.map(|name| node(&app, name));
    let paragraph = node(&app, "Revenue");
    assert_eq!(percent(&app), 25.0);

    app.press("id:next-snapshot").unwrap();
    assert!(app.shows("Late title") && app.shows("42.5%"));
    assert_eq!(percent(&app), 75.0);
    assert_eq!(mounted.map(|name| node(&app, name)), before);
    assert_eq!(node(&app, "Revenue grew"), paragraph);
    assert_eq!(*harness.native_mounts.lock().unwrap(), 1);

    // An input that changed is built again and takes over the focus and the draft.
    app.press("id:next-snapshot").unwrap();
    assert!(app.shows("Renamed"));
    app.press_key("d").unwrap();
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-grow-note-input")
            .unwrap(),
        Some("abcd")
    );

    // So is one whose label comes from data that changed. A component that failed on the old data
    // is tried again.
    app.wait_for("id:fallback-headline").unwrap();
    app.press("id:next-snapshot").unwrap();
    assert!(app.shows("Renamed by data"));
    assert!(app.shows("Q3 is in"));
    app.press_key("e").unwrap();
    assert_eq!(
        app.screen()
            .input_field_text("id:a2ui-grow-note-input")
            .unwrap(),
        Some("abcde")
    );
    assert_eq!(*harness.native_mounts.lock().unwrap(), 1);
}
