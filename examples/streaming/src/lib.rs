//! Desktop A2UI report, with offline playback or an opt-in Pi model.
mod arguments;
mod language;
mod live;
mod pi;
mod playback;

use std::time::Duration;

use gen_ui_nsh::{
    DesignRecipe, NarrativePreview, StandardStrings, SurfaceProjection, gen_ui_surface,
};
use language::Language;
use nsh_base::{button, progress, theme};
use nsh_core::element::desktop::window;
use nsh_core::element::{LayoutAnimation, LayoutCurve, LayoutTransition};
use nsh_core::prelude::*;
use playback::{Phase, Playback};

/// How long a new block takes to settle (`slow` in DESIGN.md).
const REVEAL_MS: f32 = 360.0;

/// Eases the next update in: a new block fades, and what it moves or resizes glides. The system
/// skips it under reduced motion.
fn reveal() {
    let ease = Some(LayoutTransition::new(LayoutCurve::EaseOut, REVEAL_MS));
    animate_layout(LayoutAnimation {
        create: ease,
        update: ease,
        delete: None,
    });
}

#[native_module("streaming/native")]
fn native(registry: &mut Registry) {
    registry.register::<App>();
}

fn control(
    label: impl IntoReactive<SharedString>,
    primary: bool,
    disabled: impl Fn() -> bool + 'static,
    press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .disabled(disabled)
        .on_press(press)
        .h_9()
        .px_4()
        .items_center()
        .justify_center()
        .rounded(move || theme().radius)
        .bg(move || {
            if primary {
                theme().primary
            } else {
                theme().muted
            }
        })
        .transition_opacity()
        .duration(move || if reduce_motion() { 0.0 } else { 120.0_f32 })
        .hover(|s| s.opacity(0.8))
        .active(|s| s.opacity(0.6))
        .focus_visible(|s| s.outline(px(2.0)).outline_color(move || theme().ring))
        .disabled_style(|s| s.opacity(0.45))
        .child(text(label).text_sm().text_color(move || {
            if primary {
                theme().primary_foreground
            } else {
                theme().foreground
            }
        }))
}

/// Native desktop window for the streaming report demo.
#[component]
pub fn App() -> impl IntoElement {
    window()
        .id("main")
        .content(|| match std::env::var_os("GEN_UI_MODEL") {
            Some(model) => live::panel(model.to_string_lossy().into_owned()).into_element(),
            None => localized_player().into_element(),
        })
}

/// The player, once the app's address told its language.
fn localized_player() -> impl IntoElement {
    let language = signal(None::<Language>);
    spawn(async move { language.set(Some(Language::preferred().await)) });
    view().flex_1().child(dynamic(move || match language.get() {
        Some(lang) => report_player(lang).into_element(),
        None => view().into_element(),
    }))
}

fn report_player(lang: Language) -> impl IntoElement {
    // Keep the validator out of the reactive snapshots. Each command invalidates
    // bindings once, including a restart at exactly the same stage.
    let player = stored(Playback::new(lang));
    let changed = signal(0_u64);
    let update = move |action: fn(&mut Playback)| {
        player.with(action);
        changed.update(|n| *n += 1);
    };
    let phase = computed(move || {
        changed.get();
        player.with(|p| p.phase())
    });
    let preview = move || matches!(phase.get(), Phase::Running | Phase::Paused);
    let rev = computed(move || {
        changed.get();
        player.with(|p| p.rev())
    });
    let surface = computed(move || {
        changed.get();
        player.with(|p| p.surface())
    });
    effect(move || {
        changed.get();
        if phase.get() == Phase::Running {
            let delay = player.with(|p| Duration::from_millis(p.delay_ms()));
            let pending = set_timeout(delay, move || {
                if player.with(|p| p.brings_new_block()) {
                    reveal();
                }
                update(Playback::tick);
            });
            cleanup(move || pending.cancel());
        }
    });

    let status = move || {
        changed.get();
        player.with(|p| match p.phase() {
            Phase::Paused => format!("{} · {}", lang.pick("Paused", "已暂停"), p.stage()),
            Phase::Cancelled | Phase::Failed if p.rev() > 0 => {
                format!(
                    "{} · {}",
                    p.stage(),
                    lang.pick("last report restored", "已恢复上次报告")
                )
            }
            _ if p.simulating_failure() => {
                format!("{} · {}", lang.pick("Failure demo", "失败演示"), p.stage())
            }
            _ => p.stage().to_owned(),
        })
    };
    let fraction = move || {
        changed.get();
        player.with(|p| p.progress() * 100.0)
    };
    let controls = view()
        .flex_row()
        .flex_wrap()
        .gap_2()
        .child(control(
            move || match phase.get() {
                Phase::Running => lang.pick("Pause", "暂停"),
                Phase::Paused => lang.pick("Resume", "继续"),
                _ => lang.pick("Replay", "重新播放"),
            },
            true,
            || false,
            move || {
                if preview() {
                    update(Playback::toggle_pause)
                } else {
                    update(|p| p.restart(false))
                }
            },
        ))
        .child(control(
            lang.pick("Cancel", "取消"),
            false,
            move || !preview(),
            move || update(Playback::cancel),
        ))
        .child(control(
            lang.pick("Simulate a failed check", "模拟校验失败"),
            false,
            move || {
                changed.get();
                player.with(|p| p.simulating_failure())
            },
            move || update(|p| p.restart(true)),
        ));
    let header = view()
        .p_5()
        .gap_3()
        .bg(move || theme().background)
        .child(
            view()
                .flex_row()
                .items_center()
                .justify_between()
                .child(
                    text(lang.pick("Streaming report", "流式报告"))
                        .text_xl()
                        .font_weight(FontWeight::BOLD),
                )
                .child(
                    text(move || match rev.get() {
                        0 => lang.pick("Not committed yet", "尚未提交").to_owned(),
                        n => format!("{} v{n}", lang.pick("Committed", "已提交")),
                    })
                    .text_sm()
                    .text_color(move || theme().muted_foreground),
                ),
        )
        .child(controls)
        .child(
            view()
                .flex_row()
                .justify_between()
                .items_center()
                // Neither label's frame depends on its text, which a reveal would resize and clip.
                .child(text(status).flex_1().text_sm())
                .child(
                    text(move || format!("{:.0}%", fraction()))
                        .w_12()
                        .text_right()
                        .text_sm(),
                ),
        )
        .child(
            progress()
                .value(fraction)
                .accessibility_label(Some(lang.pick("Generation progress", "生成进度").into()))
                .track_class(Some("h-1 rounded bg-muted".into()))
                .indicator_class(Some("h-1 rounded bg-primary".into())),
        );

    report_window(
        lang,
        header,
        surface,
        rev,
        preview,
        || None,
        move || {
            lang.pick(
                "No committed report yet. Press Replay to start.",
                "暂无已提交的报告，点击「重新播放」开始。",
            )
        },
    )
}

fn report_window(
    lang: Language,
    header: impl IntoElement,
    surface: Memo<Option<serde_json::Value>>,
    rev: Memo<u64>,
    preview: impl Fn() -> bool + Copy + 'static,
    narrative: impl Fn() -> Option<NarrativePreview> + 'static,
    empty: impl Fn() -> &'static str + 'static,
) -> impl IntoElement {
    let report = gen_ui_surface()
        .item_key(move || SharedString::new_static(if preview() { "preview" } else { "report" }))
        .projection(move || {
            (!preview() && rev.get() > 0).then(|| SurfaceProjection {
                rev: rev.get(),
                accepted_actions: vec![],
            })
        })
        .surface(move || surface.get())
        .narrative_preview(narrative)
        .design_recipe(Some(DesignRecipe {
            progress_indicator_class: Some("h-2 rounded bg-chart-2".into()),
            ..Default::default()
        }))
        .strings(Some(StandardStrings {
            no_value: "—".into(),
            ai_interpretation: lang.pick("AI interpretation", "经营解读").into(),
            ..Default::default()
        }))
        .actions_enabled(false);

    view()
        .flex_1()
        .bg(move || theme().muted)
        .text_color(move || theme().foreground)
        .child(header)
        .child(
            scroll().flex_1().child(
                view().p_5().child(
                    view()
                        .p_5()
                        .rounded(move || theme().radius)
                        .bg(move || theme().background)
                        .child(dynamic(move || {
                            if surface.with(Option::is_none) {
                                text(empty())
                                    .text_sm()
                                    .text_color(move || theme().muted_foreground)
                                    .into_element()
                            } else {
                                view().into_element()
                            }
                        }))
                        .child(report),
                ),
            ),
        )
}
