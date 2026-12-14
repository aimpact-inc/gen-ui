import {
  CoreDataModel,
  CoreSurfaceValidator,
  ReaderStateStore,
  collectFilters,
  enumerateSelections,
  isVisible,
  jsonDeepEqual,
  selectionOf,
  validateValueAgainstSchema,
  validateVisibleWhen,
  visibleIds,
  type CatalogDefinition,
  type CoreError,
  type JsonSchema,
  type SelectComponent,
  type VisibleWhen,
} from "../../../packages/host/src/index.ts";
import type { SuiteReport, TestCaseResult } from "./admission-suite.ts";

export type CatalogKey = "standard" | "basic" | "fin-ui";
export type ProfileName = "default_a2ui" | "excelrs_strict" | "host_bound_genui";

export interface AdmissionPolicyProfile {
  readonly allow_shared_children: boolean;
  readonly max_components: number | null;
  readonly max_depth: number | null;
  readonly max_text_bytes: number | null;
  readonly allowed_components: readonly string[] | null;
  readonly disallow_media_and_urls: boolean;
  readonly allow_data_model_prefill: boolean;
  readonly allow_update_data_model: boolean;
  readonly writable_path_prefixes: readonly string[] | null;
  readonly forbidden_write_prefixes: readonly string[];
  readonly require_inputs_in_form: boolean;
  readonly forbid_nested_forms: boolean;
  readonly require_unique_input_paths: boolean;
  readonly one_shot_submit_lock: boolean;
}

export interface PolicyCatalogDoc {
  readonly schema_version: string;
  readonly profiles: Readonly<Record<ProfileName, AdmissionPolicyProfile>>;
}

export interface PolicySpec {
  readonly profile: ProfileName;
  readonly overrides?: Partial<AdmissionPolicyProfile>;
}

export type OutcomeExpect =
  | { readonly ok: true; readonly rev?: number }
  | { readonly ok: false; readonly error_kind: string };

export interface VectorBase {
  readonly id: string;
  readonly kind: string;
  readonly description: string;
  readonly authority_tier: number;
  readonly authority_ref: string;
  readonly ruling: string;
}

export interface ValidationBatchStep {
  readonly messages: readonly unknown[];
  readonly integrity_boundary: boolean;
  readonly expect: OutcomeExpect;
}

export interface ValidationBatchVector extends VectorBase {
  readonly kind: "validation_batch";
  readonly catalogs: readonly CatalogKey[];
  readonly mode: "two_stage" | "single_message_strict";
  readonly policy?: PolicySpec;
  readonly steps: readonly ValidationBatchStep[];
}

export type DataModelStep =
  | {
      readonly op: "update_data_model";
      readonly path: string;
      readonly value: unknown;
      readonly expect: OutcomeExpect;
    }
  | {
      readonly op: "input_write";
      readonly path: string;
      readonly value: unknown;
      readonly expect: OutcomeExpect;
    }
  | {
      readonly op: "read_path";
      readonly path: string;
      readonly context_path?: string;
      readonly expect_value?: unknown;
      readonly expect_absent?: true;
      readonly expect_error?: { readonly error_kind: string };
    }
  | {
      readonly op: "expect_data_model";
      readonly expected: Record<string, unknown>;
    };

export interface DataModelBindingVector extends VectorBase {
  readonly kind: "data_model_binding";
  readonly policy?: PolicySpec;
  readonly initial_data_model: Record<string, unknown>;
  readonly steps: readonly DataModelStep[];
}

export interface VisibleWhenSelectVector extends VectorBase {
  readonly kind: "visible_when_select";
  readonly operation:
    | "is_visible"
    | "visible_ids"
    | "collect_filters"
    | "selection_of"
    | "enumerate_selections"
    | "validate_schema";
  readonly visible_when?: unknown;
  readonly selection?: Readonly<Record<string, string>>;
  readonly components?: readonly SelectComponent[];
  readonly root_id?: string;
  readonly stored?: Readonly<Record<string, unknown>>;
  readonly expect_bool?: boolean;
  readonly expect_ids?: readonly string[];
  readonly expect_filters?: readonly {
    readonly filter_id: string;
    readonly default_value: string;
    readonly values: readonly string[];
  }[];
  readonly expect_selection?: Readonly<Record<string, string>>;
  readonly expect_selections?: readonly Readonly<Record<string, string>>[];
  readonly expect?: OutcomeExpect;
}

export type ReaderStateStep =
  | {
      readonly op: "set_component";
      readonly bot_id: string;
      readonly item_key: string;
      readonly component_id: string;
      readonly value: unknown;
    }
  | {
      readonly op: "get_component";
      readonly bot_id: string;
      readonly item_key: string;
      readonly component_id: string;
      readonly expect_value?: unknown;
      readonly expect_absent?: true;
    }
  | {
      readonly op: "revalidate_rev";
      readonly bot_id: string;
      readonly item_key: string;
      readonly components: readonly Record<string, unknown>[];
    }
  | {
      readonly op: "set_ui_draft";
      readonly bot_id: string;
      readonly item_key: string;
      readonly rev: number;
      readonly ui: unknown;
    }
  | {
      readonly op: "get_ui_draft";
      readonly bot_id: string;
      readonly item_key: string;
      readonly rev: number;
      readonly expect_value?: unknown;
      readonly expect_absent?: true;
    };

export interface ReaderStateVector extends VectorBase {
  readonly kind: "reader_state";
  readonly steps: readonly ReaderStateStep[];
}

export type PolicySubmitStep =
  | {
      readonly op: "present";
      readonly messages: readonly unknown[];
      readonly expect: OutcomeExpect;
    }
  | {
      readonly op: "submit";
      readonly surface_id: string;
      readonly rev: number;
      readonly component_id: string;
      readonly values: Readonly<Record<string, unknown>>;
      readonly expect: OutcomeExpect;
    }
  | {
      readonly op: "dismiss";
      readonly surface_id: string;
      readonly rev: number;
      readonly component_id: string;
      readonly expect: OutcomeExpect;
    };

export interface PolicySubmitSessionVector extends VectorBase {
  readonly kind: "policy_submit_session";
  readonly catalogs: readonly CatalogKey[];
  readonly policy: PolicySpec;
  readonly steps: readonly PolicySubmitStep[];
}

export type SemanticVector =
  | ValidationBatchVector
  | DataModelBindingVector
  | VisibleWhenSelectVector
  | ReaderStateVector
  | PolicySubmitSessionVector;

export interface VectorSuiteDoc {
  readonly schema_version: string;
  readonly suite: string;
  readonly description: string;
  readonly authority_order: readonly string[];
  readonly vectors: readonly SemanticVector[];
}

export interface SemanticVectorFixtures {
  readonly vectorSchema: JsonSchema;
  readonly visibleWhenSchema: JsonSchema;
  readonly policies: PolicyCatalogDoc;
  /** Raw JSON strings so keys like "__proto__" stay own properties even after esbuild bundling. */
  readonly suiteJsonTexts: readonly string[];
  readonly catalogs: Readonly<Record<CatalogKey, CatalogDefinition>>;
}

export interface SemanticVectorReport extends SuiteReport {
  readonly recordedTsGaps: readonly {
    readonly vectorId: string;
    readonly stepIndex: number;
    readonly tracking: string;
    readonly reason: string;
  }[];
}

const ERROR_CODE_TO_KIND: Readonly<Record<string, string>> = {
  schema_invalid: "schema_invalid",
  legacy_binding_syntax: "schema_invalid",
  expression_error: "schema_invalid",
  unknown_component: "unknown_component",
  catalog_not_installed: "unknown_catalog",
  duplicate_component_id: "duplicate_component_id",
  missing_root: "missing_root",
  dangling_reference: "dangling_reference",
  self_reference: "cycle_detected",
  circular_reference: "cycle_detected",
  orphan_component: "orphan_component",
  max_depth_exceeded: "recursion_limit",
  policy_max_depth_exceeded: "policy_max_depth",
  surface_already_exists: "surface_lifecycle",
  surface_not_found: "surface_lifecycle",
  unallowed_parent: "composition_violation",
  unallowed_child: "composition_violation",
  invalid_pointer: "invalid_pointer",
  forbidden_path_segment: "invalid_pointer",
  data_model_error: "data_model_error",
  shared_child_forbidden: "policy_shared_child",
  duplicate_child_in_parent: "policy_shared_child",
  max_components_exceeded: "policy_max_components",
  max_messages_exceeded: "policy_max_components",
  max_text_bytes_exceeded: "policy_max_text_bytes",
  component_not_allowed: "policy_disallowed_component",
  media_or_url_forbidden: "policy_media_or_url_disallowed",
  prefill_forbidden: "policy_prefill_disallowed",
  write_path_forbidden: "policy_write_path_disallowed",
  input_outside_form: "policy_form_constraint",
  nested_form_forbidden: "policy_form_constraint",
  duplicate_input_path: "policy_form_constraint",
  submit_locked: "policy_one_shot_locked",
  stale_revision: "policy_stale_revision",
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function mapCoreErrorKind(err: CoreError): string {
  return ERROR_CODE_TO_KIND[err.code] ?? err.code;
}

function resolvePolicyArg(policies: PolicyCatalogDoc, spec?: PolicySpec): unknown {
  if (!spec) return undefined;
  const base = policies.profiles[spec.profile];
  assert(base !== undefined, `Unknown policy profile "${String(spec.profile)}"`);
  // Pass { profile, overrides } so Rust's fail-closed override validation runs inside WASM.
  return spec.overrides ? spec : base;
}

function splitCatalogSpecs(
  keys: readonly CatalogKey[],
  catalogDefs: Readonly<Record<CatalogKey, CatalogDefinition>>,
): { readonly catalogs: CatalogDefinition[]; readonly includeStandard: boolean } {
  const catalogs: CatalogDefinition[] = [];
  let includeStandard = false;
  for (const key of keys) {
    if (key === "standard") {
      includeStandard = true;
    } else {
      const def = catalogDefs[key];
      assert(def !== undefined, `Missing catalog definition for key "${key}"`);
      catalogs.push(def);
    }
  }
  return { catalogs, includeStandard };
}

function assertOutcome(
  vectorId: string,
  stepIndex: number,
  expected: OutcomeExpect,
  actual:
    | { readonly ok: true; readonly rev?: number }
    | { readonly ok: false; readonly errors: readonly CoreError[] },
  parityLog: string[],
): void {
  if (expected.ok) {
    assert(
      actual.ok,
      `${vectorId}[${stepIndex}]: expected ok=true, got errors=${JSON.stringify(actual.ok ? [] : actual.errors)}`,
    );
    if (expected.rev !== undefined) {
      assert(
        actual.rev === expected.rev,
        `${vectorId}[${stepIndex}]: expected rev=${expected.rev}, got rev=${String(actual.rev)}`,
      );
    }
    parityLog.push(`vec:${vectorId}[${stepIndex}]=>ok:${String(actual.rev ?? "-")}`);
    return;
  }

  assert(
    !actual.ok,
    `${vectorId}[${stepIndex}]: expected error_kind="${expected.error_kind}", got ok=true`,
  );
  const kinds = actual.errors.map(mapCoreErrorKind);
  assert(
    kinds.includes(expected.error_kind),
    `${vectorId}[${stepIndex}]: expected error_kind="${expected.error_kind}", got kinds=${JSON.stringify(kinds)} errors=${JSON.stringify(actual.errors)}`,
  );
  parityLog.push(`vec:${vectorId}[${stepIndex}]=>${expected.error_kind}`);
}

/**
 * Executes 100% of the P0 cross-language semantic vector suites against the single-authority
 * Rust/WASM engine (`packages/host` -> `gen-ui-wasm` -> `gen-ui-core`) across Node, Bun, and
 * `workerd` with ZERO divergences.
 */
export function runSemanticVectorSuite(
  runtime: string,
  fixtures: SemanticVectorFixtures,
): SemanticVectorReport {
  const results: TestCaseResult[] = [];
  const parityLog: string[] = [];

  function runCase(name: string, fn: () => void): void {
    try {
      fn();
      results.push({ name, passed: true });
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const parsedSuites: VectorSuiteDoc[] = [];
  const seenVectorIds = new Set<string>();

  for (let i = 0; i < fixtures.suiteJsonTexts.length; i += 1) {
    const rawText = fixtures.suiteJsonTexts[i]!;
    const suiteDoc = JSON.parse(rawText) as VectorSuiteDoc;
    parsedSuites.push(suiteDoc);

    runCase(`schema.${suiteDoc.suite}`, () => {
      const schemaErrs = validateValueAgainstSchema(suiteDoc, fixtures.vectorSchema);
      assert(
        schemaErrs.length === 0,
        `Suite "${suiteDoc.suite}" failed conformance/vectors/schema.json: ${JSON.stringify(schemaErrs.slice(0, 3))}`,
      );
      for (const vec of suiteDoc.vectors) {
        assert(!seenVectorIds.has(vec.id), `Duplicate vector id "${vec.id}"`);
        seenVectorIds.add(vec.id);
      }
      parityLog.push(`vec-schema:${suiteDoc.suite}=>ok:${suiteDoc.vectors.length}`);
    });
  }

  for (const suiteDoc of parsedSuites) {
    for (const vec of suiteDoc.vectors) {
      runCase(`vector.${vec.id}`, () => {
        if (vec.kind === "validation_batch") {
          const { catalogs, includeStandard } = splitCatalogSpecs(vec.catalogs, fixtures.catalogs);
          const policy = resolvePolicyArg(fixtures.policies, vec.policy);
          const created = CoreSurfaceValidator.create({ catalogs, includeStandard, policy });
          if (!created.ok) {
            assertOutcome(vec.id, 0, vec.steps[0]!.expect, created, parityLog);
            return;
          }
          try {
            for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
              const step = vec.steps[sIdx]!;
              const res = created.validator.processBatch(
                step.messages,
                vec.mode,
                step.integrity_boundary,
              );
              assertOutcome(vec.id, sIdx, step.expect, res, parityLog);
            }
          } finally {
            created.validator.free();
          }
          return;
        }

        if (vec.kind === "data_model_binding") {
          const policy = resolvePolicyArg(fixtures.policies, vec.policy);
          const dm = new CoreDataModel(vec.initial_data_model, policy);
          try {
            for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
              const step = vec.steps[sIdx]!;
              if (step.op === "update_data_model") {
                const res = dm.updateDataModel(step.path, step.value);
                assertOutcome(vec.id, sIdx, step.expect, res, parityLog);
              } else if (step.op === "input_write") {
                const res = dm.inputWrite(step.path, step.value);
                assertOutcome(vec.id, sIdx, step.expect, res, parityLog);
              } else if (step.op === "read_path") {
                const res = dm.readPath(step.path, step.context_path);
                if (step.expect_error) {
                  assert(!res.ok, `${vec.id}[${sIdx}]: expected read_path error ${step.expect_error.error_kind}`);
                  const kinds = res.errors.map(mapCoreErrorKind);
                  assert(
                    kinds.includes(step.expect_error.error_kind),
                    `${vec.id}[${sIdx}]: expected error ${step.expect_error.error_kind}, got ${JSON.stringify(kinds)}`,
                  );
                  parityLog.push(`vec:${vec.id}[${sIdx}]=>${step.expect_error.error_kind}`);
                } else if (step.expect_absent) {
                  assert(
                    res.ok && !res.present,
                    `${vec.id}[${sIdx}]: expected absent at "${step.path}", got ${JSON.stringify(res)}`,
                  );
                  parityLog.push(`vec:${vec.id}[${sIdx}]=>read_absent`);
                } else {
                  assert(
                    res.ok && res.present && jsonDeepEqual(res.value, step.expect_value),
                    `${vec.id}[${sIdx}]: at "${step.path}" expected ${JSON.stringify(step.expect_value)}, got ${JSON.stringify(res)}`,
                  );
                  parityLog.push(`vec:${vec.id}[${sIdx}]=>read_ok`);
                }
              } else if (step.op === "expect_data_model") {
                const snap = dm.snapshot();
                assert(
                  jsonDeepEqual(snap, step.expected),
                  `${vec.id}[${sIdx}]: data model mismatch — expected ${JSON.stringify(step.expected)}, got ${JSON.stringify(snap)}`,
                );
                parityLog.push(`vec:${vec.id}[${sIdx}]=>dm_ok`);
              }
            }
          } finally {
            dm.free();
          }
          return;
        }

        if (vec.kind === "visible_when_select") {
          if (vec.operation === "is_visible") {
            const actual = isVisible(
              (vec.visible_when ?? undefined) as VisibleWhen | undefined,
              vec.selection ?? {},
            );
            assert(
              actual === vec.expect_bool,
              `${vec.id}: isVisible expected ${String(vec.expect_bool)}, got ${String(actual)}`,
            );
            parityLog.push(`vec:${vec.id}=>${String(actual)}`);
          } else if (vec.operation === "visible_ids") {
            const ids = Array.from(
              visibleIds(vec.components ?? [], vec.selection ?? {}, vec.root_id ?? "root"),
            ).sort();
            assert(
              jsonDeepEqual(ids, vec.expect_ids),
              `${vec.id}: visibleIds expected ${JSON.stringify(vec.expect_ids)}, got ${JSON.stringify(ids)}`,
            );
            parityLog.push(`vec:${vec.id}=>${ids.join(",")}`);
          } else if (vec.operation === "collect_filters") {
            const filters = collectFilters(vec.components ?? []).map((f) => ({
              filter_id: f.filterId,
              default_value: f.defaultValue,
              values: f.values,
            }));
            assert(
              jsonDeepEqual(filters, vec.expect_filters),
              `${vec.id}: collectFilters expected ${JSON.stringify(vec.expect_filters)}, got ${JSON.stringify(filters)}`,
            );
            parityLog.push(`vec:${vec.id}=>filters:${filters.length}`);
          } else if (vec.operation === "selection_of") {
            const stored = vec.stored ?? {};
            const sel = selectionOf(vec.components ?? [], (id) =>
              Object.hasOwn(stored, id) ? stored[id] : undefined,
            );
            const plainSel = Object.fromEntries(Object.entries(sel));
            assert(
              jsonDeepEqual(plainSel, vec.expect_selection),
              `${vec.id}: selectionOf expected ${JSON.stringify(vec.expect_selection)}, got ${JSON.stringify(plainSel)}`,
            );
            parityLog.push(`vec:${vec.id}=>sel_ok`);
          } else if (vec.operation === "enumerate_selections") {
            const enumerated = enumerateSelections(collectFilters(vec.components ?? []));
            assert(
              jsonDeepEqual(enumerated, vec.expect_selections),
              `${vec.id}: enumerateSelections expected ${JSON.stringify(vec.expect_selections)}, got ${JSON.stringify(enumerated)}`,
            );
            parityLog.push(`vec:${vec.id}=>enum:${enumerated.length}`);
          } else if (vec.operation === "validate_schema") {
            const coreRes = validateVisibleWhen(vec.visible_when);
            assertOutcome(vec.id, 0, vec.expect!, coreRes, parityLog);
            const schemaErrs = validateValueAgainstSchema(
              vec.visible_when,
              fixtures.visibleWhenSchema,
            );
            assert(
              (schemaErrs.length === 0) === vec.expect!.ok,
              `${vec.id}: JSON Schema visible-when check disagreed with core validateVisibleWhen`,
            );
          }
          return;
        }

        if (vec.kind === "reader_state") {
          const store = new ReaderStateStore();
          try {
            for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
              const step = vec.steps[sIdx]!;
              if (step.op === "set_component") {
                store.set(step.bot_id, step.item_key, step.component_id, step.value);
              } else if (step.op === "get_component") {
                const val = store.get(step.bot_id, step.item_key, step.component_id);
                if (step.expect_absent) {
                  assert(
                    val === undefined,
                    `${vec.id}[${sIdx}]: expected absent, got ${JSON.stringify(val)}`,
                  );
                } else {
                  assert(
                    jsonDeepEqual(val, step.expect_value),
                    `${vec.id}[${sIdx}]: expected ${JSON.stringify(step.expect_value)}, got ${JSON.stringify(val)}`,
                  );
                }
              } else if (step.op === "revalidate_rev") {
                store.revalidateComponents(step.bot_id, step.item_key, step.components);
              } else if (step.op === "set_ui_draft") {
                store.setUiDraft(step.bot_id, step.item_key, step.rev, step.ui);
              } else if (step.op === "get_ui_draft") {
                const draft = store.uiDraft(step.bot_id, step.item_key, step.rev);
                if (step.expect_absent) {
                  assert(
                    draft === undefined,
                    `${vec.id}[${sIdx}]: expected absent draft, got ${JSON.stringify(draft)}`,
                  );
                } else {
                  assert(
                    jsonDeepEqual(draft, step.expect_value),
                    `${vec.id}[${sIdx}]: expected draft ${JSON.stringify(step.expect_value)}, got ${JSON.stringify(draft)}`,
                  );
                }
              }
            }
          } finally {
            store.free();
          }
          parityLog.push(`vec:${vec.id}=>rs_ok`);
          return;
        }

        if (vec.kind === "policy_submit_session") {
          const { catalogs, includeStandard } = splitCatalogSpecs(vec.catalogs, fixtures.catalogs);
          const policy = resolvePolicyArg(fixtures.policies, vec.policy);
          const created = CoreSurfaceValidator.create({ catalogs, includeStandard, policy });
          assert(created.ok, `${vec.id}: CoreSurfaceValidator.create failed: ${JSON.stringify(created.ok ? [] : created.errors)}`);
          const { validator } = created;
          try {
            for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
              const step = vec.steps[sIdx]!;
              if (step.op === "present") {
                const res = validator.processBatch(step.messages, "two_stage", true);
                assertOutcome(vec.id, sIdx, step.expect, res, parityLog);
              } else if (step.op === "submit") {
                const res = validator.submit(
                  step.surface_id,
                  step.rev,
                  step.component_id,
                  step.values,
                );
                assertOutcome(vec.id, sIdx, step.expect, res, parityLog);
              } else if (step.op === "dismiss") {
                const res = validator.dismiss(step.surface_id, step.rev, step.component_id);
                assertOutcome(vec.id, sIdx, step.expect, res, parityLog);
              }
            }
          } finally {
            validator.free();
          }
        }
      });
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    runtime,
    passed,
    failed,
    results,
    recordedTsGaps: [],
    parityFingerprint: parityLog.join("|"),
  };
}
