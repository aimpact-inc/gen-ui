//! Native Rust implementation of the `aimpact-inc/gen-ui/standard/v1` catalog (all 24 components)
//! plus `DataAsOf`, `UpgradeNotice`, and Host-bound block chrome (`failed` / `degraded`).
//!
//! Uses only `nsh-core` and `nsh-base` (`default-features = false`). Optional visual overrides flow
//! through `DesignRecipe`, `card_class`, and `card_style` so `gen-ui-nsh` stays standalone-installable
//! with zero mandatory `nsh-design` dependency while converging cleanly with `nsh-design#11` D0–D2.

use std::cell::RefCell;
use std::rc::Rc;

use gen_ui_core::binding::parse_data_binding;
use gen_ui_core::pointer::parse_pointer;
use gen_ui_core::text::parse_model_text_preview;
use gen_ui_core::visibility::filter_value_of;
use nsh_base::text_view::Document;
use nsh_base::{
    LinkOpenWith, MarkdownOptions, TextViewLinks, button, link, progress, tab, tabs, text_view,
    theme,
};
use nsh_core::audio::PlayerSettings;
use nsh_core::element::{AudioPlayer, ImageSrc, audio_player, image, input, video};
use nsh_core::geometry::Axis;
use nsh_core::{AccessibilityValue, JsonValue, LiveRegion, ResizeMode, prelude::*};
use serde_json::Value;

use crate::model_text::{
    CITATION_NODE_NAME, parse_model_text_with_citations, text_format_of, to_nsh_document,
};
use crate::surface::NodeRenderCtx;
use crate::types::{DiagnosticKind, LeafAccessibility, StandardStrings, SurfaceDiagnosticEvent};

/// Tone symbols placed beside text so color is never the sole semantic signal.
fn tone_symbol(tone: Option<&str>) -> &'static str {
    match tone {
        Some("positive") => "✓",
        Some("warning") => "!",
        Some("negative") => "✕",
        _ => "•",
    }
}

/// Status symbols placed beside status labels.
fn status_symbol(state: &str) -> &'static str {
    match state {
        "ready" => "●",
        "partial" => "◔",
        "degraded" => "◑",
        "failed" => "⚠",
        _ => "○",
    }
}

/// Model-written text foreground: uses `ai-narrative-foreground` when configured by the host theme,
/// falling back to `foreground` in standalone apps without narrative theme tokens.
pub(crate) fn model_text_color() -> AdaptiveColor {
    let t = theme();
    t.color("ai-narrative-foreground").unwrap_or(t.foreground)
}

pub(crate) fn narrative_bg_color() -> AdaptiveColor {
    let t = theme();
    t.color("ai-narrative").unwrap_or(t.muted)
}

pub(crate) fn narrative_rule_color() -> AdaptiveColor {
    let t = theme();
    t.color("ai-narrative-rule").unwrap_or(t.border)
}

fn tone_accent_color(tone: Option<&str>) -> AdaptiveColor {
    let t = theme();
    match tone {
        Some("positive") => t.primary,
        Some("warning") => t.color("chart-3").unwrap_or(narrative_rule_color()),
        Some("negative") => t.destructive,
        _ => narrative_rule_color(),
    }
}

fn control_radius(cx: &NodeRenderCtx) -> impl Fn() -> Points + Clone + 'static {
    let design = cx.design_recipe_prop();
    move || {
        design
            .with(|d| d.as_ref().and_then(|r| r.radius))
            .map(px)
            .unwrap_or_else(|| theme().radius)
    }
}

/// Applies resolved A2UI v1.0 `@accessibility` attributes (`label`, `description`, `live`, `hidden`)
/// onto any NSH element implementing [`Accessible`].
pub fn apply_accessibility<E: Accessible>(
    mut el: E,
    a11y: &LeafAccessibility,
    fallback_label: Option<&str>,
) -> E {
    if let Some(label) = a11y
        .label
        .as_deref()
        .or(fallback_label)
        .filter(|s| !s.is_empty())
    {
        el = el.label(SharedString::from(label.to_owned()));
    }
    if let Some(desc) = a11y.description.as_deref().filter(|s| !s.is_empty()) {
        el = el.accessibility_description(SharedString::from(desc.to_owned()));
    }
    if let Some(live) = a11y.live_region.as_deref() {
        let region = match live {
            "polite" => LiveRegion::Polite,
            "assertive" => LiveRegion::Assertive,
            _ => LiveRegion::None,
        };
        el = el.accessibility_live_region(move || region);
    }
    if a11y.hidden {
        el = el.accessibility_elements_hidden(true);
    }
    el
}

fn outer_box(
    cx: &NodeRenderCtx,
    role: Option<AccessibilityRole>,
    fallback_label: Option<&str>,
) -> View {
    let mut el = view().test_id(&cx.test_id);
    if let Some(r) = role {
        el = el.role(r);
    }
    apply_accessibility(el, &cx.accessibility, fallback_label)
}

fn str_prop<'a>(props: &'a Value, key: &str) -> Option<&'a str> {
    props.get(key).and_then(Value::as_str)
}

fn apply_justify(el: View, justify: Option<&str>) -> View {
    match justify {
        Some("center") => el.justify_center(),
        Some("end") => el.justify_end(),
        Some("spaceBetween") => el.justify_between(),
        Some("spaceAround") => el.justify_around(),
        Some("spaceEvenly") => el.justify_evenly(),
        _ => el.justify_start(),
    }
}

fn apply_align(el: View, align: Option<&str>) -> View {
    match align {
        Some("start") => el.items_start(),
        Some("center") => el.items_center(),
        Some("end") => el.items_end(),
        _ => el.items_stretch(),
    }
}

fn model_line(value: &str, semibold: bool, small: bool) -> nsh_core::element::Text {
    let mut t = text(SharedString::from(value.to_owned())).text_color(model_text_color);
    t = if small { t.text_xs() } else { t.text_sm() };
    if semibold {
        t = t.font_weight(FontWeight::SEMIBOLD);
    }
    t
}

fn muted_line(value: &str) -> nsh_core::element::Text {
    text(SharedString::from(value.to_owned()))
        .text_xs()
        .text_color(move || theme().muted_foreground)
}

/// Pure-Rust helper rendering a value that may be missing: draws blank (zero text child) when
/// `value` is `None`, with `accessibilityValue.text` reading `no_value` (or the value when present).
#[must_use]
pub fn value_text_view(
    test_id: Option<&str>,
    value: Option<&str>,
    label: &str,
    no_value: &str,
    headline: bool,
) -> View {
    let a11y_text: std::sync::Arc<str> = std::sync::Arc::from(value.unwrap_or(no_value));
    let mut slot = view()
        .min_h(px(16.0))
        .min_w(px(16.0))
        .label(SharedString::from(label.to_owned()))
        .accessibility_value(Some(AccessibilityValue {
            text: Some(a11y_text),
            ..Default::default()
        }));
    if let Some(tid) = test_id.filter(|s| !s.is_empty()) {
        slot = slot.test_id(tid);
    }
    if let Some(v) = value {
        let txt = text(SharedString::from(v.to_owned())).text_color(model_text_color);
        let txt = if headline {
            txt.text_lg().font_weight(FontWeight::SEMIBOLD)
        } else {
            txt.text_sm()
        };
        slot = slot.child(txt);
    }
    slot
}

/// Renders model-written text through single-authority `gen_ui_core::text` -> `nsh_base::text_view` `Document`.
fn render_model_text(
    cx: &NodeRenderCtx,
    prop_name: &str,
    raw_text: &str,
    citations: &[String],
    caption: bool,
) -> AnyElement {
    let format = match text_format_of(cx.schema.as_ref(), prop_name) {
        Ok(fmt) => fmt,
        Err(msg) => {
            cx.emit_diagnostic(SurfaceDiagnosticEvent {
                kind: DiagnosticKind::TextMarkup,
                surface_id: Some(SharedString::from(cx.surface_id.clone())),
                component_id: Some(SharedString::from(cx.component_id.clone())),
                code: Some(SharedString::new_static("TEXT_MARKUP")),
                message: Some(SharedString::from(msg)),
                path: None,
                prop: Some(SharedString::from(prop_name.to_owned())),
                offset: None,
                component_type: Some(SharedString::from(cx.component_type.clone())),
            });
            return view().into_element();
        }
    };
    let parsed = match parse_model_text_with_citations(raw_text, format, citations) {
        Ok(parsed) => parsed,
        Err(err) => {
            cx.emit_diagnostic(SurfaceDiagnosticEvent {
                kind: DiagnosticKind::TextMarkup,
                surface_id: Some(SharedString::from(cx.surface_id.clone())),
                component_id: Some(SharedString::from(cx.component_id.clone())),
                code: Some(SharedString::new_static("TEXT_MARKUP")),
                message: Some(SharedString::from(err.message)),
                path: None,
                prop: Some(SharedString::from(prop_name.to_owned())),
                offset: Some(err.offset),
                component_type: Some(SharedString::from(cx.component_type.clone())),
            });
            return view().into_element();
        }
    };
    model_text_view(Some(parsed.document), caption)
}

fn model_text_view(document: impl IntoReactive<Option<Document>>, caption: bool) -> AnyElement {
    let mut tv = text_view()
        .document(document.into_reactive())
        .options(MarkdownOptions {
            html: false,
            links: false,
            images: false,
            math: false,
            streaming: false,
            ..MarkdownOptions::default()
        })
        .links(TextViewLinks::Report)
        .selectable(true)
        .render_custom(|node: &nsh_base::text_view::CustomNode| {
            if node.name == CITATION_NODE_NAME {
                let idx = node
                    .attributes
                    .get("index")
                    .map(String::as_str)
                    .unwrap_or("?");
                return text(SharedString::from(format!("[{idx}]")))
                    .text_xs()
                    .text_color(move || theme().muted_foreground)
                    .into_element();
            }
            view().into_element()
        })
        .w_full()
        .text_color(model_text_color);
    tv = if caption { tv.text_xs() } else { tv.text_sm() };
    tv.into_element()
}

/// Renders one standard catalog component (`aimpact-inc/gen-ui/standard/v1`).
pub(crate) fn render_standard_component(cx: &NodeRenderCtx) -> AnyElement {
    match cx.component_type.as_str() {
        "Column" => render_stack(cx, false),
        "Row" => render_stack(cx, true),
        "List" => render_list(cx),
        "Card" => render_card(cx),
        "Tabs" => render_tabs(cx),
        "Text" => render_text(cx),
        "Narrative" => render_narrative(cx, false),
        "Callout" => render_narrative(cx, true),
        "Table" => render_table(cx),
        "KeyValue" => render_key_value(cx),
        "MetricTile" => render_metric_tile(cx),
        "Badge" => render_badge(cx),
        "Status" => render_status(cx),
        "Progress" => render_progress(cx),
        "Link" => render_link(cx),
        "ChoicePicker" => render_choice_picker(cx),
        "TextField" => render_text_field(cx),
        "Form" => render_form(cx),
        "Confirm" => render_confirm(cx),
        "FilterBar" => render_filter_bar(cx),
        "UpgradeRequired" => render_upgrade_required(cx),
        "Image" => render_image(cx),
        "Video" => render_video(cx),
        "AudioPlayer" => render_audio_player(cx),
        _ => view().into_element(),
    }
}

fn render_stack(cx: &NodeRenderCtx, horizontal: bool) -> AnyElement {
    let mut el = outer_box(cx, None, None).w_full().gap(px(8.0));
    el = if horizontal {
        el.flex_row().flex_wrap()
    } else {
        el.flex_col()
    };
    el = apply_justify(el, str_prop(&cx.props, "justify"));
    el = apply_align(el, str_prop(&cx.props, "align"));
    if let Some(children_val) = cx.raw.get("children") {
        for child in cx.render_child_list(children_val) {
            el = el.child(child);
        }
    }
    el.into_element()
}

fn render_list(cx: &NodeRenderCtx) -> AnyElement {
    let horizontal = str_prop(&cx.props, "direction") == Some("horizontal");
    let mut el = outer_box(cx, Some(AccessibilityRole::List), None)
        .w_full()
        .gap(px(4.0));
    el = if horizontal {
        el.flex_row().flex_wrap()
    } else {
        el.flex_col()
    };
    el = apply_align(el, str_prop(&cx.props, "align"));
    if let Some(children_val) = cx.raw.get("children") {
        for child in cx.render_child_list(children_val) {
            el = el.child(child);
        }
    }
    el.into_element()
}

fn render_card(cx: &NodeRenderCtx) -> AnyElement {
    let card_class_prop = cx.card_class_prop();
    let card_style_prop = cx.card_style_prop();
    let design_prop = cx.design_recipe_prop();
    let effective_card_class = move || -> Option<SharedString> {
        card_class_prop.get().filter(|s| !s.is_empty()).or_else(|| {
            design_prop.with(|d| {
                d.as_ref()
                    .and_then(|r| r.card_class.clone())
                    .filter(|s| !s.is_empty())
            })
        })
    };
    let has_card_class = effective_card_class;
    let radius = control_radius(cx);

    // Host-supplied class recipe (for example nsh-design `cardVariants(...)`) owns the card frame
    // when present; switching reactively between default frame and class recipe never remounts `<Card>`.
    let mut el = outer_box(cx, None, None)
        .flex_col()
        .w_full()
        .gap(px(8.0))
        .style_with(move |s| {
            if has_card_class().is_some() {
                s
            } else {
                let t = theme();
                s.p(px(12.0))
                    .rounded(radius())
                    .border_1()
                    .border_color(t.border)
                    .bg(t.background)
            }
        })
        .app_class(effective_card_class)
        .state_inline_style(move || {
            let recipe_style = design_prop
                .with(|d| d.as_ref().and_then(|r| r.card_style.clone()))
                .unwrap_or_default();
            let override_style = card_style_prop.get();
            recipe_style.then(&override_style)
        });
    if let Some(title) = str_prop(&cx.props, "title") {
        el = el.child(model_line(title, true, false));
    }
    if let Some(child_id) = cx.raw.get("child").and_then(Value::as_str) {
        el = el.child(cx.render_child(child_id, &cx.data_path, cx.template_index));
    }
    el.into_element()
}

fn render_tabs(cx: &NodeRenderCtx) -> AnyElement {
    let entries: Vec<(String, String)> = cx
        .props
        .get("tabs")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let title = item.get("title").and_then(Value::as_str)?.to_owned();
                    let child = item.get("child").and_then(Value::as_str)?.to_owned();
                    Some((title, child))
                })
                .collect()
        })
        .unwrap_or_default();

    let count = entries.len();
    let cx_for_active = cx.clone();
    let active_index = move || -> usize {
        cx_for_active.track_reader_state();
        if count == 0 {
            return 0;
        }
        match cx_for_active.read_reader_value().and_then(|v| v.as_u64()) {
            Some(idx) if (idx as usize) < count => idx as usize,
            _ => 0,
        }
    };

    let mut bar = tabs()
        .orientation(Some(Axis::Horizontal))
        .flex_row()
        .gap(px(8.0));
    let radius = control_radius(cx);
    for (idx, (title, _)) in entries.iter().enumerate() {
        let is_active = active_index.clone();
        let is_active_bg = active_index.clone();
        let cx_press = cx.clone();
        let tab_test_id = format!("{}-tab-{idx}", cx.test_id);
        bar = bar.child(
            tab()
                .test_id(&tab_test_id)
                .selected(move || is_active() == idx)
                .on_press(move || {
                    cx_press.write_reader_value(Value::from(idx as u64));
                })
                .rounded(radius.clone())
                .px(px(8.0))
                .py(px(4.0))
                .bg(move || {
                    if is_active_bg() == idx {
                        theme().muted
                    } else {
                        AdaptiveColor::TRANSPARENT
                    }
                })
                .child(model_line(title, false, true)),
        );
    }

    let entries_panel = Rc::new(entries);
    let cx_panel = cx.clone();
    let active_panel = active_index.clone();
    let panel = dynamic(move || {
        let idx = active_panel();
        match entries_panel.get(idx) {
            Some((_, child_id)) => {
                cx_panel.render_child(child_id, &cx_panel.data_path, cx_panel.template_index)
            }
            None => view().into_element(),
        }
    });

    outer_box(cx, None, None)
        .flex_col()
        .w_full()
        .gap(px(8.0))
        .child(bar)
        .child(panel)
        .into_element()
}

fn render_text(cx: &NodeRenderCtx) -> AnyElement {
    let caption = str_prop(&cx.props, "variant") == Some("caption");
    let body = str_prop(&cx.props, "text").unwrap_or("");
    outer_box(cx, None, None)
        .w_full()
        .child(render_model_text(cx, "text", body, &[], caption))
        .into_element()
}

fn admitted_narrative_body(cx: &NodeRenderCtx) -> AnyElement {
    let citations: Vec<String> = cx
        .props
        .get("citations")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let body = str_prop(&cx.props, "text").unwrap_or("");
    render_model_text(cx, "text", body, &citations, false)
}

fn render_narrative(cx: &NodeRenderCtx, with_tone: bool) -> AnyElement {
    let tone = str_prop(&cx.props, "tone");
    let label = cx.narrative_label();
    let symbol = with_tone.then(|| tone_symbol(tone));
    let header = move || match symbol {
        Some(symbol) => muted_line(&format!("{symbol} {}", label.get())),
        None => muted_line(&label.get()),
    };

    let tone_owned = tone.map(str::to_owned);
    let mut inner = view()
        .flex_col()
        .flex_1()
        .min_w(px(0.0))
        .gap(px(4.0))
        .child(dynamic(header));
    if let Some(title) = str_prop(&cx.props, "title") {
        inner = inner.child(model_line(title, true, false));
    }
    if with_tone {
        inner = inner.child(admitted_narrative_body(cx));
    } else {
        let prefix = cx.narrative_prefix();
        let admitted = cx.clone();
        let format = text_format_of(cx.schema.as_ref(), "text").ok();
        // Keep the TextView mounted while its document changes. A rejected
        // prefix displays nothing; only the admitted body owns citations and diagnostics.
        inner = inner.child(
            when(
                move || prefix.with(Option::is_some),
                move || {
                    model_text_view(
                        move || {
                            prefix.with(|p| {
                                let parsed =
                                    parse_model_text_preview(p.as_deref()?, format?).ok()?;
                                Some(to_nsh_document(&parsed.document))
                            })
                        },
                        false,
                    )
                },
            )
            .otherwise(move || admitted_narrative_body(&admitted)),
        );
    }

    let radius = control_radius(cx);
    let design_cls = cx.design_recipe_prop();
    let design_st = cx.design_recipe_prop();
    let el = outer_box(cx, None, None)
        .flex_row()
        .w_full()
        .gap(px(8.0))
        .p(px(12.0))
        .rounded(radius)
        .bg(narrative_bg_color)
        .app_class(move || {
            design_cls.with(|d| {
                d.as_ref()
                    .and_then(|r| r.callout_class.clone())
                    .filter(|s| !s.is_empty())
            })
        })
        .state_inline_style(move || {
            design_st
                .with(|d| d.as_ref().and_then(|r| r.callout_style.clone()))
                .unwrap_or_default()
        });
    el.child(
        view()
            .w(px(2.0))
            .self_stretch()
            .rounded(px(2.0))
            .bg(move || {
                if with_tone {
                    tone_accent_color(tone_owned.as_deref())
                } else {
                    narrative_rule_color()
                }
            }),
    )
    .child(inner)
    .into_element()
}

fn render_table(cx: &NodeRenderCtx) -> AnyElement {
    let columns: Vec<(String, bool)> = cx
        .props
        .get("columns")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let label = c
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let align_end = c.get("align").and_then(Value::as_str) == Some("end");
                    (label, align_end)
                })
                .collect()
        })
        .unwrap_or_default();

    let rows: Vec<&Vec<Value>> = cx
        .props
        .get("rows")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_array).collect())
        .unwrap_or_default();

    let mut el = outer_box(cx, Some(AccessibilityRole::Table), None)
        .flex_col()
        .w_full()
        .gap(px(4.0));
    if let Some(title) = str_prop(&cx.props, "title") {
        el = el.child(model_line(title, true, false));
    }

    let mut header = view()
        .flex_row()
        .w_full()
        .gap(px(8.0))
        .pb(px(4.0))
        .border_b_1()
        .border_color(move || theme().border);
    for (label, align_end) in &columns {
        let mut cell = view().flex_1().min_w(px(0.0));
        cell = if *align_end {
            cell.items_end()
        } else {
            cell.items_start()
        };
        header = header.child(cell.child(model_line(label, true, true)));
    }
    el = el.child(header);

    for (row_idx, row) in rows.iter().enumerate() {
        let mut line = view().flex_row().w_full().gap(px(8.0));
        for (col_idx, (col_label, align_end)) in columns.iter().enumerate() {
            let val = row
                .get(col_idx)
                .and_then(|c| c.get("valueText"))
                .and_then(Value::as_str);
            let mut cell = view().flex_1().min_w(px(0.0));
            cell = if *align_end {
                cell.items_end()
            } else {
                cell.items_start()
            };
            let cell_tid = format!("{}-cell-{row_idx}-{col_idx}", cx.test_id);
            line = line.child(cell.child(value_text_view(
                Some(&cell_tid),
                val,
                col_label,
                &cx.strings.no_value,
                false,
            )));
        }
        el = el.child(line);
    }

    el.into_element()
}

fn render_key_value(cx: &NodeRenderCtx) -> AnyElement {
    let entries = cx
        .props
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut el = outer_box(cx, None, None).flex_col().w_full().gap(px(4.0));
    if let Some(title) = str_prop(&cx.props, "title") {
        el = el.child(model_line(title, true, false));
    }
    for (idx, entry) in entries.iter().enumerate() {
        let label = entry.get("label").and_then(Value::as_str).unwrap_or("");
        let val = entry.get("valueText").and_then(Value::as_str);
        let value_tid = format!("{}-value-{idx}", cx.test_id);
        let row = view()
            .flex_row()
            .w_full()
            .justify_between()
            .gap(px(8.0))
            .child(model_line(label, false, true))
            .child(value_text_view(
                Some(&value_tid),
                val,
                label,
                &cx.strings.no_value,
                false,
            ));
        el = el.child(row);
    }
    el.into_element()
}

fn render_metric_tile(cx: &NodeRenderCtx) -> AnyElement {
    let label = str_prop(&cx.props, "label").unwrap_or("");
    let val = str_prop(&cx.props, "valueText");
    let caption = str_prop(&cx.props, "caption");
    let tone = str_prop(&cx.props, "tone");
    let radius = control_radius(cx);
    let value_tid = format!("{}-value", cx.test_id);

    let mut el = outer_box(cx, None, None)
        .flex_col()
        .gap(px(4.0))
        .p(px(8.0))
        .rounded(radius)
        .border_1()
        .border_color(move || theme().border)
        .child(model_line(
            &format!("{} {label}", tone_symbol(tone)),
            false,
            true,
        ))
        .child(value_text_view(
            Some(&value_tid),
            val,
            label,
            &cx.strings.no_value,
            true,
        ));
    if let Some(cap) = caption {
        el = el.child(model_line(cap, false, true));
    }
    el.into_element()
}

fn render_badge(cx: &NodeRenderCtx) -> AnyElement {
    let label = str_prop(&cx.props, "label").unwrap_or("");
    let tone = str_prop(&cx.props, "tone");
    let radius = control_radius(cx);
    let design_cls = cx.design_recipe_prop();
    let design_st = cx.design_recipe_prop();
    outer_box(cx, None, None)
        .flex_row()
        .self_start()
        .px(px(8.0))
        .py(px(2.0))
        .rounded(radius)
        .border_1()
        .border_color(move || theme().border)
        .app_class(move || {
            design_cls.with(|d| {
                d.as_ref()
                    .and_then(|r| r.badge_class.clone())
                    .filter(|s| !s.is_empty())
            })
        })
        .state_inline_style(move || {
            design_st
                .with(|d| d.as_ref().and_then(|r| r.badge_style.clone()))
                .unwrap_or_default()
        })
        .child(model_line(
            &format!("{} {label}", tone_symbol(tone)),
            false,
            true,
        ))
        .into_element()
}

fn render_status(cx: &NodeRenderCtx) -> AnyElement {
    let state = str_prop(&cx.props, "state").unwrap_or("empty");
    let label = str_prop(&cx.props, "label").unwrap_or_else(|| cx.strings.status.label_for(state));
    outer_box(cx, None, None)
        .flex_row()
        .child(
            muted_line(&format!("{} {label}", status_symbol(state)))
                .test_id(&format!("{}-text", cx.test_id)),
        )
        .into_element()
}

fn render_progress(cx: &NodeRenderCtx) -> AnyElement {
    let fraction = cx
        .props
        .get("fraction")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .clamp(0.0, 1.0) as f32;
    let label = str_prop(&cx.props, "label");
    let design_track = cx.design_recipe_prop();
    let design_ind = cx.design_recipe_prop();
    let bar = progress()
        .value(fraction * 100.0)
        .accessibility_label(label.map(|l| SharedString::from(l.to_owned())))
        .track_class(move || {
            design_track
                .with(|d| {
                    d.as_ref()
                        .and_then(|r| r.progress_track_class.clone())
                        .filter(|s| !s.is_empty())
                })
                .or_else(|| Some(SharedString::new_static("h-2 rounded bg-muted")))
        })
        .indicator_class(move || {
            design_ind
                .with(|d| {
                    d.as_ref()
                        .and_then(|r| r.progress_indicator_class.clone())
                        .filter(|s| !s.is_empty())
                })
                .or_else(|| Some(SharedString::new_static("h-2 rounded bg-primary")))
        });

    let mut el = outer_box(cx, None, None)
        .flex_col()
        .w_full()
        .gap(px(4.0))
        .child(bar);
    if let Some(l) = label {
        el = el.child(model_line(l, false, true));
    }
    el.into_element()
}

fn render_link(cx: &NodeRenderCtx) -> AnyElement {
    let url = str_prop(&cx.props, "url").unwrap_or("").to_owned();
    let label = str_prop(&cx.props, "label").unwrap_or("");
    let cx_open = cx.clone();
    outer_box(cx, None, None)
        .flex_row()
        .child(
            link()
                .test_id(&format!("{}-link", cx.test_id))
                .href(Some(SharedString::from(url)))
                .open_with(LinkOpenWith::App)
                .on_open(move |href: &SharedString| {
                    cx_open.emit_open_link(href.as_str());
                })
                .child(
                    text(SharedString::from(label.to_owned()))
                        .text_sm()
                        .underline()
                        .text_color(move || theme().primary),
                ),
        )
        .into_element()
}

fn render_choice_picker(cx: &NodeRenderCtx) -> AnyElement {
    let label = str_prop(&cx.props, "label").unwrap_or("");
    let multiple = str_prop(&cx.props, "selectionMode") == Some("multiple");
    let options: Vec<(String, String)> = cx
        .props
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

    let binding = cx
        .raw
        .get("value")
        .and_then(|v| parse_data_binding(v, "/value").ok());

    let radius = control_radius(cx);
    let mut row = view().flex_row().flex_wrap().w_full().gap(px(8.0));
    let option_order: Rc<Vec<String>> = Rc::new(options.iter().map(|(_, v)| v.clone()).collect());

    for (opt_label, opt_value) in options {
        let cx_sel = cx.clone();
        let bind_sel = binding.clone();
        let val_sel = opt_value.clone();
        let is_selected = move || -> bool {
            let Some(ref b) = bind_sel else {
                return false;
            };
            match cx_sel.read_binding_reactive(b) {
                Some(Value::String(s)) => s == val_sel,
                Some(Value::Array(arr)) => arr.iter().any(|v| v.as_str() == Some(val_sel.as_str())),
                _ => false,
            }
        };

        let is_selected_bg = is_selected.clone();
        let is_selected_fg = is_selected.clone();
        let is_selected_cls = is_selected.clone();
        let is_selected_st = is_selected.clone();
        let locked_btn = cx.form_locked.clone();
        let locked_opacity = cx.form_locked.clone();
        let design_cls = cx.design_recipe_prop();
        let design_st = cx.design_recipe_prop();

        let cx_press = cx.clone();
        let bind_press = binding.clone();
        let val_press = opt_value.clone();
        let order_press = Rc::clone(&option_order);

        let btn_tid = format!("{}-option-{opt_value}", cx.test_id);
        let btn = button()
            .test_id(&btn_tid)
            .disabled(move || locked_btn())
            .selected(is_selected)
            .on_press(move || {
                let Some(ref b) = bind_press else {
                    return;
                };
                if !multiple {
                    // A press on the picked option clears it: a choice is never final before submit.
                    let picked = cx_press
                        .read_binding_untracked(b)
                        .is_some_and(|v| v.as_str() == Some(val_press.as_str()));
                    let next = if picked {
                        Value::Null
                    } else {
                        Value::String(val_press.clone())
                    };
                    let _ = cx_press.write_binding_value(b, next);
                    return;
                }
                let mut current: Vec<String> = match cx_press.read_binding_untracked(b) {
                    Some(Value::Array(arr)) => arr
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect(),
                    Some(Value::String(s)) => vec![s],
                    _ => Vec::new(),
                };
                if current.contains(&val_press) {
                    current.retain(|v| v != &val_press);
                } else {
                    current.push(val_press.clone());
                    current.sort_by_key(|v| order_press.iter().position(|o| o == v));
                }
                let arr = Value::Array(current.into_iter().map(Value::String).collect());
                let _ = cx_press.write_binding_value(b, arr);
            })
            .max_w(relative(1.0))
            .rounded(radius.clone())
            .px(px(8.0))
            .py(px(4.0))
            .bg(move || {
                if is_selected_bg() {
                    theme().primary
                } else {
                    theme().muted
                }
            })
            .opacity(move || if locked_opacity() { 0.7_f32 } else { 1.0_f32 })
            .app_class(move || {
                let selected = is_selected_cls();
                design_cls.with(|d| {
                    let r = d.as_ref()?;
                    if selected {
                        r.button_primary_class
                            .clone()
                            .filter(|s| !s.is_empty())
                            .or_else(|| r.button_secondary_class.clone().filter(|s| !s.is_empty()))
                    } else {
                        r.button_secondary_class.clone().filter(|s| !s.is_empty())
                    }
                })
            })
            .state_inline_style(move || {
                let selected = is_selected_st();
                design_st
                    .with(|d| {
                        let r = d.as_ref()?;
                        if selected {
                            r.button_primary_style
                                .clone()
                                .or_else(|| r.button_secondary_style.clone())
                        } else {
                            r.button_secondary_style.clone()
                        }
                    })
                    .unwrap_or_default()
            })
            .child(
                text(SharedString::from(opt_label))
                    .text_xs()
                    .text_color(move || {
                        if is_selected_fg() {
                            theme().primary_foreground
                        } else {
                            model_text_color()
                        }
                    }),
            );
        row = row.child(btn);
    }

    let role = if multiple {
        AccessibilityRole::Listbox
    } else {
        AccessibilityRole::Radiogroup
    };
    outer_box(cx, Some(role), Some(label))
        .flex_col()
        .w_full()
        .gap(px(4.0))
        .child(muted_line(label))
        .child(row)
        .into_element()
}

fn render_text_field(cx: &NodeRenderCtx) -> AnyElement {
    let label = str_prop(&cx.props, "label").unwrap_or("");
    let placeholder = str_prop(&cx.props, "placeholder").map(str::to_owned);
    let multiline = cx
        .props
        .get("multiline")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let binding = cx
        .raw
        .get("value")
        .and_then(|v| parse_data_binding(v, "/value").ok());

    let cx_val = cx.clone();
    let bind_val = binding.clone();
    let cx_change = cx.clone();
    let bind_change = binding.clone();
    let locked_ro = cx.form_locked.clone();
    let locked_bg = cx.form_locked.clone();
    let radius = control_radius(cx);
    let design_cls = cx.design_recipe_prop();
    let design_st = cx.design_recipe_prop();
    let cx_focus = cx.clone();
    let cx_blur = cx.clone();

    let mut field = input()
        .test_id(&format!("{}-input", cx.test_id))
        .role(AccessibilityRole::Textbox)
        .auto_focus(cx.take_restored_focus())
        .on_focus(move || cx_focus.input_focused())
        .on_blur(move || cx_blur.input_blurred())
        .multiline(multiline)
        .readonly(move || locked_ro())
        .value(move || {
            let Some(ref b) = bind_val else {
                return String::new();
            };
            match cx_val.read_binding_reactive(b) {
                Some(Value::String(s)) => s,
                _ => String::new(),
            }
        })
        .on_change(move |txt: &str| {
            let Some(ref b) = bind_change else {
                return;
            };
            let _ = cx_change.write_binding_value(b, Value::String(txt.to_owned()));
        })
        .w_full()
        .min_h(px(28.0))
        .px(px(8.0))
        .py(px(4.0))
        .rounded(radius)
        .border_1()
        .border_color(move || theme().border)
        .text_sm()
        .text_color(move || theme().foreground)
        .bg(move || {
            if locked_bg() {
                theme().muted
            } else {
                theme().background
            }
        })
        .app_class(move || {
            design_cls.with(|d| {
                d.as_ref()
                    .and_then(|r| r.input_class.clone())
                    .filter(|s| !s.is_empty())
            })
        })
        .state_inline_style(move || {
            design_st
                .with(|d| d.as_ref().and_then(|r| r.input_style.clone()))
                .unwrap_or_default()
        });
    if let Some(ph) = placeholder {
        field = field.placeholder(ph);
    }

    let mut wrapper = view().test_id(&cx.test_id).flex_col().w_full().gap(px(4.0));

    if cx.has_dynamic_accessibility() {
        let fallback_label = SharedString::from(label.to_owned());
        let cx_lbl = cx.clone();
        let cx_desc = cx.clone();
        let cx_live = cx.clone();
        let cx_hid_field = cx.clone();
        let cx_hid_wrap = cx.clone();
        field = field
            .optional_label(move || {
                cx_lbl
                    .resolve_accessibility_reactive()
                    .label
                    .filter(|s| !s.is_empty())
                    .or_else(|| (!fallback_label.is_empty()).then(|| fallback_label.clone()))
            })
            .optional_accessibility_description(move || {
                cx_desc
                    .resolve_accessibility_reactive()
                    .description
                    .filter(|s| !s.is_empty())
            })
            .accessibility_live_region(move || {
                match cx_live
                    .resolve_accessibility_reactive()
                    .live_region
                    .as_deref()
                {
                    Some("polite") => LiveRegion::Polite,
                    Some("assertive") => LiveRegion::Assertive,
                    _ => LiveRegion::None,
                }
            })
            .accessibility_elements_hidden(move || {
                cx_hid_field.resolve_accessibility_reactive().hidden
            });
        wrapper = wrapper.accessibility_elements_hidden(move || {
            cx_hid_wrap.resolve_accessibility_reactive().hidden
        });
    } else {
        field = apply_accessibility(field, &cx.accessibility, Some(label));
        if cx.accessibility.hidden {
            wrapper = wrapper.accessibility_elements_hidden(true);
        }
    }

    wrapper.child(muted_line(label)).child(field).into_element()
}

fn render_form(cx: &NodeRenderCtx) -> AnyElement {
    let title = str_prop(&cx.props, "title");
    let submit_label = str_prop(&cx.props, "submitLabel").unwrap_or("Submit");
    let form_id = cx.component_id.clone();

    let cx_lock = cx.clone();
    let form_locked: Rc<dyn Fn() -> bool> = Rc::new(move || cx_lock.is_component_locked(&form_id));
    let child_cx = cx.with_form_locked(Rc::clone(&form_locked));

    let radius = control_radius(cx);
    let design_form_cls = cx.design_recipe_prop();
    let design_form_st = cx.design_recipe_prop();
    let mut el = outer_box(cx, None, None)
        .flex_col()
        .w_full()
        .gap(px(8.0))
        .p(px(12.0))
        .rounded(radius.clone())
        .border_1()
        .border_color(move || theme().border)
        .app_class(move || {
            design_form_cls.with(|d| {
                d.as_ref()
                    .and_then(|r| r.form_class.clone())
                    .filter(|s| !s.is_empty())
            })
        })
        .state_inline_style(move || {
            design_form_st
                .with(|d| d.as_ref().and_then(|r| r.form_style.clone()))
                .unwrap_or_default()
        });
    if let Some(t) = title {
        el = el.child(model_line(t, true, false));
    }
    if let Some(children_val) = cx.raw.get("children") {
        for child in child_cx.render_child_list(children_val) {
            el = el.child(child);
        }
    }

    let cx_gate = cx.clone();
    let send_held: Rc<dyn Fn() -> bool> =
        Rc::new(move || form_locked() || !cx_gate.actions_enabled());
    let locked_btn = Rc::clone(&send_held);
    let locked_op = send_held;
    let cx_submit = cx.clone();
    let design_btn_cls = cx.design_recipe_prop();
    let design_btn_st = cx.design_recipe_prop();
    let submit_btn = button()
        .test_id(&format!("{}-submit", cx.test_id))
        .disabled(move || locked_btn())
        .on_press(move || {
            cx_submit.dispatch_component_action("action");
        })
        .self_start()
        .rounded(radius)
        .max_w(relative(1.0))
        .px(px(12.0))
        .py(px(6.0))
        .bg(move || theme().primary)
        .opacity(move || if locked_op() { 0.7_f32 } else { 1.0_f32 })
        .app_class(move || {
            design_btn_cls.with(|d| {
                d.as_ref()
                    .and_then(|r| r.button_primary_class.clone())
                    .filter(|s| !s.is_empty())
            })
        })
        .state_inline_style(move || {
            design_btn_st
                .with(|d| d.as_ref().and_then(|r| r.button_primary_style.clone()))
                .unwrap_or_default()
        })
        .child(
            text(SharedString::from(submit_label.to_owned()))
                .text_sm()
                .text_color(move || theme().primary_foreground),
        );

    el.child(submit_btn).into_element()
}

fn render_confirm(cx: &NodeRenderCtx) -> AnyElement {
    let cx_cond = cx.clone();
    let cx_body = cx.clone();
    when(
        move || {
            cx_cond.track_reader_state();
            cx_cond
                .read_reader_value()
                .and_then(|v| v.as_str().map(str::to_owned))
                != Some("cancelled".to_owned())
        },
        move || {
            let cx = &cx_body;
            let title = str_prop(&cx.props, "title");
            let message = str_prop(&cx.props, "message").unwrap_or("");
            let confirm_label = str_prop(&cx.props, "confirmLabel").unwrap_or("Confirm");
            let cancel_label =
                str_prop(&cx.props, "cancelLabel").unwrap_or(cx.strings.cancel.as_str());
            let comp_id = cx.component_id.clone();

            let cx_sent1 = cx.clone();
            let comp_id1 = comp_id.clone();
            let cx_sent2 = cx.clone();
            let comp_id2 = comp_id;
            let cx_confirm = cx.clone();
            let cx_cancel = cx.clone();
            let radius = control_radius(cx);
            let design_pri_cls = cx.design_recipe_prop();
            let design_pri_st = cx.design_recipe_prop();
            let design_sec_cls = cx.design_recipe_prop();
            let design_sec_st = cx.design_recipe_prop();

            let confirm_btn = button()
                .test_id(&format!("{}-confirm", cx.test_id))
                .disabled(move || {
                    cx_sent1.is_component_locked(&comp_id1) || !cx_sent1.actions_enabled()
                })
                .on_press(move || {
                    cx_confirm.dispatch_component_action("action");
                })
                .max_w(relative(1.0))
                .rounded(radius.clone())
                .px(px(12.0))
                .py(px(6.0))
                .bg(move || theme().primary)
                .app_class(move || {
                    design_pri_cls.with(|d| {
                        d.as_ref()
                            .and_then(|r| r.button_primary_class.clone())
                            .filter(|s| !s.is_empty())
                    })
                })
                .state_inline_style(move || {
                    design_pri_st
                        .with(|d| d.as_ref().and_then(|r| r.button_primary_style.clone()))
                        .unwrap_or_default()
                })
                .child(
                    text(SharedString::from(confirm_label.to_owned()))
                        .text_sm()
                        .text_color(move || theme().primary_foreground),
                );

            let cancel_btn = button()
                .test_id(&format!("{}-cancel", cx.test_id))
                .disabled(move || cx_sent2.is_component_locked(&comp_id2))
                .on_press(move || {
                    cx_cancel.write_reader_value(Value::String("cancelled".to_owned()));
                    cx_cancel.emit_dismiss();
                })
                .max_w(relative(1.0))
                .rounded(radius.clone())
                .px(px(12.0))
                .py(px(6.0))
                .bg(move || theme().muted)
                .app_class(move || {
                    design_sec_cls.with(|d| {
                        d.as_ref()
                            .and_then(|r| r.button_secondary_class.clone())
                            .filter(|s| !s.is_empty())
                    })
                })
                .state_inline_style(move || {
                    design_sec_st
                        .with(|d| d.as_ref().and_then(|r| r.button_secondary_style.clone()))
                        .unwrap_or_default()
                })
                .child(model_line(cancel_label, false, false));

            let mut el = outer_box(cx, None, None)
                .flex_col()
                .w_full()
                .gap(px(8.0))
                .p(px(12.0))
                .rounded(radius)
                .border_1()
                .border_color(move || theme().border);
            if let Some(t) = title {
                el = el.child(model_line(t, true, false));
            }
            el.child(model_line(message, false, false)).child(
                view()
                    .flex_row()
                    .flex_wrap()
                    .gap(px(8.0))
                    .child(confirm_btn)
                    .child(cancel_btn),
            )
        },
    )
    .into_element()
}

fn render_filter_bar(cx: &NodeRenderCtx) -> AnyElement {
    let label = str_prop(&cx.props, "label").unwrap_or("");
    let options: Vec<(String, String)> = cx
        .props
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

    let raw_bar = cx.raw.clone();
    let cx_sel = cx.clone();
    let selected_value = move || -> Option<String> {
        cx_sel.track_reader_state();
        let stored = cx_sel.read_reader_value();
        filter_value_of(&raw_bar, stored.as_ref())
    };

    let radius = control_radius(cx);
    let mut el = outer_box(cx, Some(AccessibilityRole::Radiogroup), Some(label))
        .flex_row()
        .flex_wrap()
        .items_center()
        .gap(px(8.0))
        .child(muted_line(label));

    for (opt_label, opt_value) in options {
        let sel1 = selected_value.clone();
        let sel2 = selected_value.clone();
        let sel3 = selected_value.clone();
        let sel_cls = selected_value.clone();
        let sel_st = selected_value.clone();
        let v1 = opt_value.clone();
        let v2 = opt_value.clone();
        let v3 = opt_value.clone();
        let v_cls = opt_value.clone();
        let v_st = opt_value.clone();
        let v_press = opt_value.clone();
        let cx_press = cx.clone();
        let design_cls = cx.design_recipe_prop();
        let design_st = cx.design_recipe_prop();
        let btn_tid = format!("{}-option-{opt_value}", cx.test_id);
        el = el.child(
            button()
                .test_id(&btn_tid)
                .selected(move || sel1().as_deref() == Some(v1.as_str()))
                .on_press(move || {
                    cx_press.write_reader_value(Value::String(v_press.clone()));
                })
                .max_w(relative(1.0))
                .rounded(radius.clone())
                .px(px(8.0))
                .py(px(4.0))
                .bg(move || {
                    if sel2().as_deref() == Some(v2.as_str()) {
                        theme().primary
                    } else {
                        theme().muted
                    }
                })
                .app_class(move || {
                    let selected = sel_cls().as_deref() == Some(v_cls.as_str());
                    design_cls.with(|d| {
                        let r = d.as_ref()?;
                        if selected {
                            r.button_primary_class
                                .clone()
                                .filter(|s| !s.is_empty())
                                .or_else(|| {
                                    r.button_secondary_class.clone().filter(|s| !s.is_empty())
                                })
                        } else {
                            r.button_secondary_class.clone().filter(|s| !s.is_empty())
                        }
                    })
                })
                .state_inline_style(move || {
                    let selected = sel_st().as_deref() == Some(v_st.as_str());
                    design_st
                        .with(|d| {
                            let r = d.as_ref()?;
                            if selected {
                                r.button_primary_style
                                    .clone()
                                    .or_else(|| r.button_secondary_style.clone())
                            } else {
                                r.button_secondary_style.clone()
                            }
                        })
                        .unwrap_or_default()
                })
                .child(
                    text(SharedString::from(opt_label))
                        .text_xs()
                        .text_color(move || {
                            if sel3().as_deref() == Some(v3.as_str()) {
                                theme().primary_foreground
                            } else {
                                model_text_color()
                            }
                        }),
                ),
        );
    }

    el.into_element()
}

fn render_upgrade_required(cx: &NodeRenderCtx) -> AnyElement {
    let detail =
        str_prop(&cx.props, "missingCatalogId").or_else(|| str_prop(&cx.props, "missingComponent"));
    outer_box(cx, None, None)
        .child(upgrade_notice_view(&cx.strings, detail, None))
        .into_element()
}

fn render_image(cx: &NodeRenderCtx) -> AnyElement {
    let url = str_prop(&cx.props, "url").unwrap_or("").to_owned();
    let alt = str_prop(&cx.props, "altText").unwrap_or("");
    let fit = if str_prop(&cx.props, "fit") == Some("cover") {
        ResizeMode::Cover
    } else {
        ResizeMode::Contain
    };
    let mut img = image(ImageSrc::from(url))
        .w_full()
        .h(px(192.0))
        .object_fit(fit);
    if !alt.is_empty() {
        img = img.label(SharedString::from(alt.to_owned()));
    }
    outer_box(cx, None, None).child(img).into_element()
}

fn render_video(cx: &NodeRenderCtx) -> AnyElement {
    let url = str_prop(&cx.props, "url").unwrap_or("").to_owned();
    let title = str_prop(&cx.props, "title");
    let mut el = outer_box(cx, None, title).flex_col().w_full().gap(px(4.0));
    if let Some(t) = title {
        el = el.child(model_line(t, false, true));
    }
    el.child(video(url).w_full().h(px(192.0))).into_element()
}

fn render_audio_player(cx: &NodeRenderCtx) -> AnyElement {
    let url = str_prop(&cx.props, "url").unwrap_or("").to_owned();
    let title = str_prop(&cx.props, "title");
    let player_slot: Rc<RefCell<Option<(String, AudioPlayer)>>> = Rc::new(RefCell::new(None));
    let slot_press = Rc::clone(&player_slot);
    let url_press = url.clone();
    let radius = control_radius(cx);

    let mut play_btn = button()
        .test_id(&format!("{}-play", cx.test_id))
        .on_press(move || {
            let mut guard = slot_press.borrow_mut();
            let needs_open = guard
                .as_ref()
                .is_none_or(|(opened_url, _)| opened_url != &url_press);
            if needs_open {
                let p = audio_player(&url_press, PlayerSettings::default());
                *guard = Some((url_press.clone(), p));
            }
            if let Some((_, ref player)) = *guard {
                player.play();
            }
        })
        .rounded(radius)
        .px(px(8.0))
        .py(px(4.0))
        .bg(move || theme().muted)
        .child(
            text(SharedString::new_static("▶"))
                .text_xs()
                .text_color(move || theme().foreground),
        );
    if let Some(t) = title {
        play_btn = play_btn.accessibility_label(Some(SharedString::from(t.to_owned())));
    }

    let mut el = outer_box(cx, None, None)
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .child(play_btn);
    if let Some(t) = title {
        el = el.child(model_line(t, false, true));
    }
    el.into_element()
}

/// Pure-Rust helper rendering the standard `UpgradeRequired` notice box (for both inline
/// `UpgradeRequired` components and item-level `upgrade_required` fallback).
#[must_use]
pub fn upgrade_notice_view(
    strings: &StandardStrings,
    detail: Option<&str>,
    test_id: Option<&str>,
) -> View {
    let mut el = view()
        .flex_col()
        .gap(px(4.0))
        .p(px(8.0))
        .rounded(move || theme().radius)
        .border_1()
        .border_color(move || theme().border)
        .bg(move || theme().muted)
        .child(
            text(strings.upgrade_required.clone())
                .text_sm()
                .text_color(move || theme().muted_foreground),
        );
    if let Some(tid) = test_id.filter(|s| !s.is_empty()) {
        el = el.test_id(tid);
    }
    if let Some(d) = detail.filter(|s| !s.is_empty()) {
        el = el.child(muted_line(d));
    }
    el
}

/// Renders standard Host block chrome around a Host-bound block (`failed` with retry button,
/// `degraded` caption below content).
pub(crate) fn wrap_block_status(
    component_id: String,
    status: String,
    strings: StandardStrings,
    on_retry: impl Fn() + 'static,
    content: AnyElement,
) -> AnyElement {
    if status == "failed" {
        let tid = format!("block-failed-{component_id}");
        return view()
            .test_id(&tid)
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .p(px(8.0))
            .rounded(move || theme().radius)
            .bg(move || theme().muted)
            .child(muted_line(&format!("⚠ {}", strings.block_failed)))
            .child(
                button()
                    .test_id(&format!("block-retry-{component_id}"))
                    .on_press(on_retry)
                    .rounded(move || theme().radius)
                    .px(px(8.0))
                    .py(px(4.0))
                    .border_1()
                    .border_color(move || theme().border)
                    .child(muted_line(&strings.retry)),
            )
            .into_element();
    }
    if status == "degraded" {
        return view()
            .flex_col()
            .gap(px(4.0))
            .child(content)
            .child(muted_line(&format!("◑ {}", strings.block_degraded)))
            .into_element();
    }
    content
}

/// Resolves an RFC 6901 JSON pointer against `snapshot` and formats a `"Data as of ..."` line.
#[must_use]
pub fn resolve_data_as_of(snapshot: &Value, as_of_pointer: &str) -> Option<String> {
    let segments = parse_pointer(as_of_pointer).ok()?;
    let mut cur = snapshot;
    for seg in segments {
        match cur {
            Value::Object(map) => cur = map.get(&seg)?,
            Value::Array(arr) => {
                let idx = seg.parse::<usize>().ok()?;
                cur = arr.get(idx)?;
            }
            _ => return None,
        }
    }
    cur.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Props for the exported [`DataAsOf`] NSH component.
#[derive(Debug, Clone, PartialEq, Props)]
pub struct DataAsOfProps {
    /// Bound snapshot JSON object.
    pub snapshot: Prop<Option<JsonValue>>,
    /// RFC 6901 pointer into `snapshot` (for example `"/asOf"`).
    pub as_of: Prop<SharedString>,
    /// Optional localized strings (defaults to `"Data as of {asOf}"`).
    pub strings: Prop<Option<StandardStrings>>,
    /// Optional test ID on the rendered caption text.
    #[prop(rename = "testID")]
    pub test_id: Prop<Option<SharedString>>,
}

/// Displays `"Data as of <date>"` from a Host-bound snapshot at its declared `asOf` pointer.
#[component]
pub fn DataAsOf(props: DataAsOfProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    let snap = props.snapshot;
    let ptr = props.as_of;
    let strings = props.strings;
    let test_id = props.test_id;
    dynamic(move || {
        let Some(val) = snap.get() else {
            return view().into_element();
        };
        let ptr_s = ptr.get();
        let Some(as_of) = resolve_data_as_of(&val, &ptr_s) else {
            return view().into_element();
        };
        let st = strings.get().unwrap_or_default();
        let mut line = muted_line(&st.format_data_as_of(&as_of));
        if let Some(tid) = test_id.get().filter(|s| !s.is_empty()) {
            line = line.test_id(tid.as_str());
        }
        line.into_element()
    })
}

/// Props for the exported [`ValueText`] NSH component.
#[derive(Debug, Clone, PartialEq, Props)]
pub struct ValueTextProps {
    /// Value text to show, or `None` when missing (draws blank with zero text child).
    pub value: Prop<Option<SharedString>>,
    /// Accessibility label describing the value.
    #[prop(default)]
    pub label: Prop<SharedString>,
    /// What screen readers hear when `value` is `None`.
    #[prop(default = SharedString::new_static("no value"))]
    pub no_value: Prop<SharedString>,
    /// Optional Tailwind classes applied to the inner value text (defaults to `text-sm` + `ai-narrative-foreground`).
    pub class: Prop<Option<SharedString>>,
    /// Optional test ID on the outer accessibility view.
    #[prop(rename = "testID")]
    pub test_id: Prop<Option<SharedString>>,
}

/// Renders a value that may be missing: draws blank with zero text child when `value` is `None`,
/// while screen readers hear `no_value` via `accessibilityValue.text`.
#[component]
pub fn ValueText(props: ValueTextProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    let value = props.value;
    let label = props.label;
    let no_value = props.no_value;
    let class = props.class;
    let test_id = props.test_id;

    let mut slot = view()
        .min_h(px(16.0))
        .min_w(px(16.0))
        .label(move || label.get())
        .accessibility_value(move || {
            let a11y_text: std::sync::Arc<str> = match value.get() {
                Some(v) => std::sync::Arc::from(v.as_str()),
                None => std::sync::Arc::from(no_value.get().as_str()),
            };
            Some(AccessibilityValue {
                text: Some(a11y_text),
                ..Default::default()
            })
        })
        .child(when(
            move || value.get().is_some(),
            move || {
                text(move || value.get().unwrap_or_default())
                    .style_with(move |s| {
                        if class.get().is_some_and(|c| !c.is_empty()) {
                            s
                        } else {
                            s.text_sm().text_color(model_text_color())
                        }
                    })
                    .app_class(move || class.get().filter(|s| !s.is_empty()))
            },
        ));
    if let Some(tid) = test_id.get_untracked().filter(|s| !s.is_empty()) {
        slot = slot.test_id(tid.as_str());
    }
    slot
}

/// Props for the exported [`UpgradeNotice`] NSH component.
#[derive(Debug, Clone, PartialEq, Props)]
pub struct UpgradeNoticeProps {
    /// Optional localized strings (defaults to `"Update the app to view this content"`).
    pub strings: Prop<Option<StandardStrings>>,
    /// Optional detail caption (for example missing catalog IDs).
    pub detail: Prop<Option<SharedString>>,
    /// Optional test ID on the notice container.
    #[prop(rename = "testID")]
    pub test_id: Prop<Option<SharedString>>,
}

/// Renders the standard notice shown in place of content whose catalog this renderer does not support.
#[component]
pub fn UpgradeNotice(props: UpgradeNoticeProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    let strings = props.strings;
    let detail = props.detail;
    let test_id = props.test_id;
    dynamic(move || {
        let st = strings.get().unwrap_or_default();
        let det = detail.get();
        let tid = test_id.get();
        upgrade_notice_view(&st, det.as_deref(), tid.as_deref()).into_element()
    })
}
