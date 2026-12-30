use std::collections::VecDeque;

use gen_ui_core::{
    AdmissionPolicy, CatalogRegistry, CoreError, PROTOCOL_VERSION, StreamingSurfaceSession,
    SurfaceState, SurfaceValidator, ValidationConfig,
};
use gen_ui_nsh::{STANDARD_CATALOG_ID, standard_catalog_definition};
use serde_json::{Value, json};

use crate::language::Language;

const REPORT: &str = "report";
/// How long the interpretation takes to write, in either language.
const WRITING_MS: u64 = 3000;
/// Between a bar that appears empty and the update that fills it.
const BAR_FILL_MS: u64 = 50;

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
    /// The message brings a value or a section the reader has not seen, rather than more text.
    new_block: bool,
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
            new_block: true,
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
        new_block: false,
        components: initial,
    });
    for (i, value) in quarters.into_iter().enumerate() {
        let quarter = i + 1;
        for (fraction, delay_ms) in [(0.0, BAR_FILL_MS), (value / quarters[2], 600)] {
            frames.push_back(Frame {
                stage: lang.pick("Drawing quarterly revenue", "绘制季度营收趋势"),
                delay_ms,
                new_block: true,
                components: vec![json!({
                    "id":format!("q{quarter}"),"component":"Progress",
                    "label":format!("Q{quarter} {}{}", lang.pick("revenue ", "营收　"), money(value)),
                    "fraction":fraction,
                })],
            });
        }
    }
    let interpretation = lang.pick(
        "Q3 revenue grew 28% quarter on quarter, 3 points faster than the quarter before. \
         Every CNY 100 of revenue brought in about CNY 15 of net profit. \
         Next quarter, watch whether revenue growth can last.",
        "第三季度营收环比增长 28%，增速较上季度提高了 3 个百分点。\
         每 100 元收入带来约 15 元净利润。下一季度可关注收入增长能否持续。",
    );
    // A word at a time never moves a half-written word to the next line; Chinese breaks anywhere.
    let ends: Vec<usize> = match lang {
        Language::En => interpretation
            .split_inclusive(' ')
            .scan(0, |end, word| {
                *end += word.len();
                Some(*end)
            })
            .collect(),
        Language::Zh => interpretation
            .char_indices()
            .map(|(start, c)| start + c.len_utf8())
            .collect(),
    };
    let delay_ms = WRITING_MS / ends.len() as u64;
    for (i, end) in ends.into_iter().enumerate() {
        frames.push_back(Frame {
            stage: lang.pick("Writing the interpretation", "生成经营解读"),
            delay_ms,
            new_block: i == 0,
            components: vec![
                json!({"id":"analysis","component":"Narrative","text":interpretation[..end]}),
            ],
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
        new_block: true,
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
    total_ms: u64,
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
            total_ms: 0,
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
        self.total_ms = self.remaining_ms();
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

    /// The share of the scheduled time that the delivered messages take. It reaches the end with
    /// the commit.
    pub fn progress(&self) -> f32 {
        let pending = match self.phase {
            Phase::Completed => 0,
            _ => self.remaining_ms() + self.delay_ms,
        };
        1.0 - pending as f32 / self.total_ms as f32
    }

    fn remaining_ms(&self) -> u64 {
        self.frames.iter().map(|frame| frame.delay_ms).sum()
    }

    /// Whether the next message brings a new block, which the window eases in.
    pub fn brings_new_block(&self) -> bool {
        self.phase == Phase::Running && self.frames.front().is_some_and(|f| f.new_block)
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
