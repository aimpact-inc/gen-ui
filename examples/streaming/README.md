# Streaming a quarterly report in NSH

## Offline playback

Run this from the repository root with a Rust toolchain and the native NSH desktop
build dependencies for your platform. Cargo downloads dependencies on the first build.

```sh
cargo run --manifest-path examples/streaming/Cargo.toml
```

The app starts automatically. In about nine seconds, three metrics fill in, bars
grow to compare quarterly revenue relative to the highest quarter, and the interpretation
is written word by word, or character by character in Chinese. All companies and figures are fictional. The report is
read-only. No API key, network service or workbook is involved.

The playback is in Chinese on a device set to Chinese and in English on any other.
In the browser, `?lang=en` or `?lang=zh` in the address chooses. The live model below
is in Chinese only.

| Control | What to observe |
| --- | --- |
| Pause / Resume (暂停 / 继续) | Hold the current preview, then resume from the same step. |
| Replay (重新播放) | Start another run after a completed, failed or cancelled attempt. The committed version stays unchanged until validation succeeds. |
| Cancel (取消) | Discard the draft and show the last successful report, or the empty state on the first run. |
| Simulate a failed check (模拟校验失败) | Start a run whose final layout references a missing component. The core rejects it and the previous version survives. |

## Live model

Install Pi CLI and configure a provider with tool-call streaming. The demo uses
Pi's JSONL events and its own [read-only tool](ui-present.ts). Pi supplies the
extension's TypeScript dependencies. Run `pi --list-models` to choose a model.
The native checks use Pi 1.10.0 on macOS. Choose either model below.

```sh
GEN_UI_MODEL=zai/glm-5.4 cargo run --manifest-path examples/streaming/Cargo.toml
GEN_UI_MODEL=zai/glm-5.3-flash cargo run --manifest-path examples/streaming/Cargo.toml
```

Click **实时生成** to start one model request. This sends a [fictional report
prompt](src/report-prompt.txt) and a layout to your configured provider and can
consume quota. Pi handles authentication. The app requests thinking off, disables
built-in tools and MCP for this invocation and exposes only `ui_present`. No
workbook or project contents are needed. The numbers are examples supplied to
the model. Treat its interpretation as unverified generated text.

Watch the fragment counter change before the first report section appears.
When **正在生成经营解读** appears, watch **季度要点** turn bold and the
three list items appear as the model writes them. The count tracks Unicode
scalar values in the decoded Markdown source, including formatting markers.
The visible text can be shorter. One frame can show several fragments and
there is no artificial typing delay. On error, live mode stays in live mode.

**取消** stops the child process and restores the last committed report. The same
rollback applies to invalid messages, a 120-second timeout and provider failures.
The previous report stays in memory only while the window is open. On replay,
the first message must match the requested reset of every slot. A partial
reset is rejected before it can show new labels next to old analysis.

### Check a live run

Use the terminal output from the command above. Times are monotonic milliseconds
from starting the request. `first_delta_ms` and `tool_end_ms` are measured by the
Pi output reader. `preview_frame_ms` marks the frame after NSH receives its first
validated preview. It is a frame marker, not a measurement of display hardware.
Check that content appears while the version still reads **尚未提交**, then
confirm `preview_before_end=true` and a single increment of `rev`. Cancel a
second request and verify that v1 and the original content return.

For repeatable native checks, run these commands from `examples/streaming`.
Each starts one real request. Before the JSON closing quote, the driver reads
the title's resolved font weight and counts native bullet markers in the
summary twice. It then checks that the committed document still has a bold
title, three bullets and the observed text. This fixture uses asterisks only
as emphasis delimiters. The driver rejects any sampled preview containing
one. The current run writes `target/narrative-{growing,final}.png` after both
style samples so screenshot capture cannot delay the second measurement.

```sh
GEN_UI_MODEL=zai/glm-5.3-flash node check-live-markdown.mjs
GEN_UI_MODEL=zai/glm-5.4 node check-live-markdown.mjs
```

The runner compares both `preview_style_ms` observations with
`narrative_close_ms`, the reader timestamp of the fragment containing the
unescaped closing quote. The test starts timing before the button press,
so its elapsed times include dispatch to the app. Both style samples must
precede the quote. `tool_end_ms` measures the end of the entire call.
`identity_pending_at_text=true` means the body started before at least one of
`surfaceId`, `id` or `component` arrived. A provider that buffers all arguments
until completion cannot provide a live preview.

## How it works

- [playback.rs](src/playback.rs) supplies complete A2UI v1.0 messages on a deterministic schedule.
  It uses the standard catalog and the Host-bound data policy. The first run creates the
  surface. Later runs reset its component slots through `updateComponents`.
- [pi.rs](src/pi.rs) reads one tool call on a worker thread. [arguments.rs](src/arguments.rs)
  accepts one JSON object containing a nonempty `messages` array. It emits each
  closed message immediately and rejects duplicate keys, invalid framing, input
  over 1 MiB or discrepancies with the final arguments. [live.rs](src/live.rs)
  restricts the model to seven read-only component types and 32 messages. It
  commits after the assistant message, tool result, settled event and process
  exit confirm success.
- [StreamingSurfaceSession](../../crates/gen-ui-core/src/validation/streaming.rs) accepts
  `createSurface` and `updateComponents` for one surface. Each push validates the message.
  Forward references hold back the next preview until the tree is complete. Finishing
  commits one revision against the unchanged validator. Dropping the session cancels it.
  A stream is limited to 1,024 messages or the policy's smaller limit.
- [The desktop window](src/lib.rs) feeds each validated snapshot into `gen_ui_surface`
  under a separate preview item key. Previews and committed reports live in memory.
  Each live frame coalesces available messages into a snapshot. The surface updates the
  mounted components, so text grows in place. `reveal` eases a new block in with
  `animate_layout`. A message that only adds text has no animation.
- The first message mounts a Narrative with id `summary`. Before starting Pi,
  the host finds its unique update in the [report template](src/report-updates.json).
  The same template supplies the prompt and the ordered message and component
  positions for the preview. JSON object keys may arrive in any order. The
  two arrays must retain their sequence. Only the bound text field can update
  that mounted slot. Text received before identity confirmation is provisional.
  A conflicting or missing identity rejects the request and clears the draft.
  The decoder holds incomplete escapes and surrogate pairs.
- The transient `NarrativePreview` binding reparses the current prefix with
  the same [Markdown subset](../../crates/gen-ui-core/src/text.rs) used for
  committed content. Only the targeted Narrative's TextView receives the
  changing document. The preview withholds unresolved emphasis markers while
  showing the words inside. Literal punctuation at the end of a fragment can
  wait for the next character. Final rendering parses the unmodified source,
  including intentionally unmatched markup. Rejected markup leaves the
  draft body empty. Drafts cannot activate links,
  images or HTML, and citations appear only from the admitted component.
  Cancellation and errors discard the draft.

## Check the demo

With NSH 0.12.0 installed, run these from this directory with `GEN_UI_MODEL`
unset. The automated suite makes no model calls.

```sh
nsh check
nsh test
```

The Rust tests exercise successful and rejected streams. The NSH test uses a
manual clock to check rendered text, controls and version changes.
