# Changelog

All notable changes to `gen-ui` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Unreleased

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
    unobservable `accessibilityLiveRegion` and `accessibilityHiddenLabel`), pending
    inventory for v1.0 validation-category suites (215 cases owned by `#5`), and
    CI artifact upload (`a2ui-conformance-record`) on every run.
- **Release metadata:** `README.md`, `CHANGELOG.md`, Apache-2.0 `NOTICE`, and
  `nsh.json` version `0.1.0`.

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
