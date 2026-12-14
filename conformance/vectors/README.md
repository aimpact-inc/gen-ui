# Cross-Language A2UI v1.0 Conformance Adjudication & Vector Suite (P0 / `#62`)

- **Source ADR**: [`docs/adr/ADR-0001-rust-core-and-native-nsh-renderer.md`](../../docs/adr/ADR-0001-rust-core-and-native-nsh-renderer.md) (D3)
- **Tracking issue**: [`aimpact-inc/gen-ui#62`](https://github.com/aimpact-inc/gen-ui/issues/62) (child of `#61`, unblocking P1 `#63` Rust `gen-ui-core`)
- **Pinned upstream baseline**: `a2ui-project/a2ui@5086aa3822426e875ad2951a2c8e1a272e01f581` (`a2ui@5086aa3`)
- **Repository baseline**: `aimpact-inc/gen-ui@main` (`c576dcf066` + ADR-0001)

This directory contains the language-agnostic semantic adjudication and executable JSON vector suite shared between the current TypeScript implementation (P0) and the Rust single-authority engines `gen-ui-core` (P1 `#63`) and `gen-ui-host` (P5 `#65`).

---

## 1. Five-Tier Semantic Authority Order

Every semantic question resolves strictly in the following authority order (ADR-0001 D3). **Non-relaxation invariant**: lower layers may ONLY add restrictions; they may NEVER reinterpret upper-layer protocol semantics or add policy flags to paper over protocol violations.

| Tier | Authority | Source of Truth |
|---:|---|---|
| **1** | **A2UI v1.0 Formal Specification & JSON Schema** | `a2ui@5086aa3`: `specification/v1_0/docs/a2ui_protocol.md`, `specification/v1_0/json/agent_to_renderer.json`, `common_types.json`, `catalog_definition.json`, `catalogs/basic/v1/catalog.json` |
| **2** | **Upstream Core Blueprint & Conformance YAML** | `a2ui@5086aa3`: `blueprints/modules/a2ui_core.blueprint.md`, `blueprints/features/node_resolution.blueprint.md`, `conformance/core/*.yaml` |
| **3** | **`gen-ui` Cross-Catalog Extension Contract** | `schemas/com_aimpact_genui.json`, `schemas/visible-when.json`, `docs/authoring.md` |
| **4** | **Domain Catalog Contract** | `catalogs/standard/catalog.json`, `fixtures/catalogs/*/catalog.json`, external domain `catalog.json` files |
| **5** | **Application `AdmissionPolicy`** | App-level restrictions only (e.g. ExcelRS strict policy, Host-bound presentation policies) |

---

## 2. Explicit Adjudication Rulings

### Summary Matrix

| Ruling | Divergence / Topic | Default A2UI v1.0 (`gen-ui-core`) | Strict `AdmissionPolicy` (Tier 5) | Primary `a2ui@5086aa3` Citations |
|---|---|---|---|---|
| **R1** | Duplicate child ref within one parent & shared child across two parents | **ACCEPT** (finite rooted DAG; distinct node instance per position). Reject duplicate component *definitions* (`id`) in one message (`INTEGRITY_ERROR`). | **REJECT** when `allowSharedChildren: false` (`policy_shared_child`) | `common_types.json` L74–86; `a2ui_protocol.md` L129–133, L223–228; `node_resolution.blueprint.md` L31–32, L74; `a2ui_core.blueprint.md` L959–965, L1422–1443; `node_resolution.yaml` L150–185; `shared_child.yaml` L17–21; `message_processor_v1_0.yaml` L437–446 |
| **R2** | Forward references & two-stage batch validation | **Two-stage**: `single_message_strict` checks full topology per message; `two_stage_batch` defers forward refs, missing root, and reachability during Stage 1 per message (still rejecting schema, duplicate IDs, composition, self-refs, and unrooted cycles) and enforces root, missing refs, cycles, depth `<= 50`, and changed-set reachability at Stage 2 boundary. | Same core validator; policy checks run at commit boundary. | `a2ui_protocol.md` L49–55, L223; `a2ui_core.blueprint.md` **L959–974**, L1410–1443; `validator_v1_0.yaml` L213–307; `message_processor_v1_0.yaml` L3255–3325 |
| **R3** | `@path` on input controls & Data Model binding | **Local Data Model two-way binding** using RFC 6901 JSON Pointer; user edits write immediately and **create missing paths** (auto-vivification). Bare `{path}` without `@` fails closed. | `allowDataModelPrefill: false`, `allowedInputPathPrefixes` (e.g. `["/ui/"]`), and `forbiddenInputPathPrefixes` (e.g. `["/bindings/", "/status/"]`) restrict prefill & writable subtrees without changing `@path` grammar. | `common_types.json` L104–114; `a2ui_protocol.md` **L911–1050** (esp. **L986–1009**); `data_model_pointers.yaml` L15–214; `data_deletion.yaml` L15–212; `reserved_keys.yaml` L19–287 |
| **R4** | Strict tree, ceilings, banned subsets, media/URL bans, one-shot submit lock | **Not in core protocol** — default A2UI allows DAGs, full catalog components, media/URLs, `sendDataModel: true`, and standard `Action` dispatch. | **Strictly inside `AdmissionPolicy`**: `allowSharedChildren`, `allowedComponents`/`bannedComponents`, `maxComponents`/`maxDepth`/`maxTextBytes`/`maxPayloadBytes`, `allowExternalUrls`/`allowedUrlSchemes`, `oneShotSubmitLock`. Never relaxes Tier 1–2 checks. | `ADR-0001` D3 L70–84, L108; `schemas/com_aimpact_genui.json`; `docs/authoring.md` |
| **R5** | Cross-catalog `visibleWhen` (`select`) & external `ReaderState` | Shared UI-free deterministic rules across renderer, Host, and print/export. | Host adds placement & `filter_empty_container` checks (`validateFilterDeclarations`, `checkFilterEmptyContainers`). | `schemas/visible-when.json`; `docs/authoring.md` L45–63; `ADR-0001` D4 L85–90; `src/core/select/index.ts`; `src/reader-state/index.ts` |

---

### Detailed Rulings

#### R1. Duplicate Child Reference Within One Parent & Shared Child Across Two Parents

- **Observed divergence**: `@aimpact-inc/gen-ui-host@0.1.2` (TS) accepted both `Column.children: ["leaf", "leaf"]` and diamond sharing (`left.child: "shared"`, `right.child: "shared"`). `excelrs` (`crates/excelrs-actor/src/surface.rs`) rejected both by enforcing a strict tree.
- **Upstream evidence (`a2ui@5086aa3`)**:
  1. `specification/v1_0/json/common_types.json` L74–86 defines `Child` as `$ref: "#/$defs/ComponentId"` and `ChildList`'s static branch as `{ "type": "array", "items": { "$ref": "#/$defs/ComponentId" } }` with **no** `uniqueItems: true` constraint.
  2. `specification/v1_0/docs/a2ui_protocol.md` L129–133 and L223–228 define surface relationships via an adjacency list of ID references with no single-parent constraint.
  3. `blueprints/features/node_resolution.blueprint.md` L31–32 and L74 explicitly specify: *"One node exists per referencing position: two parents that reference the same component id hold two distinct nodes"*, with distinct sibling `instanceId`s and shared reactive metadata.
  4. `conformance/core/node_resolution.yaml` L150–185 (`shared_definition_independent_instances`) and `conformance/test_data/node/shared_child.yaml` L17–21 require shared children across two parents to resolve as independent live instances.
  5. `blueprints/modules/a2ui_core.blueprint.md` L959–965 and L1422–1443 validate a finite rooted DAG (root presence, no dangling references, no self-references, no cycles, depth `<= 50`, reachability), while L961 and `conformance/core/message_processor_v1_0.yaml` L437–446 reject duplicate component **definitions** with the same `id` inside one message (`INTEGRITY_ERROR`).
- **Ruling**:
  - Core A2UI v1.0 (`gen-ui-core`) **accepts** both duplicate child references within one parent and shared children across parents, while **rejecting** duplicate component ID definitions in a single message.
  - Strict single-parent tree enforcement (`allowSharedChildren: false`) lives strictly in Tier 5 `AdmissionPolicy`.
- **Vectors**: `v1_r1_duplicate_child_within_parent_default_accept`, `v1_r1_shared_child_across_two_parents_default_accept`, `v1_r1_duplicate_component_definition_in_same_message_reject`, `policy_default_a2ui_accepts_shared_and_duplicate_children`, `policy_excelrs_strict_rejects_duplicate_child_within_parent`, `policy_excelrs_strict_rejects_shared_child_across_parents`.

#### R2. Two-Stage Validation Semantics (Deferred Forward References Within a Batch)

- **Observed divergence**: TS `A2uiV1MessageValidator.validateMessages` ran strict topology validation at the end of every single message, rejecting a `createSurface` that referenced a child supplied by a following `updateComponents` in the same batch. `excelrs` batch validation accepted cross-message forward references within a batch.
- **Upstream evidence (`a2ui@5086aa3`)**:
  1. `specification/v1_0/docs/a2ui_protocol.md` L49–55 and L223 define multi-message surface assembly where parents may reference children arriving in later messages.
  2. `blueprints/modules/a2ui_core.blueprint.md` **L959–974** explicitly defines both:
     - **Single-message `STRICT_VALIDATION`** (L893–898, L959–966; `conformance/core/validator_v1_0.yaml` L213–307): validates every message against the full strict topology rules immediately.
     - **Two-phase batch/stream validation** (L970–974):
       - **Stage 1 (per message)**: `allowDanglingReferences: true, allowMissingRoot: true, allowOrphanComponents: true, allowUnknownElements: false`. Rejects duplicate IDs in a message, unknown components/functions, property & nested-call schema violations, composition constraints (`allowedParents`/`allowedChildren`), self-references, and cycles (including unrooted subgraphs before `root` arrives per L1433–1435), while deferring root presence, cross-message forward references, and reachability.
       - **Stage 2 (integrity / completeness boundary)**: after all messages of the batch (or streamed turn) have been applied, validates each touched non-empty, non-deleted surface for root presence (`id: "root"`), zero dangling references, acyclicity, depth `<= 50` from `root`, and reachability from `root` of every component added or replaced since the last checked boundary (earlier committed components detached by a later parent rewrite remain accepted per L973 because A2UI defines no single-component delete message).
  3. `conformance/core/message_processor_v1_0.yaml` L3255–3325 (`test_v10_permissive_incremental_streaming_out_of_order_before_root`) exercises multi-message incremental assembly before `root` arrives.
- **Ruling**:
  - `gen-ui-core` provides a single validator with explicit commit boundaries: `single_message_strict` for single-message snapshots and `two_stage_batch` (Stage 1 per message + Stage 2 integrity boundary) for multi-message batches/streams.
- **Vectors**: `v1_valid_single_message_snapshot`, `v1_r2_single_message_strict_dangling_forward_ref_reject`, `v1_r2_two_stage_batch_forward_ref_completed_accept`, `v1_r2_two_stage_batch_out_of_order_child_before_root_accept`, `v1_r2_two_stage_batch_unresolved_dangling_at_boundary_reject`, `v1_r2_two_stage_batch_missing_root_at_boundary_reject`, `v1_r2_two_stage_batch_unrooted_cycle_rejected_in_stage1`, `v1_r2_two_stage_batch_new_orphan_at_boundary_reject`, `v1_r2_two_stage_parent_rewrite_retains_prior_detached_accept`.

#### R3. `@path` on Input Controls as Local Data Model Two-Way Binding

- **Observed divergence**: `excelrs` used `@path` on input controls as a flat form field key with no Data Model and rejected prefill, whereas A2UI v1.0 specifies full RFC 6901 Data Model two-way binding.
- **Upstream evidence (`a2ui@5086aa3`)**:
  1. `specification/v1_0/json/common_types.json` L104–114 defines `DataBinding` strictly as `{"@path": string}` with `additionalProperties: false`. Non-`@` `{"path": "..."}` fails schema validation on any `DataBinding` or `DynamicString`/`Number`/`Boolean`/`StringList` property.
  2. `specification/v1_0/docs/a2ui_protocol.md` **L986–1029** specifies the Two-Way Binding contract:
     - **Read (Model -> View)** (L994): input reads from the bound `@path` and updates when `updateDataModel` changes that path.
     - **Write (View -> Model)** (L995): user input immediately updates the local Data Model at `@path`, **creating missing paths** if the agent never initialized them.
     - **Reactivity** (L999–1001): sibling components bound to the same `@path` update reactively.
     - **Local-only until Action** (L1005–1028): edits trigger no network traffic until an `action` resolves `@path` references in `action.event.context`.
  3. `conformance/core/data_model_pointers.yaml` L15–214, `conformance/core/data_deletion.yaml` L15–212, and `conformance/core/reserved_keys.yaml` L19–287 define RFC 6901 `~0`/`~1` escaping, auto-vivification, `null` deletion, leading-zero and write-through-primitive rejections, and `@@` literal key unescaping.
- **Ruling**:
  - `@path` is ALWAYS a standard RFC 6901 Data Model two-way binding (creating missing paths on write; rejecting invalid escapes, leading-zero array indices, write-through-primitive, prototype segments `__proto__`/`constructor`/`prototype`, and non-`@` `{path}`).
  - Applications forbidding model-supplied prefill (`allowDataModelPrefill: false`) or restricting writable input path prefixes (`allowedInputPathPrefixes: ["/ui/"]`, `forbiddenInputPathPrefixes: ["/bindings/", "/status/"]`) enforce those rules in Tier 3/5 `AdmissionPolicy` without altering `@path` semantics.
- **Vectors**: all 14 vectors in `data_model_binding.json`, plus `policy_default_a2ui_accepts_data_model_prefill_and_arbitrary_input_path`, `policy_excelrs_strict_rejects_data_model_prefill`, `policy_excelrs_strict_rejects_input_path_outside_allowed_prefix`, `policy_com_aimpact_genui_rejects_host_owned_input_path_bindings`, `policy_com_aimpact_genui_rejects_host_owned_input_path_status`, and the bare-`{path}` vectors in `negative_fail_closed.json`.

#### R4. Product Policies Strictly Inside `AdmissionPolicy`

- **Authority**: ADR-0001 D3 (L70–84, L108), `schemas/com_aimpact_genui.json`, `docs/authoring.md`.
- **Ruling**: Three canonical profiles are covered by positive and negative vectors:
  1. **`default_a2ui`**: Pure A2UI v1.0 protocol defaults (DAG allowed, dataModel prefill allowed, arbitrary valid `@path`, media & links allowed, `sendDataModel: true` allowed).
  2. **`excelrs_strict`**: Strict tree (`allowSharedChildren: false`), no model prefill (`allowDataModelPrefill: false`), 14 standard + form component allow-list (banning `Image`/`Video`/`AudioPlayer`/`Link`), structural ceilings (`maxComponents`, `maxDepth`, `maxTextBytes`), external URL ban (`allowExternalUrls: false`), `/ui/` input prefix restriction, and `oneShotSubmitLock: true`.
  3. **`com_aimpact_genui`**: Host-binding profile enforcing `/ui/*` input paths, read-only `/bindings/*` and `/status/*`, model-channel member allow-list (no `dataModel`/`updateDataModel`/`@checks`/`@metadata.extensions`/`action.functionCall` unless opted in), `hostBound` snapshot trust & template exclusion, `card` vs `report` component role restrictions, zero `@call` in `report`, `text_markup` rejection on raw HTML, and `sendDataModel: false`.
- **Fail-closed invariant**: No `AdmissionPolicy` profile may relax Tier 1–2 protocol rules. Bare `{path}`, undeclared unknown fields, bare legacy mixins, unknown single-`@` keys, non-`"1.0"` envelopes, invalid RFC 6901 escapes, and prototype segments fail closed under every profile (`negative_fail_closed.json`).

#### R5. Cross-Catalog `visibleWhen` (`select`) and External `ReaderState`

- **Authority**: Tier 3 (`schemas/visible-when.json`, `docs/authoring.md` L45–63, ADR-0001 D4 L85–90, `src/core/select/index.ts`, `src/reader-state/index.ts`).
- **Ruling**:
  - `isVisible`: absent `visibleWhen` shows; missing filter in selection hides; matching literal value in `in` shows; prototype-safe key lookup (`__proto__`, `constructor` never collide).
  - `visibleIds`: traverses from `root`; a hidden parent hides all descendants reachable only through it; in a DAG, a shared child is visible iff at least one visible parent reaches it and its own rule holds.
  - `collectFilters`, `selectionOf`, `enumerateSelections`: preserve component order, keep stored choice iff still a valid option else fall back to `defaultValue`, and enumerate cartesian combinations (`[{}]` when no filters).
  - `ReaderStateStore`: component values (`Tabs` active index, `FilterBar` choice, `Confirm` cancelled state) isolate by `(botId, itemKey, componentId)` and revalidate across `rev` (dropping out-of-bounds tabs, removed options, or removed components); `/ui` drafts isolate by `(botId, itemKey, rev)`, persist across unmount/remount at the same `rev`, and drop/evict on `rev` change.

---

## 3. Suite Layout & Cross-Language Runner Conventions

| File | Kind(s) | Purpose |
|---|---|---|
| `schema.json` | JSON Schema Draft 2020-12 | Closed schema for all vector suite files |
| `ts_gaps.schema.json` | JSON Schema Draft 2020-12 | Closed schema for `ts_gaps.json` |
| `ts_gaps.json` | Gap registry | Explicit, auditable list of legacy TS gaps vs adjudicated target semantics |
| `validation_topology.json` | `message_validation` | R1 DAG & duplicate-definition rules, R2 single-message vs two-stage batch validation, depth/cycles/composition |
| `data_model_binding.json` | `data_model_ops`, `two_way_binding` | R3 RFC 6901 escapes/deletion/errors, path resolution, live two-way binding & profile write guards |
| `visible_when.json` | `visible_when_select` | R5 `isVisible`, `visibleIds`, `collectFilters`, `selectionOf`, `enumerateSelections`, `filter_empty_container` |
| `reader_state.json` | `reader_state` | R5 isolation, tab/filter/confirm revalidation across `rev`, `/ui` draft retention vs reset |
| `admission_policy.json` | `admission_policy` | R1/R3/R4 positive & negative cases across `default_a2ui`, `excelrs_strict`, `com_aimpact_genui` |
| `negative_fail_closed.json` | `message_validation`, `admission_policy` | Explicit fail-closed vectors for bare `{path}`, undeclared fields, legacy mixins, unknown `@` keys, forbidden policy constructs |

### Cross-Language Conventions (for P1/P5 Rust Runners)

1. **Depth indexing (`AdmissionPolicy.maxDepth` vs A2UI `MAX_GLOBAL_DEPTH`)**:
   - **`AdmissionPolicy.maxDepth`** is **1-indexed node depth** (`root = 1`, matching `src/host/presentation/policy.ts` L306): `root -> mid -> leaf` has node depth 3, so `maxDepth: 2` rejects `leaf` (`policy_excelrs_strict_rejects_max_depth_exceeded`).
   - **A2UI v1.0 `MAX_GLOBAL_DEPTH = 50`** is **0-indexed edge depth** (`root = 0`, matching `src/host/admission/topology.ts` L477 and upstream `validator_v1_0.yaml` L553–744): a chain of 52 components (`root -> n1 -> ... -> n51`) has edge depth `51 > 50` and rejects with `RecursionError` (`v1_topology_depth_limit_exceeded_reject`).
2. **Stateful `AdmissionPolicyVector` with `interactionSteps`**:
   - When `interactionSteps` is present (e.g. `policy_excelrs_strict_one_shot_submit_lock_blocks_resubmit`), initial admission of `submission` MUST succeed (`ok: true`).
   - Runners then execute each step in `interactionSteps` sequentially and assert that whether the operation is permitted equals `step.expectAllowed`.
   - Top-level `expect` (`ok: false`, `reasonKind: "policy_one_shot_submit_lock"`) summarizes the policy rejection triggered by the disallowed post-accept steps.

---

## 4. Explicit Current TypeScript Gaps (`ts_gaps.json`)

The TS runner executes **every** vector in every suite without weakening assertions:
- Any vector **not** listed in `ts_gaps.json` MUST pass its full adjudicated assertion; any divergence fails CI immediately.
- Any vector **listed** in `ts_gaps.json` MUST still execute and reproduce its exact `observedTsOutcome`; a stale or mismatched gap fails CI immediately.
- Future Rust `gen-ui-core` (`#63`) and `gen-ui-host` (`#65`) ignore `ts_gaps.json` and MUST pass **100%** of all vectors with zero gaps.

| Gap Code | Owner | Vectors | Summary |
|---|---|---|---|
| `ts_missing_two_stage_batch_boundary` | `#63` | `v1_r2_two_stage_batch_forward_ref_completed_accept`, `v1_r2_two_stage_batch_out_of_order_child_before_root_accept`, `v1_r2_two_stage_batch_unresolved_dangling_at_boundary_reject` | `src/host/admission/v1-validator.ts` runs strict topology checks per message instead of exposing a two-stage batch commit boundary. |
| `ts_missing_two_stage_boundary_changed_set` | `#63` | `v1_r2_two_stage_parent_rewrite_retains_prior_detached_accept` | `src/host/admission/topology.ts` checks reachability over all committed components rather than only components added/replaced since the last boundary (`a2ui_core.blueprint.md` L973). |
| `ts_missing_admission_policy_strict_tree` | `#65` | `policy_excelrs_strict_rejects_duplicate_child_within_parent`, `policy_excelrs_strict_rejects_shared_child_across_parents` | Legacy TS `PresentationPolicy` has no declarative `allowSharedChildren: false` strict-tree check. |
| `ts_missing_admission_policy_max_text_bytes` | `#65` | `policy_excelrs_strict_rejects_max_text_bytes_exceeded` | Legacy TS `PresentationLimits` has `maxPayloadBytes` but no declarative per-text `maxTextBytes` ceiling. |
| `ts_missing_admission_policy_url_ban` | `#65` | `policy_excelrs_strict_rejects_external_url_by_url_policy` | Legacy TS has no declarative `allowExternalUrls: false` / URL-scheme check in UI-free admission. |
| `ts_missing_admission_policy_one_shot_submit_lock` | `#65` | `policy_excelrs_strict_one_shot_submit_lock_blocks_resubmit` | Legacy TS locks form inputs only inside NSH TSX (`catalogs/standard/nsh/catalog.tsx`), with no UI-free `AdmissionPolicy` one-shot submit lock state machine. |

---

## 5. Running the Suite

- **Conformance validation (upstream `a2ui@5086aa3` + cross-language vectors + Draft 2020-12 schema check)**:
  ```bash
  npm run test:conformance:validation
  ```
- **UI-free Host suite on Node, Bun, and Cloudflare `workerd` (with cross-runtime `ParityFingerprint`)**:
  ```bash
  npm run test:host:node
  npm run test:host:bun
  npm run test:host:workerd
  ```
- **Standard catalog, `visibleWhen` (`select`), and `ReaderState` vectors**:
  ```bash
  npm run test:catalogs:standard
  ```
