# Streaming a quarterly report in NSH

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

## How it works

- [playback.rs](src/playback.rs) supplies complete A2UI v1.0 messages on a deterministic schedule.
  It uses the standard catalog and the Host-bound data policy. The first run creates the
  surface. Later runs reset its component slots through `updateComponents`.
- [StreamingSurfaceSession](../../crates/gen-ui-core/src/validation/streaming.rs) accepts
  `createSurface` and `updateComponents` for one surface. Each push validates the message.
  Forward references hold back the next preview until the tree is complete. Finishing
  commits one revision against the unchanged validator. Dropping the session cancels it.
  A stream is limited to 1,024 messages or the policy's smaller limit.
- [The desktop window](src/lib.rs) feeds each validated snapshot into `gen_ui_surface`
  under a separate preview item key. Previews and committed reports live in memory.
  Each message refreshes the snapshot. The example does not decode partial JSON,
  call a model, persist reports or implement per-token rendering.

## Check the demo

With NSH 0.10.1 installed, run these from this directory.

```sh
nsh check
nsh test
```

The Rust tests exercise successful and rejected streams. The NSH test uses a
manual clock to check rendered text, controls and version changes.
