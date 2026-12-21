# Streaming a quarterly report in NSH

## Offline playback

Run this from the repository root with a Rust toolchain and the native NSH desktop
build dependencies for your platform. Cargo downloads dependencies on the first build.

```sh
cargo run --manifest-path examples/streaming/Cargo.toml
```

The app starts automatically. In about ten seconds, three metrics fill in, bars
compare quarterly revenue relative to the highest quarter, and the interpretation
appears phrase by phrase. All companies and figures are fictional. The report is
read-only. No API key, network service or workbook is involved.

| Control | What to observe |
| --- | --- |
| 暂停 / 继续 | Hold the current preview, then resume from the same step. |
| 重新播放 | Start another run after a completed, failed or cancelled attempt. The committed version stays unchanged until validation succeeds. |
| 取消 | Discard the draft and show the last successful report, or the empty state on the first run. |
| 模拟校验失败 | Start a run whose final layout references a missing component. The core rejects it and the previous version survives. |

## Live model

Install Pi CLI and configure a provider with tool-call streaming. The demo uses
Pi's JSONL events and its own [read-only tool](ui-present.ts). Pi supplies the
extension's TypeScript dependencies. Run `pi --list-models` to choose a model.
The following example was tested with Pi 1.10.0 on macOS.

```sh
GEN_UI_MODEL=zai/glm-5.3-flash cargo run --manifest-path examples/streaming/Cargo.toml
```

Click **实时生成** to start one model request. This sends a [fictional report
prompt](src/report-prompt.txt) and a layout to your configured provider and can
consume quota. Pi handles authentication. The app requests thinking off, disables
built-in tools and MCP for this invocation and exposes only `ui_present`. No
workbook or project contents are needed. The numbers are examples supplied to
the model. Treat its interpretation as unverified generated text.

Watch the fragment counter change before the first report section appears.
While the status reads **接收工具参数**, the app is still collecting JSON for the
single call. A provider that buffers tool arguments may deliver everything at
once. The completion label distinguishes this from an early preview. The app
does not introduce playback delays or switch to simulated data on error.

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
  Each live frame coalesces available messages into a snapshot. A narrative
  appears when its containing A2UI message closes. There is no per-token
  text rendering or persistence.

## Check the demo

With NSH 0.10.1 installed, run these from this directory with `GEN_UI_MODEL`
unset. The automated suite makes no model calls.

```sh
nsh check
nsh test
```

The Rust tests exercise successful and rejected streams. The NSH test uses a
manual clock to check rendered text, controls and version changes.
