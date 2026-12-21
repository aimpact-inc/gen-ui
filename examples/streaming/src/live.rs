//! A real request has no playback clock. Only completed messages update the surface.
use std::time::Instant;

use gen_ui_core::{
    AdmissionPolicy, CatalogRegistry, StreamingSurfaceSession, SurfaceValidator, ValidationConfig,
};
use gen_ui_nsh::{STANDARD_CATALOG_ID, standard_catalog_definition};
use nsh_base::theme;
use nsh_core::prelude::*;
use serde_json::{Value, json};

use crate::{
    arguments::ToolArguments,
    control,
    pi::{Event, PiStream},
    playback::snapshot,
    report_window,
};

const REPORT: &str = "report";

fn validator() -> SurfaceValidator {
    let mut catalogs = CatalogRegistry::new();
    catalogs.insert(standard_catalog_definition().clone());
    SurfaceValidator::new(
        catalogs,
        ValidationConfig::strict(),
        AdmissionPolicy {
            allowed_components: Some(
                [
                    "Column",
                    "Row",
                    "Text",
                    "MetricTile",
                    "Progress",
                    "Narrative",
                    "Callout",
                ]
                .into_iter()
                .map(String::from)
                .collect(),
            ),
            allow_shared_children: false,
            max_depth: Some(6),
            max_components: Some(32),
            max_text_bytes: Some(8192),
            max_messages: Some(32),
            disallow_media_and_urls: true,
            ..AdmissionPolicy::host_bound_genui()
        },
    )
}

fn prompt(replay: bool) -> String {
    // Replay must replace all slots so a previous report cannot bleed into a new draft.
    let mut components = vec![
        json!({"id":"root","component":"Column","children":["title","metrics","q1","q2","q3","summary","watch","note"]}),
        json!({"id":"title","component":"Text","text":"星澜科技 · 2026 Q3 模拟财报"}),
        json!({"id":"metrics","component":"Row","children":["revenue","profit","margin"]}),
    ];
    for id in [
        "revenue", "profit", "margin", "q1", "q2", "q3", "summary", "watch", "note",
    ] {
        components.push(json!({"id":id,"component":"Column","children":[]}));
    }
    let first = if replay {
        json!({"version":"1.0","updateComponents":{"surfaceId":REPORT,"components":components}})
    } else {
        json!({"version":"1.0","createSurface":{"surfaceId":REPORT,"catalogId":STANDARD_CATALOG_ID,"components":components}})
    };
    include_str!("report-prompt.txt").replace("FIRST_MESSAGE", &first.to_string())
}

struct Run {
    source: PiStream,
    decoder: ToolArguments,
    session: StreamingSurfaceSession,
    started: Instant,
    deltas: usize,
    messages: usize,
    tool_end: Option<Instant>,
    first_frame: Option<Instant>,
}

impl Run {
    fn start(model: &str, validator: &SurfaceValidator) -> Result<Self, String> {
        if model.trim().is_empty() || model.starts_with('-') {
            return Err("请设置 GEN_UI_MODEL 为 Pi 的模型名称".into());
        }
        let started = Instant::now();
        let source = PiStream::start(model, &prompt(validator.has_surface(REPORT)))?;
        Ok(Self {
            source,
            decoder: ToolArguments::default(),
            session: StreamingSurfaceSession::new(validator, REPORT),
            started,
            deltas: 0,
            messages: 0,
            tool_end: None,
            first_frame: None,
        })
    }

    fn poll(&mut self) -> Result<bool, String> {
        while let Some(event) = self.source.try_recv()? {
            match event {
                Event::Delta(delta, received) => {
                    if self.deltas == 0 {
                        eprintln!(
                            "ui_present first_delta_ms={}",
                            (received - self.started).as_millis()
                        );
                    }
                    self.deltas += 1;
                    for message in self.decoder.push(&delta)? {
                        self.session
                            .push_message(message)
                            .map_err(|errors| format!("A2UI 校验失败 · {:?}", errors[0].code))?;
                        self.messages += 1;
                    }
                }
                Event::ToolEnd(args, received) => {
                    self.tool_end = Some(received);
                    eprintln!(
                        "ui_present tool_end_ms={} deltas={} messages={}",
                        (received - self.started).as_millis(),
                        self.deltas,
                        self.messages
                    );
                    std::mem::take(&mut self.decoder).finish(&args)?;
                }
                Event::Done => return Ok(true),
            }
        }
        Ok(false)
    }
}

pub fn panel(model: String) -> impl IntoElement {
    let committed = stored(validator());
    let run = stored(None::<Run>);
    let running = signal(false);
    let status = signal("准备就绪".to_string());
    let counts = signal((0usize, 0usize));
    let rev = signal(0u64);
    let surface = signal(None::<Value>);
    let restore = move |reason: String| {
        run.with(|r| *r = None);
        surface.set(committed.with(|v| v.surface(REPORT).map(snapshot)));
        running.set(false);
        status.set(if rev.get_untracked() > 0 {
            format!("{reason} · 已恢复上次报告")
        } else {
            reason
        });
    };
    let label = format!("Pi · {model}");
    let start = move || {
        counts.set((0, 0));
        match committed.with(|v| Run::start(&model, v)) {
            Ok(next) => {
                run.with(|r| *r = Some(next));
                surface.set(None);
                status.set("等待模型调用 ui_present".into());
                running.set(true);
            }
            Err(reason) => restore(reason),
        }
    };

    effect(move || {
        if !running.get() {
            return;
        }
        let task = spawn(async move {
            loop {
                next_frame().await;
                let outcome = run.with(|slot| {
                    let Some(active) = slot.as_mut() else { return Ok(true) };
                    // A snapshot published in the preceding frame has now gone through NSH.
                    if active.first_frame.is_none() && surface.with_untracked(Option::is_some) {
                        let now = Instant::now();
                        active.first_frame = Some(now);
                        eprintln!("ui_present preview_frame_ms={}", (now - active.started).as_millis());
                    }
                    let previous = active.messages;
                    let done = active.poll()?;
                    counts.set((active.deltas, active.messages));
                    if !done {
                        if previous != active.messages {
                            surface.set(active.session.preview().map(snapshot));
                        }
                        if active.deltas > 0 {
                            status.set(if active.tool_end.is_some() { "校验最终结果" } else { "接收工具参数" }.into());
                        }
                        return Ok(false);
                    }
                    let finished = slot.take().expect("active request");
                    let version = committed.with(|v| finished.session.finish(v))
                        .map_err(|errors| format!("提交失败 · {:?}", errors[0].code))?;
                    let early = matches!((finished.first_frame, finished.tool_end), (Some(frame), Some(end)) if frame < end);
                    eprintln!("ui_present commit_ms={} rev={version} preview_before_end={early}", finished.started.elapsed().as_millis());
                    surface.set(committed.with(|v| v.surface(REPORT).map(snapshot)));
                    rev.set(version);
                    status.set(if early { "已提交 · 调用结束前已预览" } else { "已提交 · 未观测到提前预览" }.into());
                    Ok(true)
                });
                match outcome {
                    Ok(false) => continue,
                    Ok(true) => running.set(false),
                    Err(reason) => restore(reason),
                }
                break;
            }
        });
        cleanup(move || task.cancel());
    });

    let header = view()
        .p_5()
        .gap_3()
        .bg(move || theme().background)
        .child(
            view()
                .flex_row()
                .items_center()
                .justify_between()
                .child(text("实时报告").text_xl().font_weight(FontWeight::BOLD))
                .child(
                    text(move || match rev.get() {
                        0 => "尚未提交".to_string(),
                        v => format!("已提交 v{v}"),
                    })
                    .text_sm()
                    .text_color(move || theme().muted_foreground),
                ),
        )
        .child(
            view()
                .flex_row()
                .flex_wrap()
                .items_center()
                .gap_2()
                .child(control("实时生成", true, move || running.get(), start))
                .child(control(
                    "取消",
                    false,
                    move || !running.get(),
                    move || restore("已取消".into()),
                ))
                .child(
                    text(label)
                        .text_sm()
                        .text_color(move || theme().muted_foreground),
                ),
        )
        .child(
            view()
                .flex_row()
                .flex_wrap()
                .gap_2()
                .justify_between()
                .child(text(move || status.get()).text_sm())
                .child(
                    text(move || {
                        let (d, m) = counts.get();
                        format!("{d} 个参数片段 · {m} 条 UI 消息")
                    })
                    .text_sm()
                    .text_color(move || theme().muted_foreground),
                ),
        );
    report_window(
        header,
        computed(move || surface.get()),
        computed(move || rev.get()),
        move || running.get(),
        move || {
            if running.get() {
                "等待首条完整的 UI 消息…"
            } else {
                "点击「实时生成」调用模型，生成一份虚构公司的季度报告。"
            }
        },
    )
}
