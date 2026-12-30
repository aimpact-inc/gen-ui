# gen-ui

An open-source [A2UI v1.0](https://a2ui.org/) generative UI engine in Rust, UI-free Host library, and native [Native Shell (NSH)](https://github.com/longbridge/nsh) renderer, with pluggable Rust and TSX leaf domain catalogs, external reader state, surface lifecycle management, a standard component catalog, catalog authoring rules, a domain-catalog test kit, and executed-case conformance harnesses.

## Try the native streaming demo

Open it [in the browser](https://aimpact-inc.github.io/nsh-gallery/#gen), or run it natively.

![The streaming demo: a fictional quarterly report fills in block by block, passes validation and commits as v1](docs/images/streaming.gif)

Run `cargo run --manifest-path examples/streaming/Cargo.toml` from the repository root.
The [desktop example](examples/streaming/README.md) plays a fictional quarterly report
through the Rust validator and the NSH renderer. Pause a preview, cancel a replay or
inject a failed validation to see when a revision becomes visible and when it commits.
The default playback runs offline. To stream a real tool call, set `GEN_UI_MODEL`
to a configured Pi model and follow the [live demo instructions](examples/streaming/README.md#live-model).

## Architecture (`0.10.0`)

`gen-ui` keeps data-model evaluation, `visibleWhen` filtering, reader state, and model-text parsing in one Rust core (`gen-ui-core`) shared across native Rust NSH apps, hybrid TSX NSH apps, and JS/WASM Host runtimes (Node, Bun, and Cloudflare Workers `workerd`):

| Crate / Package | Registry | Role |
| :--- | :--- | :--- |
| `gen-ui-core` | crates.io | UI-free A2UI v1.0 engine and the only validation authority, used by the renderer and the Host: protocol, catalog registry, Draft 2020-12 schema subset, two-stage topology & `AdmissionPolicy`, RFC 6901 Data Model & `@path` bindings, expressions, `visibleWhen` visibility, external `ReaderStateStore`, and unified `plain` / `markdown-subset` model-text parser (`gen_ui_core::text`). `#![forbid(unsafe_code)]`; zero UI/DOM/JS/`nsh-*` dependencies; native + `wasm32-unknown-unknown`. |
| `gen-ui-host` | crates.io | UI-free A2UI v1.0 Host engine: strict admission through the `gen-ui-core` validators, `com_aimpact_genui` Host-binding profile, `card` / `report` presentation policies & `TurnQuotaTracker`, renderer upgrade projection, model-text adapter, and optional `report` feature (enabled by default; omit with `--no-default-features`). |
| `gen-ui-nsh` | crates.io | Pure-Rust, Zero-QuickJS NSH 0.12 renderer and built-in standard catalog (`aimpact-inc/gen-ui/standard/v1`, all 24 components), built on `nsh-core = "0.12"` and `nsh-base = { version = "0.12", default-features = false }`, with `RustCatalogRegistry`, external `ReaderStateStore`, synchronous `GenUiSelect`, and optional `nsh-design` convergence hooks (`cardClass`, `cardStyle`, `designRecipe`; zero mandatory `nsh-design` dependency). |
| `nsh-gen-ui` | crates.io | Root hybrid Rust + TSX NSH package exposing flat top-level `#[native_module("nsh-gen-ui/native")]` registrations alongside thin TSX wrappers (`packages/nsh/src/`) and the domain-catalog `testkit/`. |
| `@aimpact-inc/gen-ui-host` | npm | UI-free Rust/WASM Host package (built via internal `gen-ui-wasm`, `publish = false`) targeting Node, Bun, and Cloudflare Workers (`workerd` via static `.wasm` import) with pure ES2023 `.d.ts` declarations and zero `node:*`/NSH/DOM/`eval` dependencies. |

### Known limits (`0.10.0`)

- **Only `event` actions are sent.** `<GenUiSurface>` does not run `action.functionCall`; pressing such a control emits an `UNSUPPORTED_ACTION` diagnostic.
- **`@checks` are not evaluated** by `<GenUiSurface>`.

## Status & Installation

Starting at `0.3.0`, `nsh-gen-ui` (crates.io) is a **hybrid NSH package** (`nsh >= 0.12` in `0.10.0`): installing or testing it with `nsh` requires a Rust toolchain (and `clang` / `libclang-dev` on Linux for `nsh test` and web builds). Pure-Rust NSH apps (such as `excelrs`) depend directly on `gen-ui-core` and `gen-ui-nsh` with **Zero QuickJS**.

Releases up to `v0.1.3` called the NSH package `gen-ui`; `v0.2.0` introduced the `nsh-gen-ui` package name; `v0.3.0` moves both `nsh-gen-ui` (and its workspace crates) and `@aimpact-inc/gen-ui-host` onto Rust.

### Install in a Hybrid TSX NSH App (`nsh-gen-ui`)

Add `nsh-gen-ui` to your NSH app's `nsh.json` `dependencies` from crates.io, or pin a GitHub tag/commit:

```sh
nsh add nsh-gen-ui
nsh add github:aimpact-inc/gen-ui --tag v0.10.0
nsh add github:aimpact-inc/gen-ui --rev <commit>
```

```json
{
  "dependencies": {
    "nsh-gen-ui": { "github": "aimpact-inc/gen-ui", "tag": "v0.10.0" }
  }
}
```

NSH resolves these public imports from `nsh-gen-ui`'s `nsh.json` `exports`:

| Import | Module | Contents |
| :--- | :--- | :--- |
| `nsh-gen-ui` | `packages/nsh/src/index.ts` | `GenUiSurface`, `SurfaceItemController`, `createSurfaceController`, `HybridCatalogRegistry`, `ReaderStateStore`, `NativeCatalogRegistry`, `GenUiSelect`, `GenUiBridge`, `DataAsOf`, `normalizeStandardStrings`, and `select` helpers |
| `nsh-gen-ui/standard` | `packages/nsh/src/standard.tsx` | Thin domain-catalog primitives: `DataAsOf`, `ValueText`, `StatusLine`, `UpgradeNotice`, `MODEL_TEXT`, `MUTED_TEXT`, `valueAt`, `normalizeStandardStrings`, `StandardStrings`, `StandardStringsInput`, `BlockStatus` |
| `nsh-gen-ui/select` | `packages/nsh/src/select.ts` | Synchronous Rust-backed `visibleWhen` filter API (`filterSelection`, `selectVisibleIds`, `isVisible`, `collectFilters`, `filterValueOf`, `selectionOf`, `visibleIds`, `enumerateSelections`) |
| `nsh-gen-ui/testkit` | `testkit/catalog-checks.ts` | Catalog checks for a domain catalog's CI (`checkPropNames`, `checkVisibleWhenCopy`) |
| `nsh-gen-ui/testkit/standard` | `testkit/standard.ts` | Typed standard catalog definition (`standardDefinition`) for NSH catalog checks |
| `nsh-gen-ui/testkit/render` | `testkit/render-checks.ts` | Render checks for a domain catalog's `nsh test` app (`checkMissingValue`, `checkDataAsOf`, `checkBlockAppearance`) |

`nsh-gen-ui`'s TypeScript sources import with `.ts` and `.tsx` extensions, so `nsh check` needs `allowImportingTsExtensions`:

```json
{
  "extends": "./.nsh/tsconfig.json",
  "compilerOptions": { "allowImportingTsExtensions": true },
  "include": ["**/*.ts", "**/*.tsx"]
}
```

### Install in a Pure-Rust NSH App (Zero QuickJS)

Pure-Rust NSH applications depend directly on `gen-ui-core` and `gen-ui-nsh` (never pulling in QuickJS or heavy `nsh-base` features):

```toml
[dependencies]
gen-ui-core = "0.6"
gen-ui-nsh = "0.6"
```

### Quickstart (TSX NSH App)

The standard catalog (`aimpact-inc/gen-ui/standard/v1`) is built natively into `gen-ui-nsh`. Drive async Host reads with `createSurfaceController` (or pass committed `surface` snapshots directly), keep external reader state in `ReaderStateStore`, and mount `<GenUiSurface>`:

```tsx
import { mount, openUrl, signal } from "nsh";
import {
  createSurfaceController,
  GenUiSurface,
  HybridCatalogRegistry,
  ReaderStateStore,
  type StandardStringsInput,
} from "nsh-gen-ui";

const strings: StandardStringsInput = {
  /* reader-facing strings in your app's language */
  noValue: "no value",
  aiInterpretation: "AI interpretation",
  dataAsOfTemplate: "Data as of {asOf}",
};

const store = new ReaderStateStore();
const registry = new HybridCatalogRegistry();
// Optionally register TSX leaf domain catalogs:
// registry.registerLeafCatalog({ definition: myDomainCatalogJson, components: { MyLeaf } });

const controller = createSurfaceController({
  botId: "bot",
  itemKey: "item-1",
  // `myHost` stands for your app's client of its Host.
  read: (botId, itemKey) => myHost.read(botId, itemKey),
});
const snap = signal(controller.snapshot);
controller.subscribe(() => snap.set(controller.snapshot));
controller.setProjection({ rev: 1, acceptedActions: [] });

// `Link` emits the pressed URL via `onOpenLink` synchronously inside the press;
// `nsh-gen-ui` never calls `openUrl` itself.
const openLink = (url: string) => {
  if (url.startsWith("https://example.org/")) void openUrl(url);
};

mount(() => (
  <GenUiSurface
    botId="bot"
    itemKey="item-1"
    surface={snap().surface}
    projection={snap().projection}
    upgradeRequired={
      snap().upgradeRequired
        ? {
            reason: snap().upgradeRequired!.reason,
            missingCatalogId: snap().upgradeRequired!.missingCatalogIds[0],
          }
        : null
    }
    readerState={store}
    catalogRegistry={registry}
    profile={true}
    strings={strings}
    onAction={(ev) => myHost.act(ev)}
    onRetry={(ev) => myHost.retry(ev.itemKey, ev.componentId)}
    onOpenLink={(ev) => openLink(ev.url)}
    onDismiss={(ev) => myHost.dismiss(ev.itemKey, ev.sourceComponentId)}
    actionsEnabled={!myHost.turnRunning()}
    onDiagnostic={(d) => console.error(d)}
  />
));
```

Reader state lives in `ReaderStateStore`, outside the A2UI surface, and is never sent to the Host. `Tabs`, `FilterBar`, and `Confirm` selections are kept per component and revalidated against each new revision. A reader's `/ui` writes (input drafts) are kept per `(botId, itemKey, rev)`: a `<GenUiSurface>` unmounted and mounted again at the same revision, such as a `List` row scrolled out and back, restores them, and a new revision starts from the Host's `/ui`.

`strings.aiInterpretation` is the header of every `Narrative` and `Callout`. To give one passage its own header, pass `narrativeLabels={[{ componentId, label }]}` (Rust: `.narrative_labels(…)`). An app derives the label from facts it owns, for example from the blocks in the passage's `citations`.

[`tests/consumer/`](tests/consumer/) is a complete app that imports `nsh-gen-ui`, `nsh-gen-ui/standard`, and `nsh-gen-ui/select` this way via `"path": "../.."`. CI builds and tests it from a clean checkout with zero `node_modules` and verifies zero NSH warnings.

### Optional NSH Design Cards & Design Recipes

An app that uses [NSH Design](https://github.com/aimpact-inc/nsh-design) can style standard surfaces reactively through `cardClass`, `cardStyle`, or `designRecipe` props on `<GenUiSurface>`—without re-registering catalogs, remounting surfaces, or dropping `TextField` focus:

```tsx
import { cardVariants } from "nsh-design";
import { GenUiSurface } from "nsh-gen-ui";

const cardClass = cardVariants({ size: "sm", variant: "muted" });

<GenUiSurface
  surface={surface}
  projection={projection}
  strings={strings}
  cardClass={cardClass}
/>;
```

Omit `cardClass` and `designRecipe` for the built-in appearance. The host owns these classes and recipes—keep them out of model output and catalog JSON. `gen-ui-nsh` and `nsh-gen-ui` have no runtime dependency on `nsh-design`.

The [standard-catalog test host](tests/catalogs/standard/nsh/App.tsx) switches between its own manifest and an official `nsh-design` preset at runtime. Keep the narrative tokens (`ai-narrative*`) in a separate map and pass them to `setTheme(designTheme("soft", { light: domainColors(light), dark: domainColors(dark) }))`. To restore the app manifest, call `setTheme(null)`.

## UI-Free Host Package (`@aimpact-inc/gen-ui-host`)

`@aimpact-inc/gen-ui-host` on npm wraps `gen-ui-host` and `gen-ui-core` in WebAssembly (`gen-ui-wasm`) and runs with bit-for-bit parity on **Node**, **Bun**, and **Cloudflare Workers (`workerd`)**:

- **Zero runtime leaks**: no `node:*` imports under `workerd`/`worker` export conditions (uses a static `.wasm` import), no NSH, DOM, or `eval`, and pure ES2023 `.d.ts` declarations under `types/`.
- **Exports**:

| Import | Contents |
| :--- | :--- |
| `@aimpact-inc/gen-ui-host` | Strict A2UI v1.0 catalog/message admission (`registerV1Catalog`, `registerCatalog`, `A2uiV1MessageValidator`, `validateA2uiMessages`, `HostlessAdmission`, `createHostlessRuntime`), Host-binding profile (`admitModelSubmission`, `checkCatalogRegistration`, `assertCatalogRegistration`), report semantics (`admitReportSubmission`, `HostSurfaceItem`, `createNumberComparator`, `DEFAULT_NUMBER_COMPARATOR`), presentations & turn quota (`createPresentationPolicy`, `TurnQuotaTracker`), upgrade projection (`projectSurfaceForRenderer`), unified model-text helpers (`parseModelText`, `projectPlainText`, `textFormatOf`, `GENUI_EXTENSION_KEY`), `visibleWhen` helpers (`isVisible`, `visibleIds`, `collectFilters`, `filterValueOf`, `selectionOf`, `enumerateSelections`, `validateVisibleWhen`), and core WASM bindings (`resolveDataPath`, `CoreSurfaceValidator`, `CoreDataModel`, `ReaderStateStore`) |
| `@aimpact-inc/gen-ui-host/catalogs/standard` | The standard catalog definition `aimpact-inc/gen-ui/standard/v1`, copied byte for byte from `catalogs/standard/catalog.json` |

The catalog is a JSON module, so Node and NodeNext TypeScript consumers import it with an import attribute:

```ts
import { registerCatalog } from "@aimpact-inc/gen-ui-host";
import standardCatalog from "@aimpact-inc/gen-ui-host/catalogs/standard" with { type: "json" };

const registered = registerCatalog(standardCatalog);
```

Each committed revision of a `HostSurfaceItem` carries its own initial reader state, the `/ui` a renderer reads: `HostSurfaceItem.create(config, submission, { uiInitial })` for rev 1 and `item.edit({ baseRev, submission, uiInitial })` for each edit. Both admit `uiInitial` with the same check. An edit without `uiInitial` commits a revision with an empty `/ui`, so the previous revision's values never carry over to components that replaced them.

## A2UI v1.0 Conformance Scope

**`nsh-gen-ui` does not claim full A2UI conformance.** Its declared conformance scope is limited strictly to the executed-case records produced by the repository harnesses and verified on every CI run in `.github/workflows/ci.yml` (gated under `ADR-068 S0 Gates` and published as the `a2ui-conformance-record` artifact).

- **Upstream pin:** [`a2ui-project/a2ui@5086aa3`](https://github.com/a2ui-project/a2ui/tree/5086aa3822426e875ad2951a2c8e1a272e01f581) (`5086aa3822426e875ad2951a2c8e1a272e01f581`)
- **NSH Harness:** `gen-ui-nsh` (`conformance/rust` `#[native_module("gen-ui-conformance/native")]` over `gen-ui-core` + `gen-ui-nsh`, executed natively under `nsh test`). The harness mounts its own `ConformanceSurface` with its own session state and component tree; it reuses the core engine, the prop resolver, the text parser and the accessibility helper, and does not mount `<GenUiSurface>`. Its record therefore covers those shared parts, and `@checks`, agent function calls and `functionCall` actions only in the harness
- **Verifier:** upstream `conformance/scripts/check_executed_cases.py --allowed-skips conformance/allowed_skips.yaml` (exit code `0`)
- **Outbound wire envelopes:** 7/7 captured renderer-to-agent envelopes validated against pinned `specification/v1_0/json/renderer_to_agent.json`
- **Cross-language semantic vectors (`conformance/vectors/`):** 73/73 P0 vectors across 6 suites (`two-stage-validation`, `topology-children`, `data-model-binding`, `visible-when-select`, `reader-state`, `admission-policy`) passing with **0 skips and 0 divergences** across native Rust (`gen-ui-core`) and WASM (`gen-ui-wasm` / `@aimpact-inc/gen-ui-host` on Node, Bun, and `workerd`)

### Executed Suites

| Suite | Action | Passed | Failed | Skipped | XFailed | Total |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| `core/adapter_conformance.yaml` | `render_surface` | 22 | 0 | 0 | 0 | 22 |
| `core/accessibility.yaml` | `accessibility_check` | 7 | 0 | 0 | 0 | 7 |
| **Total** | | **29** | **0** | **0** | **0** | **29** |

Execution breakdown from `executed-case-record.json`:

- **25 / 29 cases (`direct`):** Executed verbatim against the pinned upstream A2UI v1.0 YAML fixtures through the mounted native Rust/NSH adapter.
- **4 / 29 cases (`strict-v1-legacy-rejected-canonical-twin`):** Four pinned upstream fixtures carry legacy bare component mixins (`accessibility`, `checks`, `catalogId`) that the v1.0 component schema omits (`@<mixin>` is the only canonical v1.0 form):
  - `core/adapter_conformance.yaml#multi_catalog_mixed_surface_rendering` (bare `catalogId`)
  - `core/adapter_conformance.yaml#validation_results_error_disables_warning_allows` (bare `checks`)
  - `core/adapter_conformance.yaml#accessibility_attributes_and_implicit_label_override` (bare `accessibility`)
  - `core/accessibility.yaml#test_accessibility_v1_0_legacy_bare_accessibility_dual_read` (bare `accessibility`)

  Because `gen-ui-core` and `nsh-gen-ui` implement strict A2UI v1.0 with no compatibility fallback, the harness asserts that the raw legacy batches (flat, `{messages}`-wrapped, and nested) are rejected with `VALIDATION_FAILED` before reaching the processor, and verifies native NSH view and accessibility rendering on each fixture's canonical `@`-prefixed twin.
- **0 skipped cases:** `conformance/allowed_skips.yaml` follows upstream's schema (`gen-ui-nsh: []`). Every skip authorization must name literal suite and case names (suite-only and wildcard entries are rejected), and any skip entry or skipped manifest record whose reason does not match one of the five design-skip reasons listed in upstream `conformance/allowed_skips.yaml` fails CI (`conformance/skip-policy.mjs`, verified by negative tests in `tests/conformance/run-conformance-tests.mjs`).

### Registered Unsupported Checks (Not Skipped Cases)

Native NSH `accessibilityTree` assertions run on every accessibility case. Checks that cannot be observed on native NSH are registered explicitly in `conformance/harness.ts` (`UNSUPPORTED_CHECKS`) and recorded per case in `executed-case-record.json`:

| Registry Key | Kind | Occurrences | Reason |
| :--- | :--- | ---: | :--- |
| `accessibility_check.assertions.axeCore` | `axeCore` | 7 (across 6 cases) | DOM-only axe-core rules require a browser DOM; native NSH has no browser DOM. Native NSH `accessibilityTree` assertions run on every case. |
| `accessibilityTree.live` | `accessibilityLiveRegion` | 3 | NSH 0.12.0 test runner `AccessibilityNode` does not expose `accessibilityLiveRegion` at the rendered test boundary. |
| `accessibilityTree.hiddenLabel` | `accessibilityHiddenLabel` | 1 | NSH 0.12.0 test runner omits elements with `accessibilityElementsHidden=true` from `AccessibilityNode`, so `label` cannot be observed while hidden. |

### Not Covered / Excluded From Conformance Claims

- **Validation-category suites (Host validation harness):** The NSH harness executes no validation-category case. The UI-free Rust/WASM Host validation harness (`conformance/validation/`, `npm run test:conformance:validation`, run by the `host-admission` CI job) executes the three primary v1.0 suites against the same pin and verifies them with upstream `check_executed_cases.py`: `core/validator_v1_0.yaml` 50 passed, `core/message_processor_v1_0.yaml` 79 passed and 5 skipped, `core/common_types.yaml` 12 passed and 11 skipped (141 passed, 16 skipped, 0 failed; skip reasons in `conformance/validation/allowed_skips.yaml`). The 70 `validate`-action cases in 10 other core suites are not executed and not claimed.
- **Other upstream suites:** Pre-1.0 protocol suites (`v0.8`, `v0.9`, `v0.9.1`), agent inference suites (`conformance/agent/**`), E2E golden transcripts (`conformance/e2e/**`), and protocol extensions (`conformance/extensions/**`) are not executed and not claimed.

### Running the Conformance Harness Locally

Prerequisites: Rust stable toolchain (plus `clang` and `libclang-dev` on Linux), Node 24, Bun 1.4.5, NSH CLI 0.12.0, and Python 3.12+ with `pyyaml` and `jsonschema` (`GEN_UI_CONFORMANCE_PYTHON` selects a virtualenv Python if needed).

```sh
bun install
node conformance/run-conformance.mjs
```

`node conformance/run-conformance.mjs` writes the executed-case record (`executed-case-record.json`, `matrix.md`, `summary.md`, and `manifest/gen-ui-nsh-*.jsonl`) and its staging inputs into a fresh temporary directory created with `mkdtemp`, retains that directory on disk, and prints its path on a single marker line:

```text
CONFORMANCE_RECORD_DIR=<path>
```

To run the disposable conformance verification suite (which executes the harness in a private temporary directory, verifies the record and all negative skip-policy and CI checks, and removes its temporary directory on exit):

```sh
npm run test:conformance
```

## Repository Layout

| Path | Contents |
| :--- | :--- |
| `crates/gen-ui-core/` | UI-free Rust A2UI v1.0 engine (`protocol`, `catalog`, `schema`, `topology`, `validation`, `policy`, `data_model`, `binding`, `expressions`, `visibility`, `reader_state`, `text`) |
| `crates/gen-ui-host/` | UI-free Rust Host engine (`admission`, `host_binding`, `presentation`, `upgrade`, `text`, and optional `report` feature) |
| `crates/gen-ui-nsh/` | Pure-Rust, Zero-QuickJS NSH 0.12 renderer (`GenUiSurface`, standard catalog, `RustCatalogRegistry`, `ReaderStateStore`, `GenUiSelect`, `model_text`) |
| `crates/gen-ui-wasm/` | Internal (`publish = false`) `wasm-bindgen` bridge powering `@aimpact-inc/gen-ui-host` |
| `src/lib.rs`, `Cargo.toml`, `nsh.json` | Root hybrid `nsh-gen-ui` package (`#[native_module("nsh-gen-ui/native")]` + NSH package exports) |
| `packages/nsh/` | Thin TSX wrappers for `nsh-gen-ui`, `nsh-gen-ui/standard`, and `nsh-gen-ui/select` |
| `packages/host/` | WASM-backed TypeScript Host entry (`index.ts` for Node/Bun, `workerd.ts` for Cloudflare Workers) published as `@aimpact-inc/gen-ui-host` |
| `catalogs/standard/` | Standard catalog `aimpact-inc/gen-ui/standard/v1` (`catalog.json` and RFC 6901 `pointer.ts`) |
| `schemas/` | Published JSON Schemas (`com_aimpact_genui.json`, `visible-when.json`) |
| `docs/` | Catalog authoring guide ([`docs/authoring.md`](docs/authoring.md)), ADRs, and research notes |
| `testkit/` | Domain-catalog schema checks (`catalog-checks.ts`, `standard.ts`) and native NSH render checks (`render-checks.ts`, valid and broken fixtures) |
| `conformance/` | Pinned `a2ui@5086aa3` native Rust/NSH executed-case harness (`conformance/rust`), Host validation harness (`conformance/validation`), and cross-language P0 semantic vectors (`conformance/vectors`) |
| `tests/` | NSH renderer, standard catalog, Host Node/Bun/`workerd`, WASM parity gate, clean consumer, conformance, and S0 regression suites |

## Releasing (`0.10.0`)

All publishable Rust manifests (`crates/gen-ui-core/Cargo.toml`, `crates/gen-ui-host/Cargo.toml`, `crates/gen-ui-nsh/Cargo.toml`, root `Cargo.toml`), `nsh.json`, and `packages/nsh/package.json` share one version (for example `0.10.0`; `crates/gen-ui-wasm` stays `publish = false`).

`@aimpact-inc/gen-ui-host` is published to npm from an owner's machine, approved in the browser (npm web auth). `.github/workflows/release.yml` only builds and checks the tarball: always dispatch it with `dry_run=true`. Its `publish` and `verify` jobs are not used, so npm shows no provenance attestation for the package.

`nsh.json` `version` is the release version for `release.yml`; the workflow has no version input. Publish in strict topological order:

1. **Publish `gen-ui-core` to crates.io** and wait for it to appear in the crates.io index:

   ```sh
   cargo publish -p gen-ui-core
   ```

2. **Publish `gen-ui-host` and `gen-ui-nsh` to crates.io** and wait for both to appear in the crates.io index:

   ```sh
   cargo publish -p gen-ui-host
   cargo publish -p gen-ui-nsh
   ```

3. **Publish root `nsh-gen-ui` to crates.io** (the hybrid NSH package crate):

   ```sh
   cargo publish -p nsh-gen-ui
   ```

4. **Tag the release commit on `main`** as `v<nsh.json version>` (for example `v0.10.0`) and push the tag. The tag push runs the `consumer-crates-io` CI job, which installs that version of `nsh-gen-ui` from crates.io into a copy of `tests/consumer` outside the checkout and runs `nsh build`, `nsh check` and `nsh test`.
5. **Dispatch `release.yml` from the tagged commit on `main`** with `dry_run=true`. It builds the WASM Host bundle, runs the Host admission and report suites on Node, Bun, and `workerd`, packs the tarball, and type-checks and runs both Node and `workerd` consumers of it. The run summary shows the tarball's SHA-256; the artifact is kept for one day. Run it once before step 1 too, so a broken tarball stops the release before any crate is published.
6. **Publish that tarball to npm.** Download the artifact, compare its SHA-256 with the run summary, then publish the file and approve it in the browser:

   ```sh
   npm publish ./aimpact-inc-gen-ui-host-0.10.0.tgz --access public --auth-type=web
   ```

As an owner option, a tag ruleset on `v*` that blocks updates and deletions keeps the tag from moving at all after step 4.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](https://github.com/aimpact-inc/gen-ui/blob/main/LICENSE) and [NOTICE](https://github.com/aimpact-inc/gen-ui/blob/main/NOTICE).
