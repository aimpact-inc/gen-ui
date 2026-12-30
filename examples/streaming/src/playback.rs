use std::collections::VecDeque;

use gen_ui_core::{
    AdmissionPolicy, CatalogRegistry, CoreError, PROTOCOL_VERSION, StreamingSurfaceSession,
    SurfaceState, SurfaceValidator, ValidationConfig,
};
use gen_ui_nsh::{STANDARD_CATALOG_ID, standard_catalog_definition};
use serde_json::{Value, json};

use crate::language::Language;

const REPORT: &str = "report";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Running,
    Paused,
    Completed,
    Cancelled,
    Failed,
}

struct Frame {
    stage: &'static str,
    delay_ms: u64,
    components: Vec<Value>,
}

fn report_frames(lang: Language, fail: bool) -> VecDeque<Frame> {
    // In 100 million yuan, the unit Chinese reports use.
    let quarters = [8.0, 10.0, 12.8];
    let money = |value: f64| match lang {
        Language::En => format!("CNY {:.2}B", value / 10.0),
        Language::Zh => format!("{value:.1} 亿元"),
    };
    let metrics = [
        (
            "revenue",
            lang.pick("Revenue", "营业收入"),
            money(quarters[2]),
        ),
        (
            "profit",
            lang.pick("Net profit", "净利润"),
            lang.pick("CNY 192M", "1.92 亿元").into(),
        ),
        (
            "margin",
            lang.pick("Gross margin", "毛利率"),
            "42.5%".into(),
        ),
    ];
    let children = ["title", "metrics", "q1", "q2", "q3", "analysis", "note"];
    let mut initial = vec![
        json!({"id":"root","component":"Column","children":children}),
        json!({"id":"title","component":"Text","text":lang.pick(
            "**Xinglan Tech · 2026 Q3** Simulated report",
            "**星澜科技 · 2026 Q3**　模拟财报",
        )}),
        json!({"id":"metrics","component":"Row","children":metrics.each_ref().map(|m| m.0)}),
    ];
    let mut frames = VecDeque::new();
    for (id, label, value) in metrics {
        let mut tile = json!({"id":id,"component":"MetricTile","label":label});
        initial.push(tile.clone());
        tile["valueText"] = json!(value);
        frames.push_back(Frame {
            stage: lang.pick("Filling in key figures", "填入关键指标"),
            delay_ms: 750,
            components: vec![tile],
        });
    }
    // updateComponents replaces IDs but never removes them. Reset every slot on replay
    // so the previous report stays committed without leaking into the new preview.
    for id in &children[2..] {
        initial.push(json!({"id":id,"component":"Column","children":[]}));
    }
    frames.push_front(Frame {
        stage: lang.pick("Laying out the report", "搭建报告框架"),
        delay_ms: 850,
        components: initial,
    });
    for (i, value) in quarters.into_iter().enumerate() {
        let quarter = i + 1;
        frames.push_back(Frame {
            stage: lang.pick("Drawing quarterly revenue", "绘制季度营收趋势"),
            delay_ms: 650,
            components: vec![json!({
                "id":format!("q{quarter}"),"component":"Progress",
                "label":format!("Q{quarter} {}{}", lang.pick("revenue ", "营收　"), money(value)),
                "fraction":value / quarters[2],
            })],
        });
    }
    let mut text = String::new();
    let phrases: &[&str] = lang.pick(
        &[
            "Q3 revenue ",
            "grew 28% ",
            "quarter on quarter, ",
            "3 points faster ",
            "than the quarter before. ",
            "Every CNY 100 ",
            "of revenue ",
            "brought in about ",
            "CNY 15 ",
            "of net profit. ",
            "Next quarter, ",
            "watch whether ",
            "revenue growth ",
            "can last.",
        ],
        &[
            "第三季度",
            "营收",
            "环比",
            "增长 28%，",
            "增速",
            "较上季度",
            "提高了",
            " 3 个百分点。",
            "每 100 元",
            "收入",
            "带来约",
            " 15 元",
            "净利润。",
            "下一季度",
            "可关注",
            "收入增长",
            "能否持续。",
        ],
    );
    for phrase in phrases {
        text.push_str(phrase);
        frames.push_back(Frame {
            stage: lang.pick("Writing the interpretation", "生成经营解读"),
            delay_ms: 200,
            components: vec![json!({"id":"analysis","component":"Narrative","text":text})],
        });
    }
    let mut final_components = vec![json!({
        "id":"note","component":"Text","variant":"caption",
        "text":lang.pick(
            "For demonstration only. The company and all figures are fictional.",
            "仅供演示，所有公司与数据均为虚构。",
        ),
    })];
    if fail {
        // A real unresolved forward reference must fail the final integrity check.
        let mut incomplete = children.to_vec();
        incomplete.push("missing");
        final_components.push(json!({"id":"root","component":"Column","children":incomplete}));
    }
    frames.push_back(Frame {
        stage: lang.pick("Checking the whole report", "校验完整报告"),
        delay_ms: 800,
        components: final_components,
    });
    frames
}

pub struct Playback {
    lang: Language,
    validator: SurfaceValidator,
    stream: Option<StreamingSurfaceSession>,
    frames: VecDeque<Frame>,
    frame_count: usize,
    phase: Phase,
    simulate_failure: bool,
    stage: &'static str,
    delay_ms: u64,
}

impl Playback {
    pub fn new(lang: Language) -> Self {
        let mut catalogs = CatalogRegistry::new();
        catalogs.insert(standard_catalog_definition().clone());
        let mut playback = Self {
            lang,
            validator: SurfaceValidator::new(
                catalogs,
                ValidationConfig::strict(),
                AdmissionPolicy::host_bound_genui(),
            ),
            stream: None,
            frames: VecDeque::new(),
            frame_count: 0,
            phase: Phase::Running,
            simulate_failure: false,
            stage: "",
            delay_ms: 0,
        };
        playback.restart(false);
        playback
    }

    pub fn restart(&mut self, fail: bool) {
        self.simulate_failure = fail;
        self.stream = Some(StreamingSurfaceSession::new(&self.validator, REPORT));
        self.frames = report_frames(self.lang, fail);
        self.frame_count = self.frames.len();
        self.phase = Phase::Running;
        self.tick();
    }

    pub fn tick(&mut self) {
        if self.phase != Phase::Running {
            return;
        }
        if let Err(errors) = self.advance() {
            eprintln!("Report validation failed: {errors:?}");
            self.phase = Phase::Failed;
            self.stage = self
                .lang
                .pick("The report failed its check", "报告未通过校验");
        }
    }

    fn advance(&mut self) -> Result<(), Vec<CoreError>> {
        let mut stream = self.stream.take().expect("running playback has a session");
        let first = self.frames.len() == self.frame_count;
        if let Some(frame) = self.frames.pop_front() {
            let message = if first && !self.validator.has_surface(REPORT) {
                json!({"version":PROTOCOL_VERSION,"createSurface":{
                    "surfaceId":REPORT,"catalogId":STANDARD_CATALOG_ID,"components":frame.components,
                }})
            } else {
                json!({"version":PROTOCOL_VERSION,"updateComponents":{
                    "surfaceId":REPORT,"components":frame.components,
                }})
            };
            stream.push_message(&message)?;
            self.stream = Some(stream);
            self.stage = frame.stage;
            self.delay_ms = frame.delay_ms;
        } else {
            stream.finish(&mut self.validator)?;
            self.phase = Phase::Completed;
            self.stage = self.lang.pick("Report committed", "报告已提交");
        }
        Ok(())
    }

    pub fn toggle_pause(&mut self) {
        self.phase = match self.phase {
            Phase::Running => Phase::Paused,
            Phase::Paused => Phase::Running,
            other => other,
        };
    }

    pub fn cancel(&mut self) {
        if self.stream.take().is_some() {
            self.phase = Phase::Cancelled;
            self.stage = self.lang.pick("Generation cancelled", "已取消生成");
        }
    }

    pub fn surface(&self) -> Option<Value> {
        let state = match &self.stream {
            Some(stream) => stream.preview(),
            None => self.validator.surface(REPORT),
        };
        state.map(snapshot)
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn simulating_failure(&self) -> bool {
        self.simulate_failure && self.stream.is_some()
    }

    pub fn rev(&self) -> u64 {
        self.validator.last_rev()
    }

    pub fn progress(&self) -> f32 {
        let sent = self.frame_count - self.frames.len();
        let committed = usize::from(self.phase == Phase::Completed);
        (sent + committed) as f32 / (self.frame_count + 1) as f32
    }

    pub fn stage(&self) -> &str {
        self.stage
    }

    pub fn delay_ms(&self) -> u64 {
        self.delay_ms
    }
}

pub(crate) fn snapshot(state: &SurfaceState) -> Value {
    let components: Vec<_> = state
        .components
        .values()
        .map(|entry| &entry.component.raw)
        .collect();
    json!({"version":PROTOCOL_VERSION,"createSurface":{
        "surfaceId":state.surface_id,"catalogId":state.default_catalog_id,
        "components":components,"dataModel":state.data_model.root(),
    }})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(playback: &mut Playback) {
        for _ in 0..=playback.frame_count {
            playback.tick();
        }
    }

    #[test]
    fn report_previews_pause_and_commit_once_per_replay() {
        let mut playback = Playback::new(Language::En);
        let initial = playback.surface().unwrap();
        playback.toggle_pause();
        playback.tick();
        assert_eq!(playback.surface().unwrap(), initial);
        playback.toggle_pause();
        playback.tick();
        assert_ne!(playback.surface().unwrap(), initial);
        assert_eq!(playback.rev(), 0);
        run(&mut playback);
        assert_eq!((playback.phase(), playback.rev()), (Phase::Completed, 1));
        playback.restart(false);
        assert_eq!(playback.surface().unwrap(), initial);
        run(&mut playback);
        assert_eq!((playback.phase(), playback.rev()), (Phase::Completed, 2));
    }

    #[test]
    fn cancellation_and_rejected_finish_restore_the_committed_report() {
        let mut playback = Playback::new(Language::En);
        run(&mut playback);
        let committed = playback.surface().unwrap();
        playback.restart(false);
        playback.cancel();
        assert_eq!(playback.phase(), Phase::Cancelled);
        assert_eq!(playback.surface().unwrap(), committed);
        playback.restart(true);
        run(&mut playback);
        assert_eq!((playback.phase(), playback.rev()), (Phase::Failed, 1));
        assert_eq!(playback.surface().unwrap(), committed);
    }
}
