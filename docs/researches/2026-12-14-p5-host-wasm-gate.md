# P5 Host Engine & WASM Gate Verification Record (`gen-ui-host` + `packages/host`)

- **Date**: 2026-12-14
- **Tracking**: `aimpact-inc/gen-ui#65` (parent `aimpact-inc/gen-ui#61`, ADR `docs/adr/ADR-0001-rust-core-and-native-nsh-renderer.md`)
- **Upstream A2UI baseline**: `a2ui@5086aa3` + `bazi@063e941` + P0 cross-language vector suite (`conformance/vectors/`, 73 vectors)
- **Toolchain measured**: `rustc 1.100.1`, `cargo 1.102.0`, `wasm-bindgen 0.2.130`, `wasm-opt 134`, `node v24.18.0`, `bun 1.4.5`, `workerd 1.20261207.1` (macOS arm64)
- **Build & gate scripts**: `npm run build:host:wasm`, `scripts/bundle-host-release.mjs`, `tests/p1-wasm-gate/run-wasm-gate.mjs`

## 1. Decision Summary

**PASS — Rust/WASM (`crates/gen-ui-host` + `crates/gen-ui-wasm` + `packages/host`) is now the sole public `@aimpact-inc/gen-ui-host` authority across Node 24, Bun 1.4.5, and real Cloudflare `workerd`.**

All Host admission, D3 Host-binding profile, `markdown-subset` text parser, presentation policies & `TurnQuotaTracker`, upgrade projection (`UpgradeRequired`), citations, `filter_empty_container`, revisioned `HostSurfaceItem` (`create`/`edit`/`retryBlock`/`record`/`restore`), and generic `NumberComparator` semantics execute in `#![forbid(unsafe_code)]` Rust:

- **Combined `gen_ui_wasm_bg.wasm` (`gen-ui-core` + `gen-ui-host`, `wasm-opt -Oz --strip-debug`)**: **1,199,208 B (1,171.1 KiB / 1.14 MiB)** uncompressed, **454,638 B (444.0 KiB)** gzip, **348,046 B (339.9 KiB)** brotli.
- **Standalone Worker bundle (`prod-worker.mjs` + `.wasm`)**: **1,210,459 B (1,182.1 KiB / 1.15 MiB)** uncompressed (**38.5%** of Cloudflare Workers 3 MiB Free limit, **11.5%** of 10 MiB Paid limit), **457,338 B (446.6 KiB)** gzip, **350,311 B (342.1 KiB)** brotli.
- **Published `@aimpact-inc/gen-ui-host` tarball (`npm pack`, shipping dual `index.mjs` + `workerd.mjs` + shared `host-core.mjs` + `gen_ui_wasm_bg.wasm` + pure-ES2023 `types/*.d.ts` + `catalogs/standard/catalog.json`)**: **497,740 B (486.1 KiB)** compressed (**1,469,652 B** unpacked).
- **Cross-runtime parity**: 100% pass and bit-for-bit identical `ParityFingerprint` across Node, Bun, and real `workerd` on all suites:
  - Host admission + upstream conformance + hostless/testkit + differential + P0 vectors: **279/279** (Node & Bun), **244/244** (`workerd`, Node === Bun === `workerd`).
  - Host report + presentation + upgrade + 91 ported `byok-sdk` `NumberComparator` goldens + moved S0 gates: **118/118** (Node, Bun, `workerd`, Node === Bun === `workerd`).
  - S0 Host gates: **4/4** (Node, Bun, `workerd`, Node === Bun === `workerd`).
  - P1 WASM gate (73 P0 vectors + 200-component large surface): **73/73** (Node, Bun, `workerd`, `fnv1a64:c6eb7f848ff0aae0`).

## 2. Bundle & Tarball Size Breakdown

| Artifact | Uncompressed | Gzip (level 9) | Brotli (quality 11) |
| :--- | ---: | ---: | ---: |
| `gen_ui_wasm_bg.wasm` (raw `wasm-bindgen`, with debug info) | 2,801,762 B (2,736.1 KiB) | — | — |
| `gen_ui_wasm_bg.wasm` (`wasm-opt -Oz --strip-debug`) | **1,199,208 B (1,171.1 KiB)** | 454,638 B (444.0 KiB) | 348,046 B (339.9 KiB) |
| `prod-worker.mjs` (P1 gate Worker glue, minified) | 11,251 B (11.0 KiB) | — | 2,436 B (2.4 KiB) |
| **Standalone Worker Bundle (`prod-worker.mjs` + `.wasm`)** | **1,210,459 B (1,182.1 KiB)** | **457,338 B (446.6 KiB)** | **350,311 B (342.1 KiB)** |
| Staged `@aimpact-inc/gen-ui-host` JS (`host-core.mjs` + `workerd.mjs` + `index.mjs`) | 174,256 B (170.2 KiB) | — | — |
| Packed `@aimpact-inc/gen-ui-host@0.2.0.tgz` (full npm tarball) | 1,469,652 B unpacked | **497,740 B (486.1 KiB) `.tgz`** | — |

## 3. Latency Measurements (`tests/p1-wasm-gate/run-wasm-gate.mjs`)

| Metric | Node (`v24.18.0`) | Bun (`1.4.5`) | Real `workerd` (`1.20261207.1`) |
| :--- | ---: | ---: | ---: |
| Cold-start + first validation | **9.781 ms** | **19.812 ms** | **12 ms** |
| Warm interactive validation (median / p95) | 0.291 ms / 0.395 ms | 0.233 ms / 0.288 ms | <1 ms (`0` / `1` ms) |
| Large 200-component `default_a2ui` (median / p95) | **3.423 ms** / 4.752 ms | **2.731 ms** / 5.822 ms | **3 ms** / 5 ms |
| Large 200-component `excelrs_strict` (median / p95) | **3.748 ms** / 4.440 ms | **3.143 ms** / 4.215 ms | **4 ms** / 5 ms |
| Dynamic codegen (`eval` / `new Function`) | N/A | N/A | **Verified blocked** |

## 4. `gen-ui-host` Dependency Audit & Modular `report` Feature

`crates/gen-ui-host` enforces `#![forbid(unsafe_code)]` and gates the entire report layer (`HostSurfaceItem`, `NumberComparator`, citations, `filter_empty_container`, `HostItemRecord` v1) behind `default = ["report"]` (`report = []`), so non-report consumers compile cleanly with `--no-default-features` (`cargo test -p gen-ui-host --no-default-features`: 5/5 passed; `cargo clippy -p gen-ui-host --no-default-features --all-targets -- -D warnings`: 0 warnings).

```text
gen-ui-host v0.2.0
├── gen-ui-core v0.2.0
│   ├── regex-lite v0.1.9
│   ├── serde v1.0.230
│   ├── serde_json v1.0.157 (preserve_order -> indexmap v2.15.0)
│   └── unicode-ident v1.0.27
├── regex-lite v0.1.9
├── serde v1.0.230 (*)
└── serde_json v1.0.157 (*)
```

Zero `nsh_*`, zero full `regex` / `regex-automata`, zero `schemars`, zero `wasm-bindgen` / `js-sys` / `web-sys` / DOM dependencies.

## 5. Legacy QuickJS Boundary Handoff to P6 (`#66`)

Retired and deleted in this PR (14 files):
- `src/host/report/**` (7 files), `src/host/presentation/**` (4 files), `src/host/upgrade/**` (3 files), plus their re-exports in `src/host/index.ts`.

Remaining internal QuickJS-only legacy files (NOT exported by `package.json` `./host`, retained strictly for legacy `src/renderer/**`, `tests/renderer/**`, `tests/s0/nsh/**`, `tests/catalogs/standard/nsh/**`, `spike/host/**`, and root `cargo package` self-containment until P6 `#66` removes the legacy TS renderer):
- `src/host/admission/{catalog-registry,common-types,index,pointer,schema-interpreter,topology,types,uax31,v1-validator}.ts`
- `src/host/profile/{admit,bindings,channel,index,registration,text,types}.ts`
- `src/host/hostless.ts`, `src/host/index.ts`
- `testkit/registration.ts` (Host/workerd registration testkit suites use `checkCatalogRegistration` / `assertCatalogRegistration` exported directly from `packages/host/src/api.ts`)
