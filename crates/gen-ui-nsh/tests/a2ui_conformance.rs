#![forbid(unsafe_code)]
//! A2UI v1.0 NSH adapter conformance tests on the native Rust `gen-ui-nsh` renderer.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use gen_ui_core::data_model::DataModel;
use gen_ui_nsh::{
    CatalogRegistryHandle, DiagnosticKind, NativeComponentRenderer, SurfaceDiagnosticEvent,
    gen_ui_surface, resolve_accessibility,
};
use nsh_core::element::EngineContext;
use nsh_core::prelude::*;
use nsh_engine::EngineConfig;
use nsh_testing::{Headless, windowed_root};
use serde_json::{Value, json};

#[derive(Clone)]
struct ConformanceCtx {
    surface: Value,
    diagnostics: Arc<Mutex<Vec<SurfaceDiagnosticEvent>>>,
    registry: Option<CatalogRegistryHandle>,
}

struct ConformanceApp;

impl Component for ConformanceApp {
    type Props = ();
    type Event = NoEvent;

    fn view(_: (), _cx: Scope<NoEvent>) -> impl IntoElement {
        let ctx = engine_context::<ConformanceCtx>()
            .expect("ConformanceCtx in EngineContext")
            .as_ref()
            .clone();
        let diags = ctx.diagnostics;
        let mut surf = gen_ui_surface()
            .bot_id(SharedString::new_static("conf"))
            .item_key(SharedString::new_static("c1"))
            .surface(Some(ctx.surface))
            .profile(true)
            .on_diagnostic(move |d: &SurfaceDiagnosticEvent| {
                diags.lock().expect("diags").push(d.clone());
            });
        if let Some(reg) = ctx.registry {
            surf = surf.catalog_registry_id(Some(reg.id()));
        }
        surf
    }
}

fn mount_surface(surface: Value) -> (Headless, Arc<Mutex<Vec<SurfaceDiagnosticEvent>>>) {
    mount_surface_with_registry(surface, None)
}

fn mount_surface_with_registry(
    surface: Value,
    registry: Option<CatalogRegistryHandle>,
) -> (Headless, Arc<Mutex<Vec<SurfaceDiagnosticEvent>>>) {
    let diagnostics = Arc::new(Mutex::new(Vec::new()));
    let ctx = ConformanceCtx {
        surface,
        diagnostics: Arc::clone(&diagnostics),
        registry,
    };
    let config = EngineConfig {
        viewport: Size::new(Points(1000.0), Points(1800.0)),
        context: EngineContext::default().with(ctx),
        ..EngineConfig::new(windowed_root::<ConformanceApp>())
    };
    let app = Headless::start(config).expect("headless starts");
    (app, diagnostics)
}

#[test]
fn template_loops_expressions_and_accessibility_conform_to_a2ui_v1() {
    let surface = json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": "conf.r1",
            "catalogId": "aimpact-inc/gen-ui/standard/v1",
            "components": [
                { "id": "root", "component": "Column", "children": ["summary", "items_list", "a11y_badge", "email_input"] },
                {
                    "id": "summary",
                    "component": "Text",
                    "text": {
                        "@call": "formatString",
                        "args": { "value": "Total: ${/stats/total} (${formatNumber(value: /stats/ratio, decimals: 1)}%)" }
                    }
                },
                {
                    "id": "items_list",
                    "component": "List",
                    "children": { "componentId": "row_item", "path": "/items" }
                },
                {
                    "id": "row_item",
                    "component": "Text",
                    "text": {
                        "@call": "formatString",
                        "args": { "value": "Item #${@index(offset: 1)}: ${name}" }
                    }
                },
                {
                    "id": "a11y_badge",
                    "component": "Badge",
                    "label": "Verified",
                    "@accessibility": {
                        "label": "Verified metric badge",
                        "description": "Computed directly from source",
                        "live": "polite"
                    }
                },
                {
                    "id": "email_input",
                    "component": "TextField",
                    "label": "Your Email",
                    "value": { "@path": "/ui/email" },
                    "@accessibility": {
                        "description": "Enter a valid email address",
                        "live": "assertive"
                    }
                }
            ],
            "dataModel": {
                "stats": { "total": 3, "ratio": 98.45 },
                "items": [{ "name": "Alpha" }, { "name": "Beta" }, { "name": "Gamma" }],
                "ui": { "email": "" }
            }
        }
    });

    let (mut app, diags) = mount_surface(surface);
    app.wait_for("text:Total: 3 (98.5%)")
        .expect("expression rendered");
    assert!(app.shows("Item #1: Alpha"));
    assert!(app.shows("Item #2: Beta"));
    assert!(app.shows("Item #3: Gamma"));

    // Template rows receive deterministic scoped testIDs.
    assert!(app.screen().matches("id:a2ui-c1-row_item-items_0").unwrap());
    assert!(app.screen().matches("id:a2ui-c1-row_item-items_1").unwrap());
    assert!(app.screen().matches("id:a2ui-c1-row_item-items_2").unwrap());

    // `@accessibility` description propagates onto the native element.
    assert_eq!(
        app.screen()
            .accessibility_description("id:a2ui-c1-a11y_badge")
            .unwrap()
            .as_deref(),
        Some("Computed directly from source")
    );

    // `TextField` attaches `role = Textbox` and `@accessibility` directly on the `Input`.
    let input_a11y = app
        .screen()
        .accessibility(Some("id:a2ui-c1-email_input-input"))
        .unwrap()
        .expect("TextField Input must be in accessibility tree");
    assert_eq!(input_a11y.role, Some(AccessibilityRole::Textbox));
    assert_eq!(input_a11y.label.as_deref(), Some("Your Email"));
    assert_eq!(
        input_a11y.description.as_deref(),
        Some("Enter a valid email address")
    );
    assert!(app.screen().matches("id:a2ui-c1-email_input").unwrap());

    assert!(diags.lock().expect("diags").is_empty());
}

#[test]
fn resolve_accessibility_reads_v1_live_attribute_with_legacy_fallback() {
    let model = DataModel::from_object(
        json!({ "lbl": "Alert", "hide": true })
            .as_object()
            .unwrap()
            .clone(),
    );
    let raw_v1 = json!({
        "id": "alert",
        "component": "Text",
        "@accessibility": {
            "label": { "@path": "/lbl" },
            "description": "Critical",
            "live": "assertive",
            "liveRegion": "polite",
            "hidden": { "@path": "/hide" }
        }
    });
    let resolved = resolve_accessibility(&raw_v1, &model, "/", None);
    assert_eq!(resolved.label.as_deref(), Some("Alert"));
    assert_eq!(resolved.description.as_deref(), Some("Critical"));
    assert_eq!(resolved.live_region.as_deref(), Some("assertive"));
    assert!(resolved.hidden);

    let raw_legacy = json!({
        "id": "status",
        "component": "Text",
        "@accessibility": { "liveRegion": "polite" }
    });
    let resolved_legacy = resolve_accessibility(&raw_legacy, &model, "/", None);
    assert_eq!(resolved_legacy.live_region.as_deref(), Some("polite"));
}

#[test]
fn cycles_unknown_components_blocked_writes_and_raw_html_fail_closed() {
    let surface = json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": "conf.r2",
            "catalogId": "aimpact-inc/gen-ui/standard/v1",
            "components": [
                { "id": "root", "component": "Column", "children": ["safe_text", "bad_html", "cycle_a", "ghost", "blocked_input"] },
                { "id": "safe_text", "component": "Text", "text": "Safe content" },
                { "id": "bad_html", "component": "Text", "text": "Unsafe <script>alert(1)</script>" },
                { "id": "cycle_a", "component": "Card", "child": "cycle_b" },
                { "id": "cycle_b", "component": "Card", "child": "cycle_a" },
                { "id": "ghost", "component": "UnknownGadget" },
                { "id": "blocked_input", "component": "TextField", "label": "Host path", "value": { "@path": "/bindings/secret" } }
            ],
            "dataModel": { "bindings": { "secret": "locked" }, "status": {}, "ui": {} }
        }
    });

    let (mut app, diags) = mount_surface(surface);
    app.wait_for("text:Safe content")
        .expect("safe sibling renders");

    // Raw HTML text rejected with diagnostic and renders empty.
    assert!(!app.shows("alert(1)"));
    assert!(diags.lock().expect("diags").iter().any(|d| {
        d.kind == DiagnosticKind::TextMarkup && d.component_id.as_deref() == Some("bad_html")
    }));

    // Cyclic reference fails closed with `CyclicReference` / `CYCLIC_REFERENCE` diagnostic.
    assert!(diags.lock().expect("diags").iter().any(|d| {
        d.kind == DiagnosticKind::CyclicReference
            && d.code.as_deref() == Some("CYCLIC_REFERENCE")
            && d.component_id.as_deref() == Some("cycle_a")
    }));

    // Unknown component takes no layout and emits UnknownComponent diagnostic.
    assert!(!app.screen().matches("id:a2ui-c1-ghost").unwrap());
    assert!(diags.lock().expect("diags").iter().any(|d| {
        d.kind == DiagnosticKind::UnknownComponent
            && d.component_id.as_deref() == Some("ghost")
            && d.component_type.as_deref() == Some("UnknownGadget")
    }));

    // Profile mode blocks reader writes to Host-owned `/bindings/*` paths and emits WriteBlocked.
    app.type_text("id:a2ui-c1-blocked_input-input", "tamper")
        .expect("attempt typing into host-owned binding");
    assert!(diags.lock().expect("diags").iter().any(|d| {
        d.kind == DiagnosticKind::WriteBlocked && d.path.as_deref() == Some("/bindings/secret")
    }));
}

#[test]
fn keyed_template_repeater_preserves_row_identity_across_insert_reorder_and_delete() {
    let row_mounts: Arc<Mutex<BTreeMap<String, usize>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let mounts_cb = Arc::clone(&row_mounts);

    let registry = CatalogRegistryHandle::with_standard();
    let probe_catalog = json!({
        "protocolVersion": "1.0",
        "catalogId": "example.org/repeater-probe/v1",
        "components": {
            "KeyedRow": {
                "type": "object",
                "properties": {
                    "component": { "const": "KeyedRow" },
                    "child": { "type": "string" }
                },
                "required": ["component", "child"]
            }
        }
    });

    let mut renderers: BTreeMap<String, NativeComponentRenderer> = BTreeMap::new();
    renderers.insert(
        "KeyedRow".to_owned(),
        Arc::new(move |ctx| {
            *mounts_cb
                .lock()
                .expect("mounts")
                .entry(ctx.data_path.to_owned())
                .or_insert(0) += 1;
            let child_id = ctx.raw.get("child").and_then(Value::as_str).unwrap_or("");
            Ok(view()
                .test_id(ctx.test_id)
                .child((ctx.render_child)(child_id, ctx.data_path, None))
                .into_element())
        }),
    );
    registry
        .with_mut(|r| r.register_native_catalog(&probe_catalog, renderers))
        .expect("register repeater probe catalog");

    // `ChoicePicker` with `selectionMode: "multiple"` writes an array to `/ui/items`,
    // exercising real insert and delete mutations on the keyed `each` template repeater.
    let surface = json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": "rep.r1",
            "catalogId": "aimpact-inc/gen-ui/standard/v1",
            "components": [
                { "id": "root", "component": "Column", "children": ["picker", "items_list"] },
                {
                    "id": "picker",
                    "component": "ChoicePicker",
                    "label": "Items",
                    "selectionMode": "multiple",
                    "options": [
                        { "label": "Alpha", "value": "Alpha" },
                        { "label": "Gamma", "value": "Gamma" },
                        { "label": "Beta", "value": "Beta" }
                    ],
                    "value": { "@path": "/ui/items" }
                },
                {
                    "id": "items_list",
                    "component": "List",
                    "children": { "componentId": "row_shell", "path": "/ui/items" }
                },
                {
                    "id": "row_shell",
                    "component": "KeyedRow",
                    "@catalogId": "example.org/repeater-probe/v1",
                    "child": "row_text"
                },
                {
                    "id": "row_text",
                    "component": "Text",
                    "text": {
                        "@call": "formatString",
                        "args": { "value": "Row: ${.}" }
                    }
                }
            ],
            "dataModel": {
                "ui": { "items": ["Alpha", "Beta"] }
            }
        }
    });

    let (mut app, diags) = mount_surface_with_registry(surface, Some(registry));
    app.wait_for("text:Row: Alpha").expect("initial row 0");
    assert!(app.shows("Row: Beta"));
    {
        let m = row_mounts.lock().expect("mounts");
        assert_eq!(m.get("/ui/items/0"), Some(&1));
        assert_eq!(m.get("/ui/items/1"), Some(&1));
        assert_eq!(m.get("/ui/items/2"), None);
    }

    // Insert "Gamma" in the middle -> ["Alpha", "Gamma", "Beta"].
    // Keyed `each` MUST preserve `/ui/items/0` and `/ui/items/1` without remounting them!
    app.press("id:a2ui-c1-picker-option-Gamma")
        .expect("insert Gamma");
    app.wait_for("text:Row: Gamma").expect("Gamma shown");
    assert!(app.shows("Row: Alpha"));
    assert!(app.shows("Row: Beta"));
    {
        let m = row_mounts.lock().expect("mounts");
        assert_eq!(
            m.get("/ui/items/0"),
            Some(&1),
            "row 0 must keep identity on insert"
        );
        assert_eq!(
            m.get("/ui/items/1"),
            Some(&1),
            "row 1 must keep identity on insert"
        );
        assert_eq!(m.get("/ui/items/2"), Some(&1), "new row 2 mounted once");
    }

    // Delete "Alpha" and "Gamma" -> ["Beta"].
    // Keyed `each` MUST keep `/ui/items/0` mounted with the exact same view identity!
    app.press("id:a2ui-c1-picker-option-Alpha")
        .expect("delete Alpha");
    app.press("id:a2ui-c1-picker-option-Gamma")
        .expect("delete Gamma");
    assert!(app.shows("Row: Beta"));
    assert!(!app.shows("Row: Alpha"));
    assert!(!app.shows("Row: Gamma"));
    {
        let m = row_mounts.lock().expect("mounts");
        assert_eq!(
            m.get("/ui/items/0"),
            Some(&1),
            "row 0 must preserve identity after deleting leading elements"
        );
    }

    assert!(diags.lock().expect("diags").is_empty());
}
