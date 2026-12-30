# Changelog

All notable changes to `gen-ui` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.0] - 2026-12-30

All publishable workspace crates, `nsh.json` and `packages/nsh/package.json` move to `0.10.0`
together. The API of `@aimpact-inc/gen-ui-host` does not change.

### Changed

- **Breaking:** `gen-ui-nsh` and `nsh-gen-ui` need NSH 0.12.
- `gen-ui-nsh`: a newer snapshot of the same surface and revision updates the mounted components
  in place. Before, each snapshot mounted the whole surface again. Growing text, a progress
  value, a tile value and a list of children change without a new mount, and components that did
  not change keep their focus, input and native state. A component whose other properties change
  is made again on its own, and one that panicked is tried again. The diagnostics of a component
  that did not change are not repeated for each snapshot.
- The streaming demo writes its interpretation word by word and eases new blocks in.
- `checkMissingValue` in the test kit asks for the texts of the value's view once, in place of one query per text on
  screen. A query takes longer in the NSH 0.12 test runner, and a large page could pass the 2 s limit of one call.

## [0.9.0] - 2026-12-28

This is a minor release because `GenUiSurfaceProps` has a new public field. All publishable
workspace crates, `nsh.json` and `packages/nsh/package.json` move to `0.9.0` together. The API of
`@aimpact-inc/gen-ui-host` does not change.

### Added

- `gen-ui-nsh`: `narrative_labels` prop on `gen_ui_surface()` (`NarrativeLabel`), and
  `narrativeLabels` on the TSX `<GenUiSurface>`. It gives one `Narrative` or `Callout` its own
  header in place of `aiInterpretation`, so an app can say what a passage is based on. A change
  of labels keeps the mounted surface.

### Changed

- **Breaking (Rust):** `GenUiSurfaceProps` has a new `narrative_labels` field, so a struct
  literal must set it. `gen_ui_surface()` callers do not change.

## [0.8.0] - 2026-12-23

All publishable workspace crates, `nsh.json` and `packages/nsh/package.json` move to `0.8.0`
together. The API of `@aimpact-inc/gen-ui-host` does not change.

### Changed

- **Breaking:** `gen-ui-nsh` and `nsh-gen-ui` need NSH 0.11.

## [0.7.1] - 2026-12-23

### Changed

- `gen-ui-nsh`: a press on the picked option of a single-choice `ChoicePicker` clears it. The
  bound path then holds `null`, which the `required` function reports as missing.

## [0.7.0] - 2026-12-22

Rust hosts can show a surface while the model is still writing it: `gen-ui-core` stages the
messages, and `gen-ui-nsh` draws the text of one `Narrative` before it is complete. This is a
minor release because `GenUiSurfaceProps` has a new public field. All publishable workspace
crates, `nsh.json` and `packages/nsh/package.json` move to `0.7.0` together. The API of
`@aimpact-inc/gen-ui-host` does not change.

### Added

- `gen-ui-core`: `StreamingSurfaceSession` stages the messages of one surface as they arrive. It
  keeps the last complete tree as a read-only preview and commits one revision when the stream
  finishes (#86).
- `gen-ui-core`: `parse_model_text_preview` parses an unfinished model-text prefix and withholds
  pending emphasis markers. Validate the complete text with `parse_model_text` (#106).
- `gen-ui-nsh`: `narrative_preview` prop on `gen_ui_surface()` (`NarrativePreview`). It shows
  in-progress text in one mounted `Narrative` without changing the surface or its revision. The
  TSX wrapper does not expose it (#98, #101).

### Changed

- **Breaking (Rust):** `GenUiSurfaceProps` has a new `narrative_preview` field, so a struct
  literal must set it. The `gen_ui_surface()` builder needs no change (#98).
- `gen-ui-core`: `SurfaceValidator::commit_prepared` also rejects a batch prepared on an unrelated
  validator, or on a clone that has diverged, with `StaleRevision` (#86).

## [0.6.0] - 2026-12-17

Upgrades the native Rust NSH renderer (`gen-ui-nsh`) and hybrid NSH package (`nsh-gen-ui`) from
NSH 0.9 to NSH 0.10.0 (`nsh >= 0.10`, single `nsh-core` per build). All publishable workspace
crates (`gen-ui-core`, `gen-ui-host`, `gen-ui-nsh`, `nsh-gen-ui`), `nsh.json`, and
`packages/nsh/package.json` move to `0.6.0` together.

### Changed

- **Breaking (Rust / NSH):** `gen-ui-nsh` and `nsh-gen-ui` now require `nsh-core = "0.10"`,
  `nsh-base = { version = "0.10", default-features = false }`, and `nsh >= 0.10` (`nsh.json`).
  - Adapted `ValueText` / `value_text_view` `AccessibilityValue` construction for NSH 0.10.0's
    added `text_selection` / `text_selection_rects` fields via `..Default::default()`.
  - Updated S0 NSH inline citation assertion for NSH 0.10.0 `TextView`'s `__render_inline`
    custom inline span rendering (`"Annual revenue rose 12%.[1]"`).
  - Pinned CI NSH CLI workflows to `v0.10.0` (`138a434`).

### Removed

- **Breaking (npm):** `@aimpact-inc/gen-ui-host` no longer exports `localDefName`,
  `isStrictJsonPointer`, `isRelaxedDataPath`, `findForbiddenDataPathSegment` and
  `FORBIDDEN_DATA_PATH_SEGMENTS`. Nothing in the package called them, and `gen-ui-core`
  owns these path rules (#66, #80).

## [0.5.1] - 2026-12-15

Crates only. `@aimpact-inc/gen-ui-host` stays at 0.5.0 on npm: the npm export removal above
is in this tag too, and it ships with the next minor npm version.

### Fixed

- `gen-ui-nsh`: a `ChoicePicker` or `FilterBar` option, a `Form` submit and a `Confirm` button no
  longer draw past a narrow surface when the model writes a long label. Each button is at most as
  wide as its container, and the `Confirm` buttons wrap to a second line. Hosts no longer need a
  `max-width` in `DesignRecipe` button styles for this.

## [0.5.0] - 2026-12-15

`<GenUiSurface>` gets a `Confirm` cancel event and a send gate that leaves inputs editable
(#76), and native catalog renderers reach the component fallback through `Result` instead of a
panic. This is a minor release because both change the public Rust API of `gen-ui-nsh`.

### Added

- `actionsEnabled` prop on `<GenUiSurface>` (`actions_enabled` in Rust, default `true`). While
  it is `false`, every action is refused and the `Form` submit and `Confirm` confirm buttons
  are disabled. Inputs and `Confirm` cancel stay enabled, and toggling it does not remount the
  surface. `NativeRenderContext` carries it as `actions_enabled` (#76).
- `onDismiss` event (`GenUiSurfaceEvent::Dismiss(SurfaceDismissEvent)`), emitted once when the
  reader cancels a `Confirm` (#76).
- A component fallback emits one `a2ui_error` diagnostic with code `COMPONENT_ERROR`, the
  component's id and type, and the error message, for a native `Err`, a TSX
  `ctx.reportError`, and a render panic alike.

### Changed

- **Breaking (Rust):** `GenUiSurfaceEvent` has a new `Dismiss` variant, and
  `NativeRenderContext` has a new `actions_enabled` field. An exhaustive `match` or a struct
  literal must handle them.
- **Breaking: `gen-ui-nsh` native renderers return `Result<AnyElement, String>`.** An `Err`
  draws the surface's component fallback (`render_fallback`, or the default failed line) for
  that component alone, with the same `ComponentFallbackProps` a TSX leaf gets from
  `ctx.reportError`. A later render that returns `Ok` replaces the fallback. Wrap existing
  renderers' return value in `Ok(...)`.
- **Breaking: `NativeRenderContext::dispatch_action`, `open_link` and `emit_diagnostic` are
  `Rc<dyn Fn ...>`.** Clone one into a press handler to dispatch an action, reach the surface's
  `on_open_link`, or emit a diagnostic after render. Call sites stay `(ctx.open_link)(url)`.

## [0.4.0] - 2026-12-15

`gen-ui-host` now admits catalogs and messages through `gen-ui-core`, so the Host and the
renderer give the same answer for the same input (#66). This is a minor release because it
changes the Rust API and the catalog defaults of `gen-ui-core`.

### Changed

- **Breaking: stricter catalog registration in `gen-ui-core` and `gen-ui-nsh`.** These rules
  already applied in `gen-ui-host`:
  - A catalog without `protocolVersion: "1.0"` is rejected. `0.3.0` assumed `"1.0"`.
  - A function without `allowedCallers` is `rendererOnly`. `0.3.0` used `rendererOrAgent`, so
    an agent call to such a function is now rejected.
  - A function with `requiresUserActivation: true` must be `rendererOnly`.
  - Unsupported schema keywords, top-level `anyOf` / `oneOf` on a component, child references
    under combiners, and reserved names in component-local `$defs` are rejected.
- **Breaking: `gen-ui-host` Rust API.** The `admission::schema` module is removed; its
  functions are in `gen_ui_host::admission` and `gen_ui_core::schema`. `RegisteredComponent`
  can no longer be built with a struct literal. `A2uiV1MessageValidator::commit` returns a
  `Result`.
- **A stale prepared batch is rejected.** Committing a batch that was prepared before another
  commit used to replace the newer state. It now fails and keeps the state; in
  `@aimpact-inc/gen-ui-host`, `commit()` throws.
- **The Host accepts a component reference, or a `root`, that a later message of the same batch
  completes.** The topology check runs at the end of the batch.
- The Host reports one error for a message that cannot be parsed, without also checking its
  catalog.

### Added

- The schema keywords `dependentRequired`, `prefixItems`, `minContains` and `maxContains` in
  catalogs.
- `SurfaceValidator::prepare_batch`, `prepare_batch_value` and `commit_prepared` in
  `gen-ui-core`.

### Fixed

- A `time` value with non-ASCII text, such as `"12:34:€"`, no longer panics, and a `date` or
  `time` with a leading `+` is rejected.
- `multipleOf` and the numeric bounds are exact for large numbers.
- `uri` accepts RFC 3986 IPvFuture hosts and rejects malformed IPv6 hosts.
- Host-bound components reject `prefixItems`, and `allOf` behind a `$ref`, where they could
  carry a second data binding.

## [0.3.0] - 2026-12-14

All workspace crates (`gen-ui-core`, `gen-ui-host`, `gen-ui-nsh`, `nsh-gen-ui`) and
`@aimpact-inc/gen-ui-host` on npm release at `0.3.0` on Rust
(`docs/adr/ADR-0001-rust-core-and-native-nsh-renderer.md`, Phases P0–P6).

### Changed

- **Breaking: Rust core (`gen-ui-core`).** A2UI v1.0 wire parsing,
  catalog registration (with eager `$ref` validation), Draft 2020-12 schema-subset
  validation, two-stage and single-message topology checks, `AdmissionPolicy` profiles
  (`default_a2ui`, `excelrs_strict`, `host_bound_genui`), RFC 6901 Data Model and `@path`
  bindings, expressions, `visibleWhen` visibility, external `ReaderStateStore`, and
  unified `plain` / `markdown-subset` model-text parsing (`gen_ui_core::text`) now live
  in UI-free Rust (`#![forbid(unsafe_code)]`, zero UI/DOM/JS/`nsh-*` dependencies,
  native + `wasm32-unknown-unknown`).
- **Breaking: WASM-backed `@aimpact-inc/gen-ui-host`.** Replaces the TypeScript Host
  engine with `gen-ui-host` + internal `gen-ui-wasm` (`wasm-bindgen` + `wasm-opt`),
  running with bit-for-bit parity on Node, Bun, and Cloudflare Workers (`workerd` via
  static `.wasm` import) with pure ES2023 `.d.ts` declarations and zero `node:*`, NSH,
  DOM, or `eval` dependencies.
- **Breaking: native Rust `gen-ui-nsh` renderer and hybrid `nsh-gen-ui` package.**
  Replaces the TypeScript NSH renderer (`GenUiRenderer`, `GenUiItem`, `SurfaceView`,
  `SurfaceRuntime`, `CatalogRegistry`, `standardCatalog`) with pure data-in / events-out
  `<GenUiSurface>`, `SurfaceItemController` / `createSurfaceController`,
  `HybridCatalogRegistry` (built-in native Rust standard catalog + v1 fail-closed
  leaf-only TSX domain catalogs), and external `ReaderStateStore` under `packages/nsh/`.
  `nsh-gen-ui` (`>= 0.3.0`) is now a hybrid NSH package (`nsh >= 0.9`, Rust toolchain +
  `libclang-dev` for `nsh test`) registering flat top-level `#[native_module("nsh-gen-ui/native")]`
  symbols; pure-Rust consumers (such as `excelrs`) depend directly on `gen-ui-core` +
  `gen-ui-nsh` with Zero QuickJS and `nsh-base default-features = false`.
- **Thin `nsh-gen-ui/standard` and full `nsh-gen-ui/select` parity:**
  - `nsh-gen-ui/standard` now exports thin domain-catalog primitives (`DataAsOf`,
    `ValueText`, `StatusLine`, `UpgradeNotice`, `MODEL_TEXT`, `MUTED_TEXT`, `valueAt`,
    `normalizeStandardStrings`, `StandardStrings`, `StandardStringsInput`, `BlockStatus`)
    while the 24 standard catalog components render natively inside `gen-ui-nsh`.
  - `nsh-gen-ui/select` delegates synchronously to Rust `gen-ui-core::visibility` with
    full parity (`filterSelection`, `selectVisibleIds`, `isVisible`, `collectFilters`,
    `filterValueOf`, `selectionOf`, `visibleIds`, `enumerateSelections`) and
    `__proto__`-safe null-prototype selection maps.
- **Reactive host-owned styling (`cardClass`, `cardStyle`, `designRecipe`):** live theme
  and `nsh-design` recipe updates on `<GenUiSurface>` update styles in place without
  remounting surfaces or dropping `TextField` focus. Native Rust components read the live
  values from `NativeRenderContext` (`design_recipe`, `card_class`, `card_style`).
- **A new revision resets the reader's `/ui` drafts in a mounted surface too** (ADR-0001 D4).
  `0.2.0` kept half-typed text when a mounted surface advanced its `rev`; now the field keeps
  the keyboard focus and its text restarts from the Host's `/ui`.

### Added

- **New publishable Rust crates:** `gen-ui-core`, `gen-ui-host` (with optional default-on
  `report` feature), and `gen-ui-nsh` (pure-Rust `RustCatalogRegistry`,
  `value_text_view`, `resolve_data_as_of`, `upgrade_notice_view`, `resolve_accessibility`,
  `apply_accessibility`, keyed `each` template repeaters, `DiagnosticKind::CyclicReference`,
  and `TextField` `AccessibilityRole::Textbox` + reactive `@accessibility`).
- **Unified `gen-ui-core::text` and expanded `@aimpact-inc/gen-ui-host` exports:**
  shared `plain` / `markdown-subset` parser with strict `textFormat` validation,
  citation injection, and iterative `Drop` for WASM stack safety; `@aimpact-inc/gen-ui-host`
  now also exposes `parseModelText`, `projectPlainText`, `textFormatOf`,
  `GENUI_EXTENSION_KEY`, `visibleWhen` helpers (`isVisible`, `visibleIds`,
  `collectFilters`, `filterValueOf`, `selectionOf`, `enumerateSelections`,
  `validateVisibleWhen`), and core WASM bindings (`resolveDataPath`,
  `CoreSurfaceValidator`, `CoreDataModel`, `ReaderStateStore`).
- **Permissive wire-parsing option:** `ParseMessageOptions::permissive()` (`strict_mode: false`)
  in `gen-ui-core` drops `createSurface.theme` while keeping strict v1.0 as the default.
- **Cross-language conformance & native Rust/NSH harness:**
  - 73 cross-language P0 semantic conformance vectors across 6 suites
    (`conformance/vectors/`) passing 100% with **0 skips and 0 divergences** across native
    Rust (`gen-ui-core`) and WASM (`gen-ui-wasm` / `@aimpact-inc/gen-ui-host` on Node,
    Bun, and `workerd`).
  - Native Rust/NSH executed-case conformance harness (`conformance/rust`,
    `#[native_module("gen-ui-conformance/native")]`) passing all 29/29 pinned
    `a2ui@5086aa3` cases (`core/adapter_conformance.yaml` 22/22, `core/accessibility.yaml`
    7/7, 0 skipped, 7/7 outbound envelopes validated).
  - Host validation conformance (`141` passed, `16` skipped, `0` failed) verified on
    Rust/WASM against upstream `check_executed_cases.py`.

### Removed

- Retired all legacy TypeScript core, host, renderer, registry, reader-state, and
  standard catalog implementations, along with the retired spike host helpers, unused
  testkit registration shim, and legacy TypeScript divergence registry.

- `<GenUiSurface>` no longer runs `action.functionCall`, evaluates `@checks`, or answers agent
  function calls. A `functionCall` action emits an `UNSUPPORTED_ACTION` diagnostic.

### Known limits

- `gen-ui-host` still has its own schema, topology and message validators next to those in
  `gen-ui-core`, and the two can disagree on unusual catalogs and values (#66).
- The 29 conformance cases run on the harness's own `ConformanceSurface`, not on
  `<GenUiSurface>`.

## [0.2.0] - 2026-12-13

`@aimpact-inc/gen-ui-host` is unchanged and stays at `0.1.2` on npm.

### Changed

- **Breaking: the NSH package is now `nsh-gen-ui`.** Another project owns `gen-ui` on
  crates.io, and NSH requires the crate, the package and its imports to share one name.
  Rename the `gen-ui` dependency in `nsh.json` to `nsh-gen-ui` and change imports such as
  `gen-ui/standard` to `nsh-gen-ui/standard`. The repository, the catalog IDs and the npm
  Host package keep their names.

### Added

- **crates.io:** `nsh add nsh-gen-ui` installs the package.

## [0.1.3] - 2026-12-13

`@aimpact-inc/gen-ui-host` is unchanged and stays at `0.1.2` on npm.

### Added

- **Host-selected card style:** `standardCatalog` takes an optional `cardClass`, for example
  `cardVariants()` from `nsh-design`. Without it the standard card looks as before (#58).
- **Standard definition for catalog checks:** `gen-ui/testkit/standard` exports
  `standardDefinition`, so an NSH app can run `checkPropNames` against the standard catalog
  without creating a renderer (#57).

### Fixed

- **Inputs lock once the Host accepts a form.** `ChoicePicker` options become disabled and
  `TextField` becomes read-only in the accepted form. A pending submission and other forms
  stay editable (#56).

## [0.1.2] - 2026-12-12

### Changed

- **Breaking for standard catalog consumers: `standardCatalog({ strings, openLink })`.**
  The required `openLink: (url: string) => void` replaces `allowLink`. `Link` hands the
  pressed URL to `openLink` synchronously inside the press and opens nothing itself, so the
  standard catalog no longer imports NSH `openUrl`. The app checks its allow-list and calls
  `openUrl` from its own link module, keeping the user activation. This lets a consumer's
  release-isolation check allow `openUrl` in one app module only (aimpact-inc/byok-sdk#2975).
  Migrate `allowLink: (url) => allowed(url)` to
  `openLink: (url) => { if (allowed(url)) void openUrl(url); }`.
- **Breaking for Host callers: `HostSurfaceItem.edit({ baseRev, submission, uiInitial? })`.**
  Pass `uiInitial` on every edit whose revision has `/ui` bindings. `uiInitial` is the
  initial reader state (`/ui`) of the revision the edit commits, admitted by the same check
  `create` uses (`schema_invalid` at `/uiInitial...`). The previous revision's `uiInitial` never
  carries over: an edit without it commits a revision with an empty `/ui`. Before, every edit
  kept rev 1's `uiInitial`, so a new input had no default and a changed binding path stayed
  unset. `record()` and `restore` keep the current revision's `uiInitial`. This changes
  `@aimpact-inc/gen-ui-host`.

### Fixed

- **Reader `/ui` drafts survive an unmount.** A reader's `/ui` data-model writes (a
  `ChoicePicker` or `TextField` value, or a catalog function's write) are kept in the
  renderer's `ReaderStateStore`, keyed by item and revision. A `GenUiItem` remounted at the
  same revision, such as an NSH `List` row scrolled out and back, restores them. A new
  revision starts from its own Host `/ui`; a draft of an older revision is dropped.

## [0.1.1] - 2026-12-12

### Added

- **Standard catalog export:** `@aimpact-inc/gen-ui-host` ships the standard catalog
  definition `aimpact-inc/gen-ui/standard/v1` as the JSON subpath export
  `@aimpact-inc/gen-ui-host/catalogs/standard`, copied byte for byte from
  `catalogs/standard/catalog.json`. A Host imports it with
  `with { type: "json" }` and passes it to `registerCatalog`. The release workflow packs
  it and the consumer smoke type-checks the import and admits the catalog at runtime.

## [0.1.0] - 2026-12-12

Release preparation for the initial open-source `v0.1.0` release. Public `nsh.json`
subpath exports and clean-checkout consumer packaging land in `#19` before the
`v0.1.0` tag is created by the repository owner.

### Added

- **A2UI v1.0 NSH renderer (`src/renderer/`, `src/registry/`, `src/reader-state/`):**
  - `SurfaceRuntime` over the gen-ui A2UI v1.0 core (`src/renderer/core/`) with
    component table, RFC 6901 `DataModel`, scoped path resolution, template children
    with `@index`, two-way bindings, expressions/functions, `@checks`, RPC routing,
    diagnostics sink routing, and a Host-binding profile write guard making `/`,
    `/bindings/*`, and `/status/*` read-only outside Host updates
    (`sendDataModel: true` refused when profile is enabled).
  - `GenUiRenderer` and `ItemController` implementing projection-driven surface
    revisions (`<itemId>.r<rev>`), monotonic revision handling, stale drop,
    post-render disposal of superseded surfaces, and `upgrade_required` handling.
  - `CatalogRegistry` for registering A2UI v1.0 catalog definitions with NSH
    component implementations, catalog functions, and visibility rules.
  - `ReaderStateStore` with per-revision revalidation.
  - Native NSH adapter components (`SurfaceView`, `GenUiItem`, `ModelText`) with
    stable static-sibling render keys, canonical `@accessibility` mapping, and
    no-layout fallback for unknown or cyclic nodes.
- **Standard catalog, selector, authoring rules, and test kit (`catalogs/standard/`, `src/core/select/`, `schemas/visible-when.json`, `docs/authoring.md`, `testkit/`):**
  - A2UI v1.0 standard catalog `aimpact-inc/gen-ui/standard/v1` (24 components:
    layout, narrative/callout with citations, table/key-value/metric tile/badge/status/progress/link,
    interactive inputs/form/confirm, `FilterBar` with cross-catalog `visibleWhen`,
    `UpgradeRequired`, plus optional basic-catalog media and `TextField` components).
  - UI-free `src/core/select/` visibility selector (`isVisible`, `visibleIds`,
    `collectFilters`, `filterValueOf`, `selectionOf`, `enumerateSelections`) and
    published `schemas/visible-when.json`.
  - Platform-neutral visual invariants (`ai-narrative*` tokens for model text, blank
    missing values with `"no value"` accessibility value, `DataAsOf`, muted
    `failed`/`degraded` block states), authoring rules in `docs/authoring.md`, and
    the reusable domain-catalog test kit in `testkit/`.
- **A2UI v1.0 executed-case conformance harness (`conformance/`, `tests/conformance/`, `.github/workflows/ci.yml` `conformance` job):**
  - Pinned `a2ui-project/a2ui@5086aa3` (`5086aa3822426e875ad2951a2c8e1a272e01f581`)
    harness running all 22 `render_surface` cases (`core/adapter_conformance.yaml`)
    and all 7 `accessibility_check` cases (`core/accessibility.yaml`) natively
    under `nsh test`.
  - Upstream `conformance/scripts/check_executed_cases.py` verification,
    `specification/v1_0/json/renderer_to_agent.json` outbound envelope validation,
    and `conformance/allowed_skips.yaml` enforcing upstream's schema and five
    listed design-skip reasons (`gen-ui-nsh: []`).
  - Explicit unsupported-check registry (`axeCore` DOM-only rules plus NSH 0.9.0
    unobservable `accessibilityLiveRegion` and `accessibilityHiddenLabel`), and
    CI artifact upload (`a2ui-conformance-record`) on every run. The NSH harness
    executes no validation-category case; the Host validation harness below executes
    the three primary v1.0 suites, and the 70 `validate`-action cases in 10 other core
    suites are not executed and not claimed.
- **UI-free Host entry (`src/host/`), imported as `gen-ui/host` in this workspace and published to npm as the root import `@aimpact-inc/gen-ui-host`:**
  Runs on Node, Bun and workerd with no NSH, DOM or Node built-in dependency and no runtime code generation.
  - Strict A2UI v1.0 admission (`src/host/admission/`): a zero-codegen JSON Schema
    Draft 2020-12 subset interpreter over catalog schemas and A2UI v1.0 `common_types`,
    the catalog registry, component topology checks, and the stateful v1.0 message validator.
  - Host-binding profile (`src/host/profile/`, `registerCatalog`, `admitModelSubmission`):
    ADR-068 D3 registration checks over the closed `com_aimpact_genui` extension
    (`schemas/com_aimpact_genui.json`), Host-bound data props, evidence and citations,
    a closed error vocabulary, and `checkText` hooks. A `markdown-subset` text prop is
    parsed by `src/core/text/` first, and `checkText` receives its plain-text projection;
    markup the parser rejects returns `text_markup`.
  - Report semantics (`src/host/report/`, `admitReportSubmission`, `HostSurfaceItem`):
    citation and evidence checks, `filter_empty_container` through `src/core/select/`,
    revisioned edits with `baseRev` and `stale_base_rev`, and Host-side block retry.
  - `HostSurfaceItem.record()` returns one JSON-serializable `HostItemRecord`
    (`recordVersion: 1`), and `HostSurfaceItem.restore(config, record)` rebuilds the item
    without a resolver call or a Turn charge. `restore` fails closed on a malformed record,
    a config mismatch, a snapshot digest mismatch, a catalog that is not installed, or
    components that admission rejects. They replace `snapshot()` and `HostItemSnapshot`.
  - Generic narrative number comparator (`createNumberComparator`,
    `DEFAULT_NUMBER_COMPARATOR`) with no finance units or exemptions.
  - Presentations (`src/host/presentation/`): component kind classification, `card` and
    `report` presentation policies and limits, and the commit-only `TurnQuotaTracker`.
  - Upgrade projection (`src/host/upgrade/`, `projectSurfaceForRenderer`): `unknown_item_catalog`,
    `unknown_layout_catalog`, and in-place `UpgradeRequired` substitution for a renderer
    that lacks a catalog.
  - Hostless admission (`src/host/hostless.ts`, `HostlessAdmission`, `createHostlessRuntime`):
    the same admission before a renderer mounts or updates a surface, with no Host.
  - Validation conformance (`conformance/validation/`, `npm run test:conformance:validation`)
    against pinned `a2ui@5086aa3`, verified by upstream `check_executed_cases.py`:
    `core/validator_v1_0.yaml` 50 passed, `core/message_processor_v1_0.yaml` 79 passed and
    5 skipped, `core/common_types.yaml` 12 passed and 11 skipped (141 passed, 16 skipped,
    0 failed). `conformance/validation/allowed_skips.yaml` records each skip reason.
- **Release workflow (`.github/workflows/release.yml`, `#27`):** owner-dispatched npm
  publish of `@aimpact-inc/gen-ui-host` with provenance. The build job installs from
  `bun.lock`, tests the Host entry on Node, Bun and workerd, packs the tested bundle with
  its TypeScript declarations (`types/`), asserts the exact tarball file list, and
  type-checks a strict NodeNext consumer of the tarball. `publish` takes only that
  tarball, by artifact ID and SHA-256; `verify` reads back the version, provenance and
  tarball. The version comes from `nsh.json`, and a publishing run requires the owner's
  tag `v<version>` on the built commit.
- **Release metadata:** `README.md`, `CHANGELOG.md`, Apache-2.0 `NOTICE`, and
  `nsh.json` version `0.1.0`, the only version source.

### Changed

- **Renderer core replaced `@a2ui/web_core` with a gen-ui-written A2UI v1.0 core (`#13`):**
  - Removed `@a2ui/web_core` and `zod` from runtime `dependencies` (`@a2ui/web_core`
    stays in `devDependencies` for the Host differential test in `tests/host/`).
  - Changed public exports on `src/index.ts`, `src/renderer/index.ts`, and `src/registry/index.ts`:
    - Removed `CatalogRegistry.a2uiCatalogs()` (replaced by `CatalogRegistry.catalogs(): readonly CompiledCatalog[]`).
    - Removed `SurfaceRuntime.processor` (replaced by `onSurfaceCreated`, `onSurfaceDeleted`, `surfaceIds`, `surfaceVersion`, and `invokeAction`).
    - Changed `A2uiSurface` (returned by `SurfaceRuntime.surface()` and `onSurfaceCreated`) from an alias of
      `@a2ui/web_core` `SurfaceModel<ComponentApi, FunctionImplementation>` to a gen-ui-owned interface. It keeps
      the members `id`, `dataModel`, `theme`, `sendDataModel`, `metadata` (get and set), `onMetadataChanged`,
      `onAction`, and `onError`, now typed with gen-ui types (`DataModel`, `theme: Readonly<Record<string, unknown>>
      | undefined`, `A2uiMetadata`, `ActionPayload`, and `SurfaceError` in place of `A2uiErrorPayload`); replaces `defaultCatalog` and `catalog` with `catalogId: string | undefined` and `componentsModel`
      with `component(componentId)` and `components()`; and drops the other `SurfaceModel` members (`rootId`,
      `availableCatalogs`, `protocolVersion`, `onWarning`, `metadataSignal`, `extensions`, `setExtension`,
      `removeExtension`, `resolveCatalog`, `callAgentFunction`, `agentFunctionCaller`, `maxAgentCallCacheEntries`,
      `disposed`, `dispatchAction`, `dispatchError`, `dispatchWarning`, and `dispose`).
    - Added gen-ui-owned exports on `src/renderer/index.ts` (re-exported by `src/index.ts`):
      `isComponentNode`, `ResolvedBinding`, `WritableBinding`, and types
      `ComponentNode`, `ComponentNodeState`, `A2uiMetadata`, `ActionDispatchOptions`,
      `ActionHandler`, `ActionPayload`, `AllowedCallers`, `CompiledCatalog`, `DataModel`,
      `EventSource`, `EventSubscription`, `FunctionContext`, `FunctionImplementation`,
      `OutboundMessage`, `OutboundMessageListener`, `StoredComponent`, `SurfaceError`,
      `ValidationConfig`, `ValidationResult`, `ValidationSeverity`.
    - Replaced `@a2ui/web_core` type imports in `ComponentContext`, `SurfaceRuntimeOptions`,
      `SurfaceView`, `CatalogImplementation.functions`, and `catalogs/standard/nsh/catalog.tsx`
      with the gen-ui-owned types above.
- **Host catalog schema handling (`#32`, `#38`):**
  - `collectEffectiveProperties` returns, for each property, the list of schema fragments
    that declare it (`$ref` target, `allOf` branches, own `properties`, in that order),
    and drops its third parameter.
  - Local `#/$defs/` references decode RFC 6901 tokens through the new `localDefName`
    export. A raw `/` or a bad `~` escape in the token no longer resolves, and registration
    rejects it.
  - Registration rejects a component-local `$defs` key named `Child`, `ChildList`,
    `ComponentId` or `CheckRule` (`schema_invalid`).
  - Registration rejects 11 Host-bound property shapes that registered before: `$ref`
    beside `allOf` (boolean, string enum, identifier array, plain string, `visibleWhen`,
    DataBinding), and `$ref` beside `number`, `integer`, a numeric `enum`, a numeric
    `const` or `@call` (`registration_numeric_prop`).
