#![forbid(unsafe_code)]
//! A2UI v1.0 NSH adapter conformance tests on the native Rust `gen-ui-nsh` renderer.

use std::sync::{Arc, Mutex};

use gen_ui_nsh::{DiagnosticKind, SurfaceDiagnosticEvent, gen_ui_surface};
use nsh_core::element::EngineContext;
use nsh_core::prelude::*;
use nsh_engine::EngineConfig;
use nsh_testing::{Headless, windowed_root};
use serde_json::{Value, json};

#[derive(Clone)]
struct ConformanceCtx {
    surface: Value,
    diagnostics: Arc<Mutex<Vec<SurfaceDiagnosticEvent>>>,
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
        gen_ui_surface()
            .bot_id(SharedString::new_static("conf"))
            .item_key(SharedString::new_static("c1"))
            .surface(Some(ctx.surface))
            .profile(true)
            .on_diagnostic(move |d: &SurfaceDiagnosticEvent| {
                diags.lock().expect("diags").push(d.clone());
            })
    }
}

fn mount_surface(surface: Value) -> (Headless, Arc<Mutex<Vec<SurfaceDiagnosticEvent>>>) {
    let diagnostics = Arc::new(Mutex::new(Vec::new()));
    let ctx = ConformanceCtx {
        surface,
        diagnostics: Arc::clone(&diagnostics),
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
                { "id": "root", "component": "Column", "children": ["summary", "items_list", "a11y_badge"] },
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
                        "description": "Computed directly from source"
                    }
                }
            ],
            "dataModel": {
                "stats": { "total": 3, "ratio": 98.45 },
                "items": [{ "name": "Alpha" }, { "name": "Beta" }, { "name": "Gamma" }]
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
    assert!(diags.lock().expect("diags").is_empty());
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
