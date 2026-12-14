---
schemaVersion: archcontext.adr/v1
title: "Rust single-authority A2UI v1.0 core, native NSH renderer, and WASM Host"
decidedAt: 2026-12-14
appliesTo:
  - gen-ui-core
  - gen-ui-host
  - gen-ui-nsh
  - gen-ui-wasm
---

# ADR-0001: Rust Single-Authority A2UI v1.0 Core, Native NSH Renderer, and WASM Host

Tracking issues: [aimpact-inc/gen-ui#61](https://github.com/aimpact-inc/gen-ui/issues/61) (P0 `#62`, P1 `#63`, P2-P3 `#64`, P5 `#65`, P6 `#66`) · Parallel visual track: [aimpact-inc/nsh-design#11](https://github.com/aimpact-inc/nsh-design/issues/11) · Consumers: [Ancienttwo/excelrs#148](https://github.com/Ancienttwo/excelrs/issues/148), [aimpact-inc/byok-sdk#3224](https://github.com/aimpact-inc/byok-sdk/issues/3224), [aimpact-inc/fin-ui#87](https://github.com/aimpact-inc/fin-ui/issues/87), [aimpact-inc/nsh-dev-ui#10](https://github.com/aimpact-inc/nsh-dev-ui/issues/10).

## Context

`gen-ui` currently implements A2UI v1.0 protocol parsing, validation, Data Model bindings, Host admission, and the NSH standard catalog in TypeScript (`nsh-gen-ui` `0.2.0`, `@aimpact-inc/gen-ui-host` `0.1.2`). A second real consumer, `Ancienttwo/excelrs`, enforces a hard Zero-QuickJS constraint on Desktop and Web (`wasm32`) and has already implemented 14 standard + D-G2 form components in Rust (`crates/excelrs-actor/src/surface.rs`, `crates/excelrs-nsh/src/chrome/actor_surface.rs`).

Differential testing against `@aimpact-inc/gen-ui-host@0.1.2` showed active semantic drift between the TypeScript and Rust implementations:

- Duplicate child references within one parent and shared children across two parents are accepted by the TS validator and rejected by `excelrs`.
- Forward references completed by a later message in a batch are rejected by single-message TS validation and accepted by `excelrs` batch validation.
- `@path` on input controls is implemented as a flat field name in `excelrs` rather than standard A2UI v1.0 Data Model two-way binding.

Sharing `catalog.json` vocabulary checks does not prevent protocol semantics from diverging. Maintaining parallel TS and Rust engines doubles validation, conformance, and domain-catalog maintenance.

## Decisions

### D1. Five-Layer Ecosystem Ownership (Single Authority per Capability)

One repository may expose both Rust and TSX faces, while every concrete capability has exactly one authoring authority:

| Layer / Role | Capability | Sole Authority | Language Strategy |
|---|---|---|---|
| L1 Native infrastructure | Input, focus, gestures, accessibility, base headless primitives | `nsh-core`, `nsh-base` | Rust |
| L2 Visual system | Design tokens, theme presets, icons, typography, generic visual controls | `nsh-design` ([aimpact-inc/nsh-design#11](https://github.com/aimpact-inc/nsh-design/issues/11)) | Rust-first + TSX API |
| L2 Domain primitives | Finance calculations, charts, domain cards, snapshot spec | `fin-ui` ([aimpact-inc/fin-ui#87](https://github.com/aimpact-inc/fin-ui/issues/87)) | Rust-first |
| UI-free protocol core | A2UI v1.0 wire types, validation, topology, Data Model, expressions, `visibleWhen`, `ReaderState` | `gen-ui-core` | Rust |
| UI-free Host governance | `AdmissionPolicy`, `com_aimpact_genui` Host binding, presentation quotas, upgrade projection, report semantics | `gen-ui-host` -> `gen-ui-wasm` | Rust + WASM (`@aimpact-inc/gen-ui-host`) |
| L3 Generative UI renderer | Native surface rendering, standard catalog, `CatalogRegistry`, external `ReaderStateStore`, TSX interop | `gen-ui-nsh` | Rust + thin TSX wrapper (`nsh-gen-ui`) |
| L3 Domain catalogs | Domain catalog registration (`fin-ui/catalog`, `dev-ui/catalog`, future `bazi-ui/catalog`) | Each domain repository | Rust or TSX leaf |
| L4 Developer & business UI | 111 developer/agent/workflow/whiteboard components and templates | `nsh-dev-ui` ([aimpact-inc/nsh-dev-ui#10](https://github.com/aimpact-inc/nsh-dev-ui/issues/10)) | TSX-first |
| L5 Applications | Brand, auth, storage, Host transport, model tools, product policy | `excelrs`, `byok-sdk`, AstroZi, external apps | Rust or TSX |

### D2. Four-Crate Workspace Layout and Dependency Boundaries

`aimpact-inc/gen-ui` adopts a four-crate Rust workspace with thin JS/TS adapters while preserving root `nsh-gen-ui` compatibility for `nsh add nsh-gen-ui` and `nsh add github:aimpact-inc/gen-ui`:

```text
gen-ui/
├── crates/
│   ├── gen-ui-core/    # protocol, validation, topology, data_model, binding, expressions, visibility, reader_state
│   ├── gen-ui-host/    # admission, host_binding, presentation, report, upgrade
│   ├── gen-ui-nsh/     # surface, standard_catalog, registry, tsx_interop
│   └── gen-ui-wasm/    # wasm-bindgen exports for Node, Bun, Cloudflare Workers (workerd)
├── packages/
│   ├── host/           # @aimpact-inc/gen-ui-host npm adapter + declarations
│   └── nsh/            # thin TSX wrapper & controller helpers
├── catalogs/standard/catalog.json
└── conformance/        # upstream A2UI conformance + cross-language semantic vectors
```

Dependency rules:
- `gen-ui-core` depends only on lean pure-Rust libraries (no `nsh-*`, no JS/DOM, no heavy Unicode regex tables or runtime schema generators).
- `gen-ui-host` depends on `gen-ui-core` and has zero UI or NSH dependencies; report-only semantics stay cleanly isolated from generic admission so non-report consumers (`excelrs`) do not carry them.
- `gen-ui-nsh` depends on `gen-ui-core`, `nsh-core = "0.9"`, **`nsh-base = { version = "0.9", default-features = false }`** (minimal required features only), and **optional** `nsh-design` integration. `gen-ui-nsh` never depends on any application or domain catalog (`fin-ui`, `nsh-dev-ui`, `excelrs`, `byok-sdk`).
- `gen-ui-wasm` depends on `gen-ui-core` and `gen-ui-host`, never on `nsh-*`.

### D3. Protocol Authority Order and `AdmissionPolicy` Separation

Semantic questions resolve strictly in this authority order (lower layers may only add restrictions, never reinterpret upper-layer semantics):

1. A2UI v1.0 formal specification and JSON Schema (`a2ui@5086aa3`).
2. Upstream Core Blueprint and Conformance YAML (`a2ui_core.blueprint.md`, `core/*.yaml`).
3. `gen-ui` cross-catalog extension contract (`schemas/com_aimpact_genui.json`, `schemas/visible-when.json`).
4. Domain catalog contract (`catalog.json`).
5. Application `AdmissionPolicy`.

Specific rulings:
- **Two-stage validation**: per upstream `a2ui_core.blueprint.md` (L959–973), message processing permits deferred component references until the integrity check boundary verifies root presence, missing references, cycles, and reachability. Single-message snapshots and multi-message batches share one validator with explicit commit boundaries.
- **Standard `@path` two-way binding**: per `a2ui_protocol.md` (L986–1009), input controls bind to and update the local Data Model, creating missing paths. Applications that forbid model-supplied prefill or restrict writable paths enforce that via `AdmissionPolicy` without inventing a second binding grammar.
- **Product rules stay in `AdmissionPolicy`**: strict tree (`allow_shared_children: false`), component/depth/text ceilings, disabled component subsets, media/URL bans, and one-shot submit locks are configured by the host/application (`AdmissionPolicy`) and never hardcoded into `gen-ui-core`.

### D4. Pure Data-In / Events-Out `<GenUiSurface>` and External `ReaderState`

- `<GenUiSurface>` is pure data-in (`botId`, `itemKey`, committed `surface`, independent `projection` with `acceptedActions`, external `readerState` handle, style/appearance) and events-out (`onAction`, `onRetry`, `onDiagnostic`).
- Async Host `read`, stale-response discarding, and network/bridge transport remain in the application controller (Rust or TSX), never inside Rust renderer callbacks.
- `ReaderStateStore` lives outside any mounted `<GenUiSurface>` so tabs, filters (revalidated across `rev`), and `/ui` drafts (retained within a `rev`, reset on `rev` change) survive `List` virtualization unmount/remount. Because NSH 0.9 `#[class]` `Instance<C>` implements `Arg` rather than `JsValue`, the native component accepts an opaque store handle ID while `packages/nsh` exposes ergonomic TSX props and synchronous `#[module]` `visibleWhen` helpers (`selectVisibleIds`, `filterSelection`) for print and PDF export.

### D5. Optional `nsh-design` Convergence and Hybrid TSX Leaf Catalog Boundary

- **Optional design-system convergence**: `gen-ui-nsh` reuses `nsh-design`'s Rust visual primitives (D0–D2 controls) through an optional integration preserving PR `#58`'s standalone installability and host-owned styling overrides, instead of building a second generic design system inside `gen-ui-nsh`.
- **Hybrid catalog boundary**: Rust `CatalogRegistry` supports both native Rust domain catalogs (zero JS, e.g. `fin-ui` in `excelrs`) and hybrid TSX domain catalogs via NSH `Renderer<T>`. Version 1 TSX catalog interop is scoped strictly to **leaf domain components** (receiving resolved props snapshots and emitting actions via events) plus **component-level error fallback slots** (verified with `nsh-dev-ui` `CodeSample` and `byok-sdk`'s `DataView` fallback). Recursive `Rust -> TSX -> Rust` container trees and JS expression functions are excluded across FFI.

### D6. Non-Migration of `nsh-dev-ui` and Early WASM Verification

- `nsh-dev-ui` stays TSX-first; only evidence-backed canvas hotspots (`board.tsx`) may ever extract a targeted Rust widget.
- WASM feasibility is verified at `gen-ui-core` completion using real standard catalog, schema, topology, and form payloads against Node, Bun, and real `workerd` (measuring uncompressed Worker bundle size, brotli size, cold start, large-surface validation latency, and `excelrs` Web delta size). Each migrated authority deletes its superseded TS implementation in the same PR.

## Restrictions Placed on Downstream Consumers

| Restriction | Invariant Protected | How a Downstream Does the Same Job Within It |
|---|---|---|
| `<GenUiSurface>` does not accept an async Host `read` callback | Keeps Rust rendering pure, eliminates cross-FFI async cancellation races, and lets Rust-only and TSX apps share one renderer | Fetch committed revisions and discard stale responses in the app controller (TSX `resource()` or Rust host state), passing `surface` and `projection` as reactive inputs |
| TSX hybrid catalogs v1 support leaf components and fallback slots only (no recursive TSX containers or JS expression functions) | Avoids bidirectional `Rust <-> QuickJS` tree/signal entanglement over NSH's post-commit `Renderer<T>` placeholder model | Compose containers, tabs, filters, and expressions with the Rust standard catalog; put custom leaf visualizations in TSX or write full container catalogs in Rust |
| `gen-ui-nsh` depends on `nsh-base` with `default-features = false` and optional `nsh-design` | Prevents Cargo feature unification from bloating `excelrs` Web `.wasm` with editor/terminal crates and keeps `gen-ui` standalone-installable | Enable extra `nsh-base` features or `nsh-design` presets in the application or optional feature flag, never as mandatory `gen-ui-nsh` defaults |
| Applications may add `AdmissionPolicy` restrictions but may not fork A2UI protocol semantics | Guarantees one A2UI v1.0 wire/binding interpretation across Rust apps, TSX apps, and JS/WASM Hosts | Configure `AdmissionPolicy` (component allow-list, strict tree, bounds, write-path/prefill rules) and keep app-specific tools (`stage_show`, MCP resolvers) outside `gen-ui-core` |

## Retired Options

- **Parallel TS and Rust implementations ("let users choose")**: retired because active semantic drift already occurred between `gen-ui` TS and `excelrs` Rust, and parallel implementations double protocol, conformance, and catalog maintenance.
- **Promoting `excelrs/crates/excelrs-actor/src/surface.rs` directly as `gen-ui-core`**: retired because it hardcodes ExcelRS product policies (no prefill, one-shot lock, strict tree, 14-component cap) that contradict general A2UI v1.0 requirements.
- **Forcing every domain catalog to be written in Rust**: retired to preserve open-source TSX extensibility for ordinary leaf business cards while keeping Rust-only apps Zero-QuickJS.
