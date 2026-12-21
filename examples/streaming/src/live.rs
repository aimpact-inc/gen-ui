//! A real request has no playback clock. Only completed messages update the surface.
use std::time::Instant;

use gen_ui_core::{
    AdmissionPolicy, CatalogRegistry, StreamingSurfaceSession, SurfaceValidator, ValidationConfig,
};
use gen_ui_nsh::{NarrativePreview, STANDARD_CATALOG_ID, standard_catalog_definition};
use nsh_base::theme;
use nsh_core::prelude::*;
use serde_json::{Value, json};

use crate::{
    arguments::{NarrativeEvent, ToolArguments},
    control,
    pi::{Event, PiStream},
    playback::snapshot,
    report_window,
};

const REPORT: &str = "report";
const SUMMARY: &str = "summary";
const MAX_TEXT_BYTES: usize = 8192;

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
            max_text_bytes: Some(MAX_TEXT_BYTES),
            max_messages: Some(32),
            disallow_media_and_urls: true,
            ..AdmissionPolicy::host_bound_genui()
        },
    )
}

fn initial_message(replay: bool) -> Value {
    // Replay must replace all slots so a previous report cannot bleed into a new draft.
    let mut components = vec![
        json!({"id":"root","component":"Column","children":["title","metrics","q1","q2","q3","summary","watch","note"]}),
        json!({"id":"title","component":"Text","text":"星澜科技 · 2026 Q3 模拟财报"}),
        json!({"id":"metrics","component":"Row","children":["revenue","profit","margin"]}),
        json!({"id":SUMMARY,"component":"Narrative","text":"等待经营解读…"}),
    ];
    for id in [
        "revenue", "profit", "margin", "q1", "q2", "q3", "watch", "note",
    ] {
        components.push(json!({"id":id,"component":"Column","children":[]}));
    }
    if replay {
        json!({"version":"1.0","updateComponents":{"surfaceId":REPORT,"components":components}})
    } else {
        json!({"version":"1.0","createSurface":{"surfaceId":REPORT,"catalogId":STANDARD_CATALOG_ID,"components":components}})
    }
}

fn stage(
    session: &mut StreamingSurfaceSession,
    reset: Option<Value>,
    message: Value,
) -> Result<(), String> {
    if reset.is_some_and(|expected| message != expected) {
        return Err("首条消息未重置整个报告".into());
    }
    session
        .push_message(message)
        .map_err(|errors| format!("A2UI 校验失败 · {:?}", errors[0].code))
}

/// Kept outside the session. The server's complete message alone can replace a component.
#[derive(Default)]
struct Draft {
    message: usize,
    text: String,
    closed: bool,
    first_frame: Option<Instant>,
}

impl Draft {
    fn append(
        &mut self,
        part: NarrativeEvent,
        received: Instant,
        started: Instant,
    ) -> Result<(), String> {
        if self.text.len() + part.text.len() > MAX_TEXT_BYTES {
            return Err("经营解读超出文本长度限制".into());
        }
        self.text.push_str(&part.text);
        self.closed = part.closed;
        if part.closed {
            let early = self.first_frame.is_some_and(|t| t < received);
            eprintln!(
                "ui_present narrative_close_ms={} chars={} preview_before_quote={early}",
                (received - started).as_millis(),
                self.text.chars().count()
            );
        }
        Ok(())
    }

    fn preview(&self) -> NarrativePreview {
        NarrativePreview {
            surface_id: REPORT.into(),
            component_id: SUMMARY.into(),
            text: self.text.clone().into(),
        }
    }
}

struct Run {
    source: PiStream,
    decoder: ToolArguments,
    session: StreamingSurfaceSession,
    pending_reset: Option<Value>,
    started: Instant,
    deltas: usize,
    messages: usize,
    tool_end: Option<Instant>,
    first_frame: Option<Instant>,
    draft: Option<Draft>,
}

impl Run {
    fn start(model: &str, validator: &SurfaceValidator) -> Result<Self, String> {
        if model.trim().is_empty() || model.starts_with('-') {
            return Err("请设置 GEN_UI_MODEL 为 Pi 的模型名称".into());
        }
        let started = Instant::now();
        let replay = validator.has_surface(REPORT);
        let first = initial_message(replay);
        let prompt = include_str!("report-prompt.txt").replace("FIRST_MESSAGE", &first.to_string());
        let source = PiStream::start(model, &prompt)?;
        Ok(Self {
            source,
            pending_reset: replay.then_some(first),
            decoder: ToolArguments::default(),
            session: StreamingSurfaceSession::new(validator, REPORT),
            started,
            deltas: 0,
            messages: 0,
            tool_end: None,
            first_frame: None,
            draft: None,
        })
    }

    fn delta(&mut self, delta: &str, received: Instant) -> Result<(), String> {
        let messages = self.decoder.push(delta)?;
        let mut parts = self.decoder.take_narrative_events().into_iter().peekable();
        // A Pi delta can contain the end of one message and the start of the next.
        // Qualify each text prefix against the last complete tree before its message.
        let mut messages = messages.into_iter();
        loop {
            while parts
                .peek()
                .is_some_and(|p| p.message_index == self.messages)
            {
                let part = parts.next().unwrap();
                if part.surface_id != REPORT
                    || part.component_id != SUMMARY
                    || !self
                        .session
                        .preview()
                        .and_then(|s| s.components.get(SUMMARY))
                        .is_some_and(|c| c.component.component == "Narrative")
                {
                    continue;
                }
                let draft = self.draft.get_or_insert_with(|| Draft {
                    message: self.messages,
                    ..Draft::default()
                });
                draft.append(part, received, self.started)?;
            }
            let Some(message) = messages.next() else {
                break;
            };
            stage(&mut self.session, self.pending_reset.take(), message)?;
            self.draft = None;
            self.messages += 1;
        }
        Ok(())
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
                    self.delta(&delta, received)?;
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
    let narrative = signal(None::<NarrativePreview>);
    let restore = move |reason: String| {
        run.with(|r| *r = None);
        narrative.set(None);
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
        narrative.set(None);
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
                    if let Some(draft) = &mut active.draft
                        && !draft.closed && draft.first_frame.is_none()
                        && narrative.with_untracked(Option::is_some)
                    {
                        let now = Instant::now();
                        draft.first_frame = Some(now);
                        eprintln!("ui_present narrative_frame_ms={} chars={}",
                            (now - active.started).as_millis(), draft.text.chars().count());
                    }
                    let previous = active.messages;
                    let previous_prefix = active.draft.as_ref().map(|d| (d.message, d.text.len()));
                    let done = active.poll()?;
                    counts.set((active.deltas, active.messages));
                    if !done {
                        if previous != active.messages {
                            surface.set(active.session.preview().map(snapshot));
                        }
                        if previous_prefix != active.draft.as_ref().map(|d| (d.message, d.text.len())) {
                            narrative.set(active.draft.as_ref().filter(|d| !d.text.is_empty()).map(Draft::preview));
                        }
                        if let Some(draft) = &active.draft && !draft.closed {
                            status.set(format!("正在生成经营解读 · {} 字", draft.text.chars().count()));
                        } else if active.deltas > 0 {
                            status.set(if active.tool_end.is_some() { "校验最终结果" } else { "接收工具参数" }.into());
                        }
                        return Ok(false);
                    }
                    let finished = slot.take().expect("active request");
                    narrative.set(None);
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
        move || narrative.get(),
        move || {
            if running.get() {
                "等待首条完整的 UI 消息…"
            } else {
                "点击「实时生成」调用模型，生成一份虚构公司的季度报告。"
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_example_identifies_the_narrative_before_its_text_closes() {
        let mut decoder = ToolArguments::default();
        let wire = json!({"messages":[initial_message(true)]}).to_string();
        let (before, _) = wire.split_once("等待经营解读…").unwrap();
        assert!(decoder.push(&format!("{before}增长")).unwrap().is_empty());
        let events = decoder.take_narrative_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].component_id, SUMMARY);
        assert_eq!(events[0].text, "增长");
        assert!(!events[0].closed);
    }

    #[test]
    fn a_title_only_replay_cannot_expose_previous_analysis() {
        let mut live = validator();
        let mut first = StreamingSurfaceSession::new(&live, REPORT);
        first.push_message(initial_message(false)).unwrap();
        let update = |id: &str, text: &str| {
            json!({
                "version":"1.0","updateComponents":{"surfaceId":REPORT,
                    "components":[{"id":id,"component":"Text","text":text}]}
            })
        };
        first.push_message(update("summary", "旧分析")).unwrap();
        first.finish(&mut live).unwrap();
        let mut draft = StreamingSurfaceSession::new(&live, REPORT);
        let reset = initial_message(true);
        assert!(stage(&mut draft, Some(reset.clone()), update("title", "新标题")).is_err());
        assert!(draft.preview().is_none());
        let mut fresh = StreamingSurfaceSession::new(&live, REPORT);
        stage(&mut fresh, Some(reset.clone()), reset).unwrap();
        let slot = &fresh.preview().unwrap().components[SUMMARY].component;
        assert_eq!(slot.component, "Narrative");
        assert_eq!(slot.raw["text"], "等待经营解读…");
        assert_eq!(
            live.surface(REPORT).unwrap().components["summary"]
                .component
                .raw["text"],
            "旧分析"
        );
    }
}
