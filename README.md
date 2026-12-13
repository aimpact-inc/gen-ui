# gen-ui

An open-source [A2UI v1.0](https://a2ui.org/) generative UI renderer for [Native Shell (NSH)](https://github.com/longbridge/nsh), with pluggable catalog registration, reader state, surface lifecycle management, a standard component catalog, catalog authoring rules, a domain-catalog test kit, and an executed-case conformance harness.

## Status & Installation

The NSH package is `nsh-gen-ui`, on crates.io and in this repository. Releases up to `v0.1.3` call it `gen-ui`. `@aimpact-inc/gen-ui-host` on npm stays at `0.1.2`: its contents have not changed since.

### Install

Add `nsh-gen-ui` to your NSH app's `nsh.json` `dependencies` from crates.io, or by git ref:

```sh
nsh add nsh-gen-ui
nsh add github:aimpact-inc/gen-ui --rev <commit>
```

```json
{
  "dependencies": {
    "nsh-gen-ui": { "github": "aimpact-inc/gen-ui", "rev": "<commit>" }
  }
}
```

`nsh add github:aimpact-inc/gen-ui --tag v0.2.0` pins the release on GitHub. NSH resolves these imports from `nsh-gen-ui`'s `nsh.json` `exports`:

| Import | Module | Contents |
| :--- | :--- | :--- |
| `nsh-gen-ui` | `src/index.ts` | `GenUiRenderer`, `GenUiItem`, `CatalogRegistry`, reader state, model text |
| `nsh-gen-ui/standard` | `catalogs/standard/nsh/index.ts` | Standard catalog `aimpact-inc/gen-ui/standard/v1` (`standardCatalog`, block appearances) |
| `nsh-gen-ui/select` | `src/core/select/index.ts` | The `visibleWhen` filter rule (`isVisible`, `collectFilters`, `selectionOf`) |
| `nsh-gen-ui/testkit` | `testkit/catalog-checks.ts` | Catalog checks for a domain catalog's CI (`checkPropNames`, `checkVisibleWhenCopy`) |
| `nsh-gen-ui/testkit/standard` | `testkit/standard.ts` | Typed standard catalog definition for NSH catalog checks |
| `nsh-gen-ui/testkit/render` | `testkit/render-checks.ts` | Render checks for a domain catalog's `nsh test` app |

`nsh-gen-ui`'s sources import with `.ts` and `.tsx` extensions, so `nsh check` needs `allowImportingTsExtensions`:

```json
{
  "extends": "./.nsh/tsconfig.json",
  "compilerOptions": { "allowImportingTsExtensions": true },
  "include": ["**/*.ts", "**/*.tsx"]
}
```

### Quickstart

Register the standard catalog, give the renderer a source of committed surfaces, and mount one `GenUiItem` per item:

```tsx
import { mount, openUrl } from "nsh";
import { CatalogRegistry, GenUiItem, GenUiRenderer, type RendererSource } from "nsh-gen-ui";
import { standardBlockAppearance, standardCatalog, standardUpgradeAppearance, type StandardStrings } from "nsh-gen-ui/standard";

const strings: StandardStrings = { /* the reader-facing strings in your app's language */ };
// `myHost` stands for your app's client of its Host.
const source: RendererSource = {
  read: (botId, itemKey) => myHost.read(botId, itemKey), // the item's committed `createSurface` revision
  act: (action) => myHost.act(action), // a user submission
  retryBlock: (itemKey, componentId) => myHost.retry(itemKey, componentId), // a Host-side retry of one block
};

const registry = new CatalogRegistry();
// `Link` hands the pressed URL to `openLink` inside the press; the catalog never calls `openUrl` itself.
const openLink = (url: string) => {
  if (url.startsWith("https://example.org/")) void openUrl(url);
};
registry.register(standardCatalog({ strings, openLink }));
const renderer = new GenUiRenderer({ registry, source, profile: true, diagnostics: (d) => console.error(d) });
const appearance = { ...standardBlockAppearance(strings), upgradeRequired: standardUpgradeAppearance(strings) };

mount(() => (
  <GenUiItem renderer={renderer} botId="bot" itemKey="item-1" projection={() => ({ rev: 1, acceptedActions: [] })} appearance={appearance} />
));
```

Reader state lives in the renderer's `ReaderStateStore`, outside the A2UI surface, and is never sent to the Host. Tab and filter selections are kept per component and revalidated against each new revision. A reader's `/ui` writes (input values) are kept per item and revision: a `GenUiItem` unmounted and mounted again at the same revision, such as a `List` row scrolled out and back, shows them again, and a new revision starts from the Host's `/ui`.

[`tests/consumer/`](tests/consumer/) is a complete app that imports `nsh-gen-ui` this way. Its `nsh.json` declares `nsh-gen-ui` as a local path dependency (`"path": "../.."`) instead of a GitHub revision, and it exercises the same package imports as the GitHub-revision install. CI builds it from a clean checkout, with no `node_modules`, and renders a standard-catalog surface in `nsh test`.

### Optional NSH Design cards

An app that already uses [NSH Design](https://github.com/aimpact-inc/nsh-design) can choose the standard `Card` surface when registering its catalog.

```tsx
import { cardVariants } from "nsh-design";

const cardClass = cardVariants({ size: "sm", variant: "muted" });
registry.register(standardCatalog({ strings, openLink, cardClass }));
```

Omit `cardClass` for the built-in appearance. The host owns this class string. Keep it out of
model output and catalog JSON. The renderer keeps the same content, references and test IDs.
The package has no runtime dependency on NSH Design.

The [test host](tests/catalogs/standard/nsh/App.tsx) switches between its own manifest and an official
preset at runtime. Keep the narrative colors in a separate token map and
pass it to `setTheme(designTheme("soft", domainTokens, brand))`. To restore the app
manifest use `setTheme(null)`. The catalog stays registered across these changes.

## A2UI v1.0 Conformance Scope

**`nsh-gen-ui` does not claim full A2UI conformance.** Its declared conformance scope is limited strictly to the executed-case record produced by `conformance/run-conformance.mjs` and verified on every CI run by the `conformance` job in `.github/workflows/ci.yml` (gated under `ADR-068 S0 Gates` and published as the `a2ui-conformance-record` artifact).

- **Upstream pin:** [`a2ui-project/a2ui@5086aa3`](https://github.com/a2ui-project/a2ui/tree/5086aa3822426e875ad2951a2c8e1a272e01f581) (`5086aa3822426e875ad2951a2c8e1a272e01f581`)
- **Harness:** `gen-ui-nsh` (native `nsh test` mounting `SurfaceRuntime` + `SurfaceView`)
- **Verifier:** upstream `conformance/scripts/check_executed_cases.py --allowed-skips conformance/allowed_skips.yaml` (exit code `0`)
- **Outbound wire envelopes:** 7/7 captured renderer-to-agent envelopes validated against pinned `specification/v1_0/json/renderer_to_agent.json`

### Executed Suites

| Suite | Action | Passed | Failed | Skipped | XFailed | Total |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| `core/adapter_conformance.yaml` | `render_surface` | 22 | 0 | 0 | 0 | 22 |
| `core/accessibility.yaml` | `accessibility_check` | 7 | 0 | 0 | 0 | 7 |
| **Total** | | **29** | **0** | **0** | **0** | **29** |

Execution breakdown from `executed-case-record.json`:

- **25 / 29 cases (`direct`):** Executed verbatim against the pinned upstream A2UI v1.0 YAML fixtures through the mounted NSH adapter.
- **4 / 29 cases (`strict-v1-legacy-rejected-canonical-twin`):** Four pinned upstream fixtures carry legacy bare component mixins (`accessibility`, `checks`, `catalogId`) that the v1.0 component schema omits (`@<mixin>` is the only canonical v1.0 form):
  - `core/adapter_conformance.yaml#multi_catalog_mixed_surface_rendering` (bare `catalogId`)
  - `core/adapter_conformance.yaml#validation_results_error_disables_warning_allows` (bare `checks`)
  - `core/adapter_conformance.yaml#accessibility_attributes_and_implicit_label_override` (bare `accessibility`)
  - `core/accessibility.yaml#test_accessibility_v1_0_legacy_bare_accessibility_dual_read` (bare `accessibility`)

  Because `nsh-gen-ui` implements strict A2UI v1.0 with no compatibility fallback, the harness asserts that the raw legacy batches (flat, `{messages}`-wrapped, and nested) are rejected with `VALIDATION_FAILED` before reaching the processor, and verifies native NSH view and accessibility rendering on each fixture's canonical `@`-prefixed twin.
- **0 skipped cases:** `conformance/allowed_skips.yaml` follows upstream's schema (`gen-ui-nsh: []`). Every skip authorization must name literal suite and case names (suite-only and wildcard entries are rejected), and any skip entry or skipped manifest record whose reason does not match one of the five design-skip reasons listed in upstream `conformance/allowed_skips.yaml` fails CI (`conformance/skip-policy.mjs`, verified by negative tests in `tests/conformance/run-conformance-tests.mjs`).

### Registered Unsupported Checks (Not Skipped Cases)

Native NSH `accessibilityTree` assertions run on every accessibility case. Checks that cannot be observed on native NSH are registered explicitly in `conformance/harness.ts` (`UNSUPPORTED_CHECKS`) and recorded per case in `executed-case-record.json`:

| Registry Key | Kind | Occurrences | Reason |
| :--- | :--- | ---: | :--- |
| `accessibility_check.assertions.axeCore` | `axeCore` | 7 (across 6 cases) | DOM-only axe-core rules require a browser DOM; native NSH has no browser DOM. Native NSH `accessibilityTree` assertions run on every case. |
| `accessibilityTree.live` | `accessibilityLiveRegion` | 3 | NSH 0.9.0 test runner `AccessibilityNode` does not expose `accessibilityLiveRegion` at the rendered test boundary. |
| `accessibilityTree.hiddenLabel` | `accessibilityHiddenLabel` | 1 | NSH 0.9.0 test runner omits elements with `accessibilityElementsHidden=true` from `AccessibilityNode`, so `label` cannot be observed while hidden. |

### Not Covered / Excluded From Conformance Claims

- **Validation-category suites (Host validation harness):** The NSH harness executes no validation-category case. The UI-free Host validation harness (`conformance/validation/`, `npm run test:conformance:validation`, run by the `host-admission` CI job) executes the three primary v1.0 suites against the same pin and verifies them with upstream `check_executed_cases.py`: `core/validator_v1_0.yaml` 50 passed, `core/message_processor_v1_0.yaml` 79 passed and 5 skipped, `core/common_types.yaml` 12 passed and 11 skipped (141 passed, 16 skipped, 0 failed; skip reasons in `conformance/validation/allowed_skips.yaml`). The 70 `validate`-action cases in 10 other core suites are not executed and not claimed.
- **Other upstream suites:** Pre-1.0 protocol suites (`v0.8`, `v0.9`, `v0.9.1`), agent inference suites (`conformance/agent/**`), E2E golden transcripts (`conformance/e2e/**`), and protocol extensions (`conformance/extensions/**`) are not executed and not claimed.

### Running the Conformance Harness Locally

Prerequisites: Node 24, Bun 1.4.5, NSH CLI 0.9.0, and Python 3.12+ with `pyyaml` and `jsonschema` (`GEN_UI_CONFORMANCE_PYTHON` selects a virtualenv Python if needed).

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
| `src/renderer/`, `src/registry/`, `src/reader-state/` | A2UI v1.0 NSH renderer (`SurfaceRuntime`, `GenUiRenderer`, `ItemController`, `SurfaceView`, `GenUiItem`, `ModelText`), `CatalogRegistry`, and `ReaderStateStore` |
| `src/core/select/` | UI-free `visibleWhen` visibility selector shared by rendering, validation, and export hooks |
| `catalogs/standard/` | Standard catalog `aimpact-inc/gen-ui/standard/v1` (`catalog.json` and NSH implementations) |
| `schemas/visible-when.json` | Published cross-catalog `visibleWhen` JSON Schema |
| `docs/authoring.md` | Authoring rules and platform-neutral visual invariants for domain catalogs |
| `testkit/` | Catalog and native NSH render checks (with valid and broken fixtures) for domain catalogs |
| `conformance/` | Pinned `a2ui@5086aa3` executed-case conformance harness, `allowed_skips.yaml`, skip-reason policy verifier, and outbound schema validator |
| `tests/` | Renderer, standard catalog, conformance negative checks, and S0 regression suites |

## Releasing `@aimpact-inc/gen-ui-host`

`.github/workflows/release.yml` publishes the UI-free Host entry (`src/host/index.ts`) to npm as `@aimpact-inc/gen-ui-host`, with its TypeScript declarations under `types/`. The package has two exports:

| Import | Contents |
| :--- | :--- |
| `@aimpact-inc/gen-ui-host` | The Host entry: admission, report semantics, presentations and upgrade projection |
| `@aimpact-inc/gen-ui-host/catalogs/standard` | The standard catalog definition `aimpact-inc/gen-ui/standard/v1`, the unmodified `catalogs/standard/catalog.json` |

The catalog is a JSON module, so Node and a NodeNext TypeScript consumer import it with an import attribute:

```ts
import { registerCatalog } from "@aimpact-inc/gen-ui-host";
import standardCatalog from "@aimpact-inc/gen-ui-host/catalogs/standard" with { type: "json" };

const registered = registerCatalog(standardCatalog);
```

Each committed revision of a `HostSurfaceItem` carries its own initial reader state, the `/ui` a renderer reads: `HostSurfaceItem.create(config, submission, { uiInitial })` for rev 1 and `item.edit({ baseRev, submission, uiInitial })` for each edit. Both admit `uiInitial` with the same check. An edit without `uiInitial` commits a revision with an empty `/ui`, so the previous revision's values never carry over to components that replaced them.

The workflow publishes through npm trusted publishing: npm refuses tokens that bypass 2FA, so the publish job holds no npm token and authenticates with its GitHub OIDC identity. This needs a one-time trusted publisher on npmjs.com (package settings of `@aimpact-inc/gen-ui-host`: GitHub Actions, organization `aimpact-inc`, repository `nsh-gen-ui`, workflow `release.yml`, environment `npm-publish`, direct `npm publish` allowed).

The `nsh.json` `version` is the release version; the workflow has no version input. The repository owner releases in this order:

1. Optionally dispatch `release.yml` with `dry_run=true`. A dry run tests, bundles, packs and type-checks a consumer of the tarball, and does not need the tag.
2. Tag the release commit on `main` as `v<nsh.json version>` (for `0.1.1`, `v0.1.1`) and push the tag.
3. Dispatch `release.yml` from `main` with `dry_run=false`. The build job refuses to publish unless the tag exists and points at the commit it builds, so land nothing on `main` between steps 2 and 3. The publish job resolves the tag on origin again right before `npm publish` and refuses if it was moved or deleted in the meantime.

As an owner option, a tag ruleset on `v*` that blocks updates and deletions keeps the tag from moving at all after step 2.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
