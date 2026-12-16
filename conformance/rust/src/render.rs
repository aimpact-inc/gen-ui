//! Native NSH 0.10 Basic Catalog & custom component renderer for A2UI v1.0 conformance.
//!
//! Reuses `gen-ui-nsh` (`resolve_accessibility`, `apply_accessibility`, `resolve_component_props`,
//! `make_test_id`, `parse_model_text`) and `gen-ui-core` (`DataModel`, `ReaderStateStore`,
//! `expressions`), preserving real native view identities via keyed `nsh_core::prelude::each`
//! and real subscription/disposal tracking via NSH `cleanup` hooks.

use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use gen_ui_nsh::{
    LeafAccessibility, TextFormat, apply_accessibility, make_test_id, parse_model_text,
    resolve_accessibility, resolve_component_props,
};
use nsh_base::{SliderValue, button, slider, tab, tabs, theme};
use nsh_core::element::input;
use nsh_core::geometry::Axis;
use nsh_core::{AccessibilityState, Checked, LiveRegion, prelude::*};
use serde_json::Value;

use crate::session::{
    ActionSideEffect, CONFORMANCE_BOT_ID, CONFORMANCE_ITEM_KEY, MountKey, NotifyKind, SessionState,
    allocate_view_id, evaluate_checks, infer_implicit_label, json_number, lookup_session,
    notify_session, subscribe_session, unsubscribe_session,
};

#[derive(Clone)]
struct RenderEnv {
    session_id: String,
    session: Arc<Mutex<SessionState>>,
    structure_tick: Signal<u64>,
    data_tick: Signal<u64>,
    reader_tick: Signal<u64>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChildState {
    Resolved,
    Pending,
}

#[derive(Clone, PartialEq, Eq)]
struct ChildEntry {
    mount_key: MountKey,
    state: ChildState,
    is_template: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SlotKind {
    SingleChild,
    ChildList,
    TabsActive,
    ModalChildren,
}

/// Props for [`ConformanceSurface`].
#[derive(Debug, Clone, PartialEq, Props)]
pub struct ConformanceSurfaceProps {
    /// Opaque session ID returned by `ConformanceBridge.createSession(...)`.
    pub session_id: Prop<SharedString>,
}

/// Renders the active A2UI v1.0 surface of a conformance session natively in NSH 0.10.
#[component]
pub fn ConformanceSurface(
    props: ConformanceSurfaceProps,
    _cx: Scope<NoEvent>,
) -> impl IntoElement {
    let structure_tick = signal(0u64);
    let data_tick = signal(0u64);
    let reader_tick = signal(0u64);

    let session_id_prop = props.session_id;
    effect(move || {
        let sid = session_id_prop.get();
        if sid.is_empty() {
            return;
        }
        let sub_id = subscribe_session(&sid, structure_tick, data_tick, reader_tick);
        let sid_clean = sid.clone();
        cleanup(move || {
            unsubscribe_session(&sid_clean, sub_id);
        });
    });

    let root_items = move || -> Vec<ChildEntry> {
        let _ = structure_tick.get();
        let sid_str = session_id_prop.get();
        let Some(sess_arc) = lookup_session(&sid_str) else {
            return Vec::new();
        };
        let Ok(guard) = sess_arc.lock() else {
            return Vec::new();
        };
        let Some(surface_id) = guard.visible_surface_id() else {
            return Vec::new();
        };
        let Some(surface) = guard.surfaces.get(surface_id) else {
            return Vec::new();
        };
        let Some(raw) = surface.components.get("root") else {
            return Vec::new();
        };
        let comp_type = raw.get("component").and_then(Value::as_str).unwrap_or("");
        let cat_id = raw
            .get("@catalogId")
            .and_then(Value::as_str)
            .unwrap_or(&surface.default_catalog_id);
        if !guard.has_component(cat_id, comp_type) {
            return Vec::new();
        }
        vec![ChildEntry {
            mount_key: MountKey {
                surface_id: surface_id.to_owned(),
                component_id: "root".to_owned(),
                catalog_id: cat_id.to_owned(),
                state_or_type: comp_type.to_owned(),
                data_path: "/".to_owned(),
                occurrence: 0,
            },
            state: ChildState::Resolved,
            is_template: false,
        }]
    };

    let root_el = each(
        root_items,
        |entry: &ChildEntry| entry.mount_key.clone(),
        move |entry_sig: ReadSignal<ChildEntry>, _idx: ReadSignal<usize>| {
            let sid_str = session_id_prop.get_untracked().to_string();
            let Some(sess_arc) = lookup_session(&sid_str) else {
                return view().into_element();
            };
            let env = RenderEnv {
                session_id: sid_str,
                session: sess_arc,
                structure_tick,
                data_tick,
                reader_tick,
            };
            let entry = entry_sig.get_untracked();
            mount_entry(env, entry, None, Rc::new(BTreeSet::new()))
        },
    );

    view().w_full().child(root_el)
}

fn mount_entry(
    env: RenderEnv,
    entry: ChildEntry,
    tpl_idx: Option<ReadSignal<usize>>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let view_id = allocate_view_id();
    let mount_key = entry.mount_key.clone();
    if let Ok(mut guard) = env.session.lock() {
        guard.register_mount(mount_key.clone(), view_id);
    }

    let sess_clean = Arc::clone(&env.session);
    let key_clean = mount_key.clone();
    cleanup(move || {
        if let Ok(mut guard) = sess_clean.lock() {
            guard.unregister_mount(&key_clean, view_id);
        }
    });

    let test_id = make_test_id(
        CONFORMANCE_ITEM_KEY,
        &mount_key.component_id,
        &mount_key.data_path,
    );

    if entry.state == ChildState::Pending {
        return view().test_id(&test_id).into_element();
    }

    let mut next_anc = (*ancestors).clone();
    next_anc.insert(mount_key.component_id.clone());
    let next_anc = Rc::new(next_anc);

    match mount_key.state_or_type.as_str() {
        "Column" => render_container(env, mount_key, test_id, tpl_idx, next_anc, false, false),
        "Row" => render_container(env, mount_key, test_id, tpl_idx, next_anc, true, false),
        "List" => render_container(env, mount_key, test_id, tpl_idx, next_anc, false, true),
        "Card" => render_card(env, mount_key, test_id, tpl_idx, next_anc),
        "Tabs" => render_tabs(env, mount_key, test_id, tpl_idx, next_anc),
        "Modal" => render_modal(env, mount_key, test_id, tpl_idx, next_anc),
        "Button" => render_button(env, mount_key, test_id, tpl_idx, next_anc),
        "Text" => render_text(env, mount_key, test_id, tpl_idx),
        "TextField" => render_text_field(env, mount_key, test_id, tpl_idx, true),
        "DateTimeInput" => render_text_field(env, mount_key, test_id, tpl_idx, false),
        "CheckBox" => render_checkbox(env, mount_key, test_id, tpl_idx),
        "ChoicePicker" => render_choice_picker(env, mount_key, test_id, tpl_idx),
        "Slider" => render_slider(env, mount_key, test_id, tpl_idx),
        "Image" => render_media(env, mount_key, test_id, tpl_idx, "url", Some(AccessibilityRole::Image)),
        "Video" => render_media(env, mount_key, test_id, tpl_idx, "url", None),
        "AudioPlayer" => render_media(env, mount_key, test_id, tpl_idx, "url", None),
        "Icon" => render_media(env, mount_key, test_id, tpl_idx, "name", Some(AccessibilityRole::Image)),
        "Divider" => render_divider(env, mount_key, test_id, tpl_idx),
        _ => render_custom_leaf(env, mount_key, test_id, tpl_idx),
    }
}

fn render_child_slot(
    env: RenderEnv,
    surface_id: String,
    parent_id: String,
    data_path: String,
    slot_kind: SlotKind,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let env_items = env.clone();
    let anc_items = Rc::clone(&ancestors);
    let items_fn = move || -> Vec<ChildEntry> {
        let _ = env_items.structure_tick.get();
        if matches!(slot_kind, SlotKind::TabsActive | SlotKind::ModalChildren) {
            let _ = env_items.reader_tick.get();
        }

        let Ok(guard) = env_items.session.lock() else {
            return Vec::new();
        };
        let Some(surface) = guard.surfaces.get(&surface_id) else {
            return Vec::new();
        };
        let Some(raw) = surface.components.get(&parent_id) else {
            return Vec::new();
        };

        // Template repeaters depend on DataModel changes as well.
        let is_template_list = slot_kind == SlotKind::ChildList
            && raw.get("children").is_some_and(Value::is_object);
        if is_template_list {
            drop(guard);
            let _ = env_items.data_tick.get();
            let Ok(guard2) = env_items.session.lock() else {
                return Vec::new();
            };
            let Some(surface2) = guard2.surfaces.get(&surface_id) else {
                return Vec::new();
            };
            let Some(raw2) = surface2.components.get(&parent_id) else {
                return Vec::new();
            };
            return collect_child_entries(
                &guard2,
                surface2,
                &parent_id,
                raw2,
                &data_path,
                &anc_items,
            );
        }

        collect_child_entries(&guard, surface, &parent_id, raw, &data_path, &anc_items)
    };

    let anc_render = Rc::clone(&ancestors);
    each(
        items_fn,
        |entry: &ChildEntry| entry.mount_key.clone(),
        move |entry_sig: ReadSignal<ChildEntry>, idx_sig: ReadSignal<usize>| {
            let entry = entry_sig.get_untracked();
            let tpl = entry.is_template.then_some(idx_sig);
            mount_entry(env.clone(), entry, tpl, Rc::clone(&anc_render))
        },
    )
}

fn collect_child_entries(
    session: &SessionState,
    surface: &crate::session::LiveSurface,
    parent_id: &str,
    raw: &Value,
    data_path: &str,
    ancestors: &BTreeSet<String>,
) -> Vec<ChildEntry> {
    let refs = session.active_child_refs(surface, parent_id, raw, data_path);
    let mut seen_occ: HashMap<(String, String, String, String), usize> = HashMap::new();
    let mut out = Vec::new();

    for (child_id, child_path, tpl_idx) in refs {
        if ancestors.contains(&child_id) {
            // Cyclic references do not mount in NSH layout (`occupiesLayout: false`).
            continue;
        }
        let (cat_id, state_or_type, state) = match surface.components.get(&child_id) {
            Some(craw) => {
                let ctype = craw.get("component").and_then(Value::as_str).unwrap_or("");
                let cid = craw
                    .get("@catalogId")
                    .and_then(Value::as_str)
                    .unwrap_or(&surface.default_catalog_id);
                if !session.has_component(cid, ctype) {
                    // Unknown component types take no NSH layout (`occupiesLayout: false`).
                    continue;
                }
                (cid.to_owned(), ctype.to_owned(), ChildState::Resolved)
            }
            None => (
                surface.default_catalog_id.clone(),
                "pending".to_owned(),
                ChildState::Pending,
            ),
        };
        let occ_key = (
            child_id.clone(),
            cat_id.clone(),
            state_or_type.clone(),
            child_path.clone(),
        );
        let occ = *seen_occ.get(&occ_key).unwrap_or(&0);
        seen_occ.insert(occ_key, occ + 1);
        out.push(ChildEntry {
            mount_key: MountKey {
                surface_id: surface.surface_id.clone(),
                component_id: child_id,
                catalog_id: cat_id,
                state_or_type,
                data_path: child_path,
                occurrence: occ,
            },
            state,
            is_template: tpl_idx.is_some(),
        });
    }
    out
}

fn read_a11y(
    env: &RenderEnv,
    mk: &MountKey,
    tpl_idx: Option<ReadSignal<usize>>,
    track: bool,
) -> LeafAccessibility {
    if track {
        let _ = env.structure_tick.get();
        let _ = env.data_tick.get();
    }
    let idx = tpl_idx.map(|s| if track { s.get() } else { s.get_untracked() });
    let Ok(guard) = env.session.lock() else {
        return LeafAccessibility::default();
    };
    let Some(surface) = guard.surfaces.get(&mk.surface_id) else {
        return LeafAccessibility::default();
    };
    let Some(raw) = surface.components.get(&mk.component_id) else {
        return LeafAccessibility::default();
    };
    resolve_accessibility(raw, &surface.data_model, &mk.data_path, idx)
}

fn read_props(
    env: &RenderEnv,
    mk: &MountKey,
    tpl_idx: Option<ReadSignal<usize>>,
    track: bool,
) -> Value {
    if track {
        let _ = env.structure_tick.get();
        let _ = env.data_tick.get();
    }
    let idx = tpl_idx.map(|s| if track { s.get() } else { s.get_untracked() });
    let Ok(guard) = env.session.lock() else {
        return Value::Object(serde_json::Map::new());
    };
    let Some(surface) = guard.surfaces.get(&mk.surface_id) else {
        return Value::Object(serde_json::Map::new());
    };
    let Some(raw) = surface.components.get(&mk.component_id) else {
        return Value::Object(serde_json::Map::new());
    };
    resolve_component_props(raw, &surface.data_model, &mk.data_path, idx)
}

fn apply_reactive_a11y<E: Accessible>(
    el: E,
    env: &RenderEnv,
    mk: &MountKey,
    tpl_idx: Option<ReadSignal<usize>>,
    fallback_label: impl Fn(&RenderEnv, &MountKey, Option<ReadSignal<usize>>) -> Option<String>
        + Clone
        + 'static,
) -> E {
    // Check whether `@accessibility` is static (no dynamic bindings) so static cases can go
    // directly through `gen_ui_nsh::apply_accessibility`, while dynamic cases bind reactively.
    let has_dynamic_a11y = env.session.lock().ok().is_some_and(|guard| {
        guard
            .surfaces
            .get(&mk.surface_id)
            .and_then(|s| s.components.get(&mk.component_id))
            .and_then(|r| r.get("@accessibility"))
            .is_some_and(value_contains_dynamic)
    });

    if !has_dynamic_a11y {
        let a11y = read_a11y(env, mk, tpl_idx, false);
        let fb = fallback_label(env, mk, tpl_idx);
        return apply_accessibility(el, &a11y, fb.as_deref());
    }

    let env_l = env.clone();
    let mk_l = mk.clone();
    let fb_l = fallback_label.clone();

    let env_d = env.clone();
    let mk_d = mk.clone();

    let env_live = env.clone();
    let mk_live = mk.clone();

    let env_h = env.clone();
    let mk_h = mk.clone();

    el.optional_label(move || {
        let a11y = read_a11y(&env_l, &mk_l, tpl_idx, true);
        a11y.label
            .filter(|s| !s.is_empty())
            .or_else(|| fb_l(&env_l, &mk_l, tpl_idx).filter(|s| !s.is_empty()).map(SharedString::from))
    })
    .optional_accessibility_description(move || {
        read_a11y(&env_d, &mk_d, tpl_idx, true)
            .description
            .filter(|s| !s.is_empty())
    })
    .accessibility_live_region(move || {
        match read_a11y(&env_live, &mk_live, tpl_idx, true)
            .live_region
            .as_deref()
        {
            Some("polite") => LiveRegion::Polite,
            Some("assertive") => LiveRegion::Assertive,
            _ => LiveRegion::None,
        }
    })
    .accessibility_elements_hidden(move || read_a11y(&env_h, &mk_h, tpl_idx, true).hidden)
}

fn value_contains_dynamic(v: &Value) -> bool {
    if gen_ui_core::binding::is_data_binding(v) || gen_ui_core::expressions::is_function_call(v) {
        return true;
    }
    match v {
        Value::Array(arr) => arr.iter().any(value_contains_dynamic),
        Value::Object(map) => map.values().any(value_contains_dynamic),
        _ => false,
    }
}

fn no_fallback(_: &RenderEnv, _: &MountKey, _: Option<ReadSignal<usize>>) -> Option<String> {
    None
}

fn render_container(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
    ancestors: Rc<BTreeSet<String>>,
    horizontal: bool,
    is_list: bool,
) -> AnyElement {
    let mut el = view().test_id(&test_id).w_full().gap(px(8.0));
    el = if horizontal {
        el.flex_row().flex_wrap()
    } else {
        el.flex_col()
    };
    if is_list {
        el = el.role(AccessibilityRole::List);
    }
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, no_fallback);

    let children = render_child_slot(
        env,
        mk.surface_id,
        mk.component_id,
        mk.data_path,
        SlotKind::ChildList,
        ancestors,
    );
    el.child(children).into_element()
}

fn render_card(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let mut el = view()
        .test_id(&test_id)
        .flex_col()
        .w_full()
        .gap(px(8.0))
        .p(px(12.0))
        .rounded(move || theme().radius)
        .border_1()
        .border_color(move || theme().border)
        .bg(move || theme().background);
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, no_fallback);

    let child = render_child_slot(
        env,
        mk.surface_id,
        mk.component_id,
        mk.data_path,
        SlotKind::SingleChild,
        ancestors,
    );
    el.child(child).into_element()
}

fn render_tabs(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let entries: Vec<String> = read_props(&env, &mk, tpl_idx, false)
        .get("tabs")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|t| {
                    t.get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned()
                })
                .collect()
        })
        .unwrap_or_default();

    let count = entries.len();
    let env_active = env.clone();
    let comp_id_active = mk.component_id.clone();
    let active_idx = move || -> usize {
        let _ = env_active.reader_tick.get();
        if count == 0 {
            return 0;
        }
        let stored = env_active.session.lock().ok().and_then(|g| {
            g.reader_state
                .get(CONFORMANCE_BOT_ID, CONFORMANCE_ITEM_KEY, &comp_id_active)
                .and_then(Value::as_u64)
                .map(|n| n as usize)
        });
        match stored {
            Some(i) if i < count => i,
            _ => 0,
        }
    };

    let mut bar = tabs()
        .orientation(Some(Axis::Horizontal))
        .flex_row()
        .gap(px(8.0));

    for (idx, title) in entries.into_iter().enumerate() {
        let active_sel = active_idx.clone();
        let env_press = env.clone();
        let comp_press = mk.component_id.clone();
        let tab_tid = format!("tab-{CONFORMANCE_ITEM_KEY}-{}-{idx}", mk.component_id);
        bar = bar.child(
            tab()
                .test_id(&tab_tid)
                .selected(move || active_sel() == idx)
                .on_press(move || {
                    if let Ok(mut g) = env_press.session.lock() {
                        g.reader_state.set(
                            CONFORMANCE_BOT_ID,
                            CONFORMANCE_ITEM_KEY,
                            &comp_press,
                            Value::from(idx as u64),
                        );
                    }
                    notify_session(&env_press.session_id, NotifyKind::Reader);
                })
                .px(px(8.0))
                .py(px(4.0))
                .child(text(SharedString::from(title)).text_xs()),
        );
    }

    let panel = render_child_slot(
        env.clone(),
        mk.surface_id.clone(),
        mk.component_id.clone(),
        mk.data_path.clone(),
        SlotKind::TabsActive,
        ancestors,
    );

    let mut el = view().test_id(&test_id).flex_col().w_full().gap(px(8.0));
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, no_fallback);
    el.child(bar).child(panel).into_element()
}

fn render_modal(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let mut el = view().test_id(&test_id).flex_col().w_full().gap(px(8.0));
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, no_fallback);
    let children = render_child_slot(
        env,
        mk.surface_id,
        mk.component_id,
        mk.data_path,
        SlotKind::ModalChildren,
        ancestors,
    );
    el.child(children).into_element()
}

fn render_button(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
    ancestors: Rc<BTreeSet<String>>,
) -> AnyElement {
    let env_press = env.clone();
    let mk_press = mk.clone();

    let mut el = view()
        .test_id(&test_id)
        .role(AccessibilityRole::Button)
        .focusable(true)
        .px(px(8.0))
        .py(px(4.0))
        .rounded(move || theme().radius)
        .bg(move || theme().muted)
        .on_press(move |_: &()| {
            let idx = tpl_idx.map(|s| s.get_untracked());
            let (notify, effect) = match env_press.session.lock() {
                Ok(mut guard) => guard.invoke_action(
                    &mk_press.surface_id,
                    &mk_press.component_id,
                    &mk_press.data_path,
                    idx,
                    true,
                ),
                Err(_) => (NotifyKind::None, ActionSideEffect::None),
            };
            if let ActionSideEffect::OpenUrl(url) = effect {
                drop(open_url(url));
            }
            notify_session(&env_press.session_id, notify);
        });

    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, |e, m, idx_sig| {
        let idx = idx_sig.map(|s| s.get_untracked());
        let guard = e.session.lock().ok()?;
        let surface = guard.surfaces.get(&m.surface_id)?;
        infer_implicit_label(surface, &m.component_id, &m.data_path, idx)
    });

    let child = render_child_slot(
        env,
        mk.surface_id,
        mk.component_id,
        mk.data_path,
        SlotKind::SingleChild,
        ancestors,
    );
    el.child(child).into_element()
}

fn render_text(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
) -> AnyElement {
    let env_t = env.clone();
    let mk_t = mk.clone();
    let content = move || -> SharedString {
        let props = read_props(&env_t, &mk_t, tpl_idx, true);
        let raw_text = props
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        // Run through `gen_ui_nsh::parse_model_text` (single-authority Rust text parser).
        let rendered = parse_model_text(&raw_text, TextFormat::Plain)
            .map(|p| p.plain_text)
            .unwrap_or(raw_text);
        SharedString::from(rendered)
    };

    let mut el = text(content)
        .test_id(&test_id)
        .text_sm()
        .text_color(move || theme().foreground);
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, no_fallback);
    el.into_element()
}

fn render_text_field(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
    with_checks: bool,
) -> AnyElement {
    let env_lbl = env.clone();
    let mk_lbl = mk.clone();
    let label_str = move || -> String {
        read_props(&env_lbl, &mk_lbl, tpl_idx, true)
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned()
    };

    let env_val = env.clone();
    let mk_val = mk.clone();
    let env_chg = env.clone();
    let mk_chg = mk.clone();

    let mut field = input()
        .test_id(&test_id)
        .role(AccessibilityRole::Textbox)
        .value(move || {
            read_props(&env_val, &mk_val, tpl_idx, true)
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned()
        })
        .on_change(move |txt: &str| {
            let notify = match env_chg.session.lock() {
                Ok(mut guard) => guard.write_component_binding(
                    &mk_chg.surface_id,
                    &mk_chg.component_id,
                    "value",
                    &mk_chg.data_path,
                    Value::String(txt.to_owned()),
                ),
                Err(_) => NotifyKind::None,
            };
            notify_session(&env_chg.session_id, notify);
        })
        .w_full()
        .min_h(px(28.0))
        .px(px(8.0))
        .py(px(4.0))
        .rounded(move || theme().radius)
        .border_1()
        .border_color(move || theme().border)
        .text_sm()
        .text_color(move || theme().foreground);

    field = apply_reactive_a11y(field, &env, &mk, tpl_idx, |e, m, idx| {
        read_props(e, m, idx, false)
            .get("label")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });

    let mut wrapper = view()
        .test_id(&format!("{test_id}-box"))
        .flex_col()
        .w_full()
        .gap(px(4.0))
        .child(text(move || SharedString::from(label_str())).text_xs())
        .child(field);

    if with_checks {
        let env_chk = env.clone();
        let mk_chk = mk.clone();
        let feedback = dynamic(move || {
            let _ = env_chk.structure_tick.get();
            let _ = env_chk.data_tick.get();
            let idx = tpl_idx.map(|s| s.get());
            let checks = env_chk
                .session
                .lock()
                .ok()
                .and_then(|g| {
                    let s = g.surfaces.get(&mk_chk.surface_id)?;
                    let raw = s.components.get(&mk_chk.component_id)?;
                    Some(evaluate_checks(raw, &s.data_model, &mk_chk.data_path, idx))
                })
                .unwrap_or_default();

            let mut lines: Vec<AnyElement> = Vec::new();
            for err in checks.validation_errors {
                lines.push(
                    text(SharedString::from(err))
                        .text_xs()
                        .text_color(move || theme().foreground)
                        .into_element(),
                );
            }
            for hint in checks.hints {
                lines.push(
                    text(SharedString::from(hint))
                        .text_xs()
                        .text_color(move || theme().muted_foreground)
                        .into_element(),
                );
            }
            lines
        });
        wrapper = wrapper.child(feedback);
    }

    wrapper.into_element()
}

fn render_checkbox(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
) -> AnyElement {
    let env_chk = env.clone();
    let mk_chk = mk.clone();
    let env_press = env.clone();
    let mk_press = mk.clone();
    let env_lbl = env.clone();
    let mk_lbl = mk.clone();

    let mut el = view()
        .test_id(&test_id)
        .role(AccessibilityRole::Checkbox)
        .focusable(true)
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .min_h(px(24.0))
        .accessibility_state(move || {
            let checked = read_props(&env_chk, &mk_chk, tpl_idx, true)
                .get("value")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            AccessibilityState {
                checked: Some(if checked { Checked::True } else { Checked::False }),
                ..AccessibilityState::default()
            }
        })
        .on_press(move |_: &()| {
            let current = read_props(&env_press, &mk_press, tpl_idx, false)
                .get("value")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let notify = match env_press.session.lock() {
                Ok(mut guard) => guard.write_component_binding(
                    &mk_press.surface_id,
                    &mk_press.component_id,
                    "value",
                    &mk_press.data_path,
                    Value::Bool(!current),
                ),
                Err(_) => NotifyKind::None,
            };
            notify_session(&env_press.session_id, notify);
        });

    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, |e, m, idx| {
        read_props(e, m, idx, false)
            .get("label")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });

    el.child(
        text(move || {
            SharedString::from(
                read_props(&env_lbl, &mk_lbl, tpl_idx, true)
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
            )
        })
        .text_xs(),
    )
    .into_element()
}

fn render_choice_picker(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
) -> AnyElement {
    let initial = read_props(&env, &mk, tpl_idx, false);
    let multiple = initial.get("variant").and_then(Value::as_str) == Some("multipleSelection");
    let role = if multiple {
        AccessibilityRole::Listbox
    } else {
        AccessibilityRole::Radiogroup
    };
    let label = initial
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let options: Vec<(String, String)> = initial
        .get("options")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|o| {
                    let lbl = o.get("label").and_then(Value::as_str)?.to_owned();
                    let val = o.get("value").and_then(Value::as_str)?.to_owned();
                    Some((lbl, val))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut el = view()
        .test_id(&test_id)
        .role(role)
        .flex_row()
        .items_center()
        .gap(px(8.0));

    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, |e, m, idx| {
        read_props(e, m, idx, false)
            .get("label")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });

    if !label.is_empty() {
        el = el.child(text(SharedString::from(label)).text_xs());
    }

    for (opt_label, opt_value) in options {
        let env_p = env.clone();
        let mk_p = mk.clone();
        let val_p = opt_value.clone();
        let btn_tid = format!(
            "choice-{CONFORMANCE_ITEM_KEY}-{}-{opt_value}",
            mk.component_id
        );
        el = el.child(
            button()
                .test_id(&btn_tid)
                .on_press(move || {
                    let cur = read_props(&env_p, &mk_p, tpl_idx, false)
                        .get("value")
                        .cloned();
                    let next_val = match cur {
                        Some(Value::Array(mut arr)) if multiple => {
                            if let Some(pos) =
                                arr.iter().position(|v| v.as_str() == Some(val_p.as_str()))
                            {
                                arr.remove(pos);
                            } else {
                                arr.push(Value::String(val_p.clone()));
                            }
                            Value::Array(arr)
                        }
                        Some(Value::Array(_)) => Value::Array(vec![Value::String(val_p.clone())]),
                        _ => Value::String(val_p.clone()),
                    };
                    let notify = match env_p.session.lock() {
                        Ok(mut guard) => guard.write_component_binding(
                            &mk_p.surface_id,
                            &mk_p.component_id,
                            "value",
                            &mk_p.data_path,
                            next_val,
                        ),
                        Err(_) => NotifyKind::None,
                    };
                    notify_session(&env_p.session_id, notify);
                })
                .px(px(8.0))
                .py(px(4.0))
                .child(text(SharedString::from(opt_label)).text_xs()),
        );
    }

    el.into_element()
}

fn render_slider(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
) -> AnyElement {
    let initial = read_props(&env, &mk, tpl_idx, false);
    let min = initial.get("min").and_then(Value::as_f64).unwrap_or(0.0);
    let max = initial.get("max").and_then(Value::as_f64).unwrap_or(100.0);
    let label = initial
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let effective_label = read_a11y(&env, &mk, tpl_idx, false)
        .label
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| (!label.is_empty()).then_some(label.clone()))
        .unwrap_or_else(|| mk.component_id.clone());

    let env_val = env.clone();
    let mk_val = mk.clone();
    let env_chg = env.clone();
    let mk_chg = mk.clone();

    let s = slider()
        .test_id(&test_id)
        .min(min)
        .max(max)
        .step(1.0)
        .value(move || {
            let v = read_props(&env_val, &mk_val, tpl_idx, true)
                .get("value")
                .and_then(Value::as_f64)
                .unwrap_or(min);
            Some(SliderValue::Single(v))
        })
        .accessibility_label(Some(SharedString::from(effective_label)))
        .track_class(Some(SharedString::new_static("w-[200px] h-[24px] justify-center")))
        .indicator_class(Some(SharedString::new_static("h-[6px] bg-muted")))
        .thumb_class(Some(SharedString::new_static("w-[12px] h-[12px] bg-primary")))
        .on_change(move |val: &SliderValue| {
            let notify = match env_chg.session.lock() {
                Ok(mut guard) => guard.write_component_binding(
                    &mk_chg.surface_id,
                    &mk_chg.component_id,
                    "value",
                    &mk_chg.data_path,
                    json_number(val.start()),
                ),
                Err(_) => NotifyKind::None,
            };
            notify_session(&env_chg.session_id, notify);
        });

    let mut wrapper = view()
        .test_id(&format!("{test_id}-box"))
        .flex_col()
        .items_start()
        .gap(px(4.0));
    if !label.is_empty() {
        wrapper = wrapper.child(text(SharedString::from(label)).text_xs());
    }
    wrapper.child(s).into_element()
}

fn render_media(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
    prop_key: &'static str,
    role: Option<AccessibilityRole>,
) -> AnyElement {
    let mut el = view().test_id(&test_id);
    if let Some(r) = role {
        el = el.role(r);
    }
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, move |e, m, idx| {
        if role == Some(AccessibilityRole::Image) {
            read_props(e, m, idx, false)
                .get("description")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        } else {
            None
        }
    });

    let env_v = env.clone();
    let mk_v = mk.clone();
    el.child(
        text(move || {
            SharedString::from(
                read_props(&env_v, &mk_v, tpl_idx, true)
                    .get(prop_key)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
            )
        })
        .text_xs(),
    )
    .into_element()
}

fn render_divider(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
) -> AnyElement {
    let vertical =
        read_props(&env, &mk, tpl_idx, false).get("axis").and_then(Value::as_str) == Some("vertical");
    let mut el = view().test_id(&test_id).bg(move || theme().border);
    el = if vertical {
        el.w(px(1.0)).h(px(24.0))
    } else {
        el.h(px(1.0)).w_full()
    };
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, no_fallback);
    el.into_element()
}

fn render_custom_leaf(
    env: RenderEnv,
    mk: MountKey,
    test_id: String,
    tpl_idx: Option<ReadSignal<usize>>,
) -> AnyElement {
    let mut el = view().test_id(&test_id);
    el = apply_reactive_a11y(el, &env, &mk, tpl_idx, no_fallback);

    let env_p = env.clone();
    let mk_p = mk.clone();
    el.child(
        text(move || {
            let props = read_props(&env_p, &mk_p, tpl_idx, true);
            let summary = props
                .as_object()
                .map(|map| {
                    map.iter()
                        .filter(|(k, _)| *k != "component" && !k.starts_with('@'))
                        .filter_map(|(_, v)| match v {
                            Value::String(s) => Some(s.clone()),
                            Value::Number(n) => Some(n.to_string()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            SharedString::from(summary)
        })
        .text_sm(),
    )
    .into_element()
}
