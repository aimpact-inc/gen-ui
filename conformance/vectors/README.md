# Cross-Language A2UI v1.0 Semantic Conformance Vector Suite

Source authority baseline: `docs/adr/ADR-0001-rust-core-and-native-nsh-renderer.md`, tracking issue `aimpact-inc/gen-ui#62`, pinned upstream `a2ui-project/a2ui@5086aa3822426e875ad2951a2c8e1a272e01f581` (`a2ui@5086aa3`).

## Five-Tier Authority Order

Every semantic ruling in this suite resolves strictly from top to bottom. Lower tiers may **only add restrictions**; they may **never** relax or reinterpret upper-tier semantics:

1. **Tier 1 — A2UI v1.0 Formal Spec & JSON Schema** (`a2ui@5086aa3`: `specification/v1_0/docs/a2ui_protocol.md`, `specification/v1_0/json/*.json`)
2. **Tier 2 — Upstream Core Blueprint & Conformance YAML** (`a2ui@5086aa3`: `blueprints/modules/a2ui_core.blueprint.md`, `conformance/core/*.yaml`)
3. **Tier 3 — `gen-ui` Cross-Catalog Extension Contract** (`schemas/com_aimpact_genui.json`, `schemas/visible-when.json`, `ReaderState` contract)
4. **Tier 4 — Domain Catalog Contract** (`catalogs/standard/catalog.json`, domain catalogs)
5. **Tier 5 — Application `AdmissionPolicy`** (`policies.json` profiles: `default_a2ui`, `excelrs_strict`, `host_bound_genui`)

## Adjudicated Divergences

| Divergence (`gen-ui` TS vs `excelrs` Rust) | Governing Authority (`a2ui@5086aa3`) | Ruling | Vector Suite |
| :--- | :--- | :--- | :--- |
| **Forward child references & out-of-order `root` across messages in a batch** (TS single-message validator rejected; `excelrs` batch validator accepted) | Tier 2: `blueprints/modules/a2ui_core.blueprint.md` L959–973; `conformance/core/message_processor_v1_0.yaml` L3255–3325; `conformance/core/adapter_conformance.yaml` L129–171 | **Two-stage validation**: Phase 1 (per message) allows deferred refs, missing `root`, and unattached components while still rejecting duplicate batch IDs, schema/unknown-element violations, composition violations, and cycles/self-refs. Phase 2 (at the explicit integrity boundary) checks `root` presence, unresolved dangling refs, cycles/depth, and reachability/orphans. | `two-stage-validation.json` |
| **Duplicate child ref in one parent & shared child across two parents** (TS accepted; `excelrs` rejected) | Tier 1: `specification/v1_0/json/common_types.json` L78–86 (`ChildList` has no `uniqueItems`); `a2ui_protocol.md` L781–787. Tier 2: `conformance/core/node_resolution.yaml` L150–188 & `test_data/node/shared_child.yaml` L15–21 (`shared_definition_independent_instances`). Tier 5: `excelrs` `crates/excelrs-actor/src/surface.rs` L864–872 | **Default A2UI v1.0 accepts** both duplicate child refs in one parent and shared children across two parents (acyclic DAG); duplicate component *definition* IDs in one message remain rejected (`duplicate_component_id`). Strict-tree rejection lives exclusively in Tier 5 `AdmissionPolicy { allow_shared_children: false }`. | `topology-children.json` |
| **`@path` input binding & Data Model semantics** (`excelrs` treated `@path` as a flat form field key with no Data Model) | Tier 1: `specification/v1_0/json/common_types.json` L104–114 (`DataBinding` strictly `{"@path": string}`); `a2ui_protocol.md` L911–1010 & L1036–1093. Tier 2: `conformance/core/data_model.yaml`, `data_model_pointers.yaml`, `data_deletion.yaml`, `adapter_conformance.yaml` L258–300 | **Standard RFC 6901 Data Model two-way binding**: `DataBinding` requires `{"@path": string}` (rejecting bare `{"path": ...}` and extra keys); input writes auto-vivify missing paths in the local Data Model and reactively update dependents. Prefill bans (`allow_data_model_prefill: false`, `allow_update_data_model: false`) and path-prefix rules (`writable_path_prefixes`, `forbidden_write_prefixes`) live in `AdmissionPolicy`. | `data-model-binding.json` |
| **Product bounds & interactive locks** (component/depth/text ceilings, 14-component subset, media/URL ban, Form containment, one-shot submit lock) | Tier 5: `docs/adr/ADR-0001-rust-core-and-native-nsh-renderer.md` D3; `excelrs` `surface.rs` L36–50, L788–894, L1179–1255; `crates/gen-ui-host/src/presentation.rs` | Kept strictly in `AdmissionPolicy` (`policies.json`). Core A2UI protocol never hardcodes ExcelRS or Host-bound product limits. | `admission-policy.json` |

## File Layout

| File | Purpose |
| :--- | :--- |
| `schema.json` | JSON Schema Draft 2020-12 for every vector suite file (`schema_version: "gen-ui.conformance-vectors/v1"`). |
| `policies.json` | Single source of truth for named `AdmissionPolicy` profiles (`default_a2ui`, `excelrs_strict`, `host_bound_genui`). |
| `two-stage-validation.json` | Deferred refs resolved within batch vs missing at integrity boundary, out-of-order `root`, cycles/self-refs, orphans, atomic rollback. |
| `topology-children.json` | Duplicate component definition ID vs duplicate child ref in one parent vs shared child across two parents (`default_a2ui` vs `allow_shared_children: false`). |
| `data-model-binding.json` | Standard `@path` RFC 6901 pointers, escapes (`~0`, `~1`), auto-vivification on input write, `null` deletion, rejecting bare `{path}` / invalid escapes / `__proto__`, prefill & write-path policy rules. |
| `visible-when-select.json` | `isVisible`, `visibleIds`, `collectFilters`, `selectionOf`, `enumerateSelections`, prototype-key safety (`__proto__`), and `schemas/visible-when.json` validation. |
| `reader-state.json` | Cross-`rev` persistence and revalidation for `Tabs`, `FilterBar`, `Confirm`, removed components; same-`rev` `/ui` draft retention and `rev`-change reset; `(botId, itemKey)` isolation. |
| `admission-policy.json` | `max_components`, `max_depth`, `max_text_bytes`, `allowed_components`, `disallow_media_and_urls`, Form containment & unique input paths, `one_shot_submit_lock`, stale `rev` rejection, `updateComponents` reopen, undeclared unknown field rejection. |

> Legacy TypeScript core/host/renderer engines have been retired in `0.3.0`. Both native Rust (`gen-ui-core`) and WebAssembly (`gen-ui-wasm` / `@aimpact-inc/gen-ui-host` on Node, Bun, and `workerd`) pass **100% of all 6 vector suites (73 vectors) with 0 skips and 0 divergences**.

## Cross-Language Loader & Metric Contracts

1. **Catalog resolution**: `catalogs` entries map to repo files:
   - `"standard"` -> `catalogs/standard/catalog.json` (`catalogId: "aimpact-inc/gen-ui/standard/v1"`)
   - `"basic"` -> pinned upstream `a2ui/catalogs/basic/v1/catalog.json` (`catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"`)
   - `"fin-ui"` -> `fixtures/catalogs/fin-ui/catalog.json` (`catalogId: "aimpact-inc/fin-ui/v1"`)
2. **Depth counting**:
   - **A2UI global recursion limit (`MAX_GLOBAL_DEPTH = 50`)**: 0-based edge depth from `root` (`root = 0`, 50 edges / 51 nodes accepted, 51 edges / 52 nodes rejected with `recursion_limit`), matching `validator_v1_0.yaml` L1745–1955.
   - **`AdmissionPolicy.max_depth`** (`integer >= 1`): 1-based nesting level count from `root` (`root = 1`, direct child = `2`), matching both `crates/gen-ui-host/src/presentation.rs` and `excelrs` `MAX_SURFACE_DEPTH`. A policy cannot relax A2UI's 50-edge global recursion limit.
3. **`AdmissionPolicy.max_text_bytes`**: Sum of UTF-8 byte lengths (`str::len()` in Rust / `TextEncoder.encode(s).byteLength` in JS) across model-supplied non-enum string property values on all components of the surface (excluding component envelope keys `id`, `component`, `@catalogId`, `@metadata`, child-ref IDs, `@path` / template `path`, `visibleWhen`, and schema `enum` fields; including `action.event.name`).
4. **`AdmissionPolicy.disallow_media_and_urls`**: Rejects media/link components (`Image`, `Video`, `AudioPlayer`, `Link`) and any component property named `url` or typed `format: "uri"`, as well as markdown links/images in `markdown-subset` body text.
5. **`ReaderState` standard revalidation (`revalidate_rev`)**:
   - Component ID missing from new revision -> clear stored entry.
   - `Tabs`: keep iff stored value is a non-negative integer `< component.tabs.length`; else clear.
   - `FilterBar`: keep iff stored value is a string matching some `option.value` in `component.options`; else clear.
   - `Confirm`: keep stored value while the component remains present as a `Confirm`; else clear.
6. **Rust & WASM execution**: Parse `policies.json` into `AdmissionPolicy` profiles, load all 6 suite JSON files via `serde_json`, and validate every vector against native Rust (`gen-ui-core`) and `wasm32` (`gen-ui-wasm` / `@aimpact-inc/gen-ui-host` on Node, Bun, and `workerd`) with 0 skips and 0 divergences.
