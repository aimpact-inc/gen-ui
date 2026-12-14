import {
  A2uiV1MessageValidator,
  checkComponentChannelRules,
  checkModelChannelMembers,
  checkPresentationComponents,
  checkSurfaceStructuralLimits,
  createPresentationPolicy,
  jsonDeepEqual,
  parseUiInputPath,
  registerV1Catalog,
  STRICT_VALIDATION_CONFIG,
  validateValueAgainstSchema,
  type A2uiMessageValidationError,
  type AllowedPolicyMember,
  type AdmissionError,
  type CatalogDefinition,
  type ComponentInstance,
  type JsonSchema,
  type RegisteredCatalog,
  type ValidationConfig,
} from "../../../packages/host/src/index.ts";
import {
  collectFilters,
  enumerateSelections,
  filterValueOf,
  isVisible,
  selectionOf,
  visibleIds,
  type SelectComponent,
  type VisibleWhen,
} from "../../../src/core/select/index.ts";
import { ReaderStateStore } from "../../../src/reader-state/index.ts";
import { DataModelError, resolveDataPath, SurfaceDataModel } from "../../../src/renderer/core/data-model.ts";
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

export interface RecordedTsDivergence {
  readonly vector_id: string;
  readonly step_index: number;
  readonly canonical_expect: OutcomeExpect;
  readonly observed_ts_outcome: OutcomeExpect;
  readonly reason: string;
  readonly tracking: string;
}

export interface TsDivergencesDoc {
  readonly schema_version: string;
  readonly divergences: readonly RecordedTsDivergence[];
}

export interface SemanticVectorFixtures {
  readonly vectorSchema: JsonSchema;
  readonly visibleWhenSchema: JsonSchema;
  readonly policies: PolicyCatalogDoc;
  readonly tsDivergences: TsDivergencesDoc;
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

const PHASE1_VALIDATION_CONFIG: ValidationConfig = {
  allowDanglingReferences: true,
  allowMissingRoot: true,
  allowOrphanComponents: true,
  allowUnknownElements: false,
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function resolvePolicy(
  policies: PolicyCatalogDoc,
  spec?: PolicySpec,
): AdmissionPolicyProfile {
  const base = policies.profiles[spec?.profile ?? "default_a2ui"];
  assert(base !== undefined, `Unknown policy profile "${String(spec?.profile)}"`);
  return spec?.overrides ? { ...base, ...spec.overrides } : base;
}

function mapValidatorErrorToKind(errors: readonly A2uiMessageValidationError[]): string {
  for (const err of errors) {
    const msg = err.message;
    if (msg.includes("Duplicate component ID")) return "duplicate_component_id";
    if (msg.includes("Missing root component")) return "missing_root";
    if (msg.includes("Dangling reference")) return "dangling_reference";
    if (msg.includes("Self-reference detected") || msg.includes("Circular component reference")) {
      return "cycle_detected";
    }
    if (msg.includes("is not reachable from 'root'")) return "orphan_component";
    if (err.category === "RecursionError") return "recursion_limit";
    if (err.category === "CatalogError") return "unknown_catalog";
    if (msg.includes("Unknown component type")) return "unknown_component";
    if (msg.includes("does not allow child component") || msg.includes("is not allowed inside parent")) {
      return "composition_violation";
    }
    if (msg.includes("already exists") || msg.includes("non-existent or deleted surface")) {
      return "surface_lifecycle";
    }
    if (msg.includes("Invalid path syntax") || msg.includes("Forbidden path segment")) {
      return "invalid_pointer";
    }
  }
  return "schema_invalid";
}

function mapDataModelErrorToKind(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("Invalid JSON Pointer") || msg.includes("Forbidden path segment")) {
    return "invalid_pointer";
  }
  return "data_model_error";
}

function buildRegisteredCatalogs(
  keys: readonly CatalogKey[],
  catalogDefs: Readonly<Record<CatalogKey, CatalogDefinition>>,
): Map<string, RegisteredCatalog> {
  const map = new Map<string, RegisteredCatalog>();
  for (const key of keys) {
    const def = catalogDefs[key];
    assert(def !== undefined, `Missing catalog definition for key "${key}"`);
    const reg = registerV1Catalog(def);
    assert(reg.ok, `Catalog "${key}" failed registerV1Catalog: ${reg.ok ? "" : JSON.stringify(reg.errors)}`);
    map.set(reg.catalog.catalogId, reg.catalog);
  }
  return map;
}

function childIdsOfSelectComponent(comp: SelectComponent): readonly string[] {
  const out: string[] = [];
  if (typeof comp.child === "string") out.push(comp.child);
  if (Array.isArray(comp.children)) {
    for (const id of comp.children) {
      if (typeof id === "string") out.push(id);
    }
  } else if (
    comp.children &&
    typeof comp.children === "object" &&
    typeof (comp.children as { componentId?: unknown }).componentId === "string"
  ) {
    out.push((comp.children as { componentId: string }).componentId);
  }
  if (Array.isArray(comp.tabs)) {
    for (const tab of comp.tabs as readonly { child?: unknown }[]) {
      if (tab && typeof tab.child === "string") out.push(tab.child);
    }
  }
  return out;
}

/**
 * Evaluates a single validation_batch step against real legacy TS modules (`A2uiV1MessageValidator`,
 * `checkModelChannelMembers`, `checkComponentChannelRules`, `checkPresentationComponents`,
 * `checkSurfaceStructuralLimits`) without polyfilling missing Tier 5 AdmissionPolicy features.
 */
function runTsValidationBatchStep(
  validator: A2uiV1MessageValidator,
  surfaceSnapshots: Map<string, { defaultCatalogId: string; components: Map<string, ComponentInstance> }>,
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  mode: ValidationBatchVector["mode"],
  policy: AdmissionPolicyProfile,
  step: ValidationBatchStep,
): OutcomeExpect {
  const callCfg: ValidationConfig =
    mode === "two_stage" && !step.integrity_boundary
      ? PHASE1_VALIDATION_CONFIG
      : STRICT_VALIDATION_CONFIG;

  // 1. Existing TS model-channel prefill/updateDataModel policy checks (src/host/profile/channel.ts).
  if (!policy.allow_data_model_prefill || !policy.allow_update_data_model) {
    const allowedMembers = new Set<AllowedPolicyMember>();
    if (policy.allow_data_model_prefill) allowedMembers.add("createSurface.dataModel");
    if (policy.allow_update_data_model) allowedMembers.add("updateDataModel");
    for (const rawMsg of step.messages) {
      if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) continue;
      const msg = rawMsg as Record<string, unknown>;
      if (msg.createSurface && typeof msg.createSurface === "object" && "dataModel" in (msg.createSurface as object)) {
        const errs = checkModelChannelMembers({ createSurface: msg.createSurface }, { allowedMembers });
        if (errs.some((e) => e.code === "data_model_write")) {
          return { ok: false, error_kind: "policy_prefill_disallowed" };
        }
      }
      if ("updateDataModel" in msg) {
        const errs = checkModelChannelMembers({ updateDataModel: msg.updateDataModel }, { allowedMembers });
        if (errs.some((e) => e.code === "data_model_write")) {
          return { ok: false, error_kind: "policy_prefill_disallowed" };
        }
      }
    }
  }

  // 2. Existing TS A2UI v1.0 message & topology validator (src/host/admission/v1-validator.ts).
  const prepared = validator.prepareMessages(step.messages, callCfg);
  if (!prepared.ok) {
    return { ok: false, error_kind: mapValidatorErrorToKind(prepared.errors) };
  }

  // Build candidate snapshots for existing TS presentation & channel helpers.
  const nextSnapshots = new Map<string, { defaultCatalogId: string; components: Map<string, ComponentInstance> }>();
  for (const [sid, snap] of surfaceSnapshots.entries()) {
    nextSnapshots.set(sid, {
      defaultCatalogId: snap.defaultCatalogId,
      components: new Map(snap.components),
    });
  }

  const touchedSurfaces = new Set<string>();
  for (const rawMsg of step.messages) {
    const msg = rawMsg as Record<string, unknown>;
    if (msg.createSurface && typeof msg.createSurface === "object") {
      const cs = msg.createSurface as {
        surfaceId: string;
        catalogId?: string;
        components?: ComponentInstance[];
      };
      const comps = new Map<string, ComponentInstance>();
      for (const c of cs.components ?? []) comps.set(c.id, c);
      nextSnapshots.set(cs.surfaceId, {
        defaultCatalogId: cs.catalogId ?? "",
        components: comps,
      });
      touchedSurfaces.add(cs.surfaceId);
    } else if (msg.updateComponents && typeof msg.updateComponents === "object") {
      const uc = msg.updateComponents as {
        surfaceId: string;
        components: ComponentInstance[];
      };
      const snap = nextSnapshots.get(uc.surfaceId);
      if (snap) {
        for (const c of uc.components) snap.components.set(c.id, c);
        touchedSurfaces.add(uc.surfaceId);
      }
    } else if (msg.deleteSurface && typeof msg.deleteSurface === "object") {
      const ds = msg.deleteSurface as { surfaceId: string };
      nextSnapshots.delete(ds.surfaceId);
      touchedSurfaces.delete(ds.surfaceId);
    }
  }

  // 3. Existing TS host-bound /ui/ write-path rules (src/host/profile/channel.ts).
  const enforcesUiPrefix =
    policy.writable_path_prefixes?.includes("/ui/") ||
    policy.forbidden_write_prefixes.includes("/bindings/") ||
    policy.forbidden_write_prefixes.includes("/status/");
  if (enforcesUiPrefix && step.integrity_boundary) {
    for (const sid of touchedSurfaces) {
      const snap = nextSnapshots.get(sid);
      if (!snap) continue;
      const comps = Array.from(snap.components.values());
      const errs: AdmissionError[] = [];
      for (let i = 0; i < comps.length; i += 1) {
        const comp = comps[i]!;
        const catId = (typeof comp["@catalogId"] === "string" ? comp["@catalogId"] : snap.defaultCatalogId) || "";
        const cat = catalogs.get(catId);
        const def = cat?.components.get(comp.component);
        checkComponentChannelRules(comp, def, cat?.definition, `/components/${i}`, undefined, true, errs);
      }
      if (errs.some((e) => e.code === "data_model_write" || e.code === "input_path_outside_ui")) {
        return { ok: false, error_kind: "policy_write_path_disallowed" };
      }
    }
  }

  // 4. Existing TS presentation policy checks: allowed_components, max_components, max_depth
  //    (src/host/presentation/policy.ts).
  if (
    step.integrity_boundary &&
    (policy.allowed_components !== null || policy.max_components !== null || policy.max_depth !== null)
  ) {
    const presPolicy = createPresentationPolicy("card", {
      limits: {
        ...(policy.max_components !== null ? { maxComponents: policy.max_components } : {}),
        ...(policy.max_depth !== null ? { maxDepth: policy.max_depth } : {}),
      },
      ...(policy.allowed_components !== null
        ? { allowedComponents: new Set(policy.allowed_components) }
        : {}),
    });
    for (const sid of touchedSurfaces) {
      const snap = nextSnapshots.get(sid);
      if (!snap || snap.components.size === 0) continue;
      const comps = Array.from(snap.components.values());
      const compErrs = checkPresentationComponents(comps, catalogs, snap.defaultCatalogId, presPolicy);
      if (compErrs.length > 0) {
        return { ok: false, error_kind: "policy_disallowed_component" };
      }
      const limitErrs = checkSurfaceStructuralLimits({
        components: comps,
        catalogs,
        defaultCatalogId: snap.defaultCatalogId,
        policy: presPolicy,
      });
      if (limitErrs.length > 0) {
        const first = limitErrs[0]!;
        if (first.message.includes("Component count")) {
          return { ok: false, error_kind: "policy_max_components" };
        }
        if (first.message.includes("maxDepth")) {
          return { ok: false, error_kind: "policy_max_depth" };
        }
        return { ok: false, error_kind: "schema_invalid" };
      }
    }
  }

  prepared.commit();
  surfaceSnapshots.clear();
  for (const [k, v] of nextSnapshots.entries()) surfaceSnapshots.set(k, v);
  return { ok: true };
}

function outcomesMatch(actual: OutcomeExpect, expected: OutcomeExpect): boolean {
  if (actual.ok !== expected.ok) return false;
  if (actual.ok && expected.ok) {
    return expected.rev === undefined || actual.rev === expected.rev;
  }
  return !actual.ok && !expected.ok && actual.error_kind === expected.error_kind;
}

/**
 * Executes all P0 cross-language semantic vector suites against existing TypeScript modules
 * across Node, Bun, and workerd. Validates every suite against `conformance/vectors/schema.json`,
 * verifies every recorded TS divergence honestly, and fails closed on any unrecorded divergence
 * or stale divergence record.
 */
export function runSemanticVectorSuite(
  runtime: string,
  fixtures: SemanticVectorFixtures,
): SemanticVectorReport {
  const results: TestCaseResult[] = [];
  const parityLog: string[] = [];
  const recordedTsGaps: {
    readonly vectorId: string;
    readonly stepIndex: number;
    readonly tracking: string;
    readonly reason: string;
  }[] = [];

  const divergencesByKey = new Map<string, RecordedTsDivergence>();
  const matchedDivergences = new Set<string>();
  for (const div of fixtures.tsDivergences.divergences) {
    const key = `${div.vector_id}#${div.step_index}`;
    assert(!divergencesByKey.has(key), `Duplicate ts-divergences entry for ${key}`);
    divergencesByKey.set(key, div);
  }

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

  function checkOutcomeWithGapRegistry(
    vectorId: string,
    stepIndex: number,
    actual: OutcomeExpect,
    canonical: OutcomeExpect,
  ): "matched" | "recorded_gap" {
    const key = `${vectorId}#${stepIndex}`;
    const recorded = divergencesByKey.get(key);
    if (recorded) {
      assert(
        outcomesMatch(canonical, recorded.canonical_expect),
        `${vectorId}[${stepIndex}]: ts-divergences canonical_expect drifted from vector file`,
      );
      assert(
        !outcomesMatch(actual, canonical),
        `${vectorId}[${stepIndex}]: recorded TS gap is now fixed in TS — remove stale entry from ts-divergences.json`,
      );
      assert(
        outcomesMatch(actual, recorded.observed_ts_outcome),
        `${vectorId}[${stepIndex}]: TS gap changed — expected recorded ${JSON.stringify(recorded.observed_ts_outcome)}, got ${JSON.stringify(actual)}`,
      );
      matchedDivergences.add(key);
      recordedTsGaps.push({
        vectorId,
        stepIndex,
        tracking: recorded.tracking,
        reason: recorded.reason,
      });
      parityLog.push(
        `vec:${vectorId}[${stepIndex}]=>ts_gap:${actual.ok ? "ok" : actual.error_kind}`,
      );
      return "recorded_gap";
    }
    assert(
      outcomesMatch(actual, canonical),
      `${vectorId}[${stepIndex}]: unrecorded TS divergence — expected ${JSON.stringify(canonical)}, got ${JSON.stringify(actual)}`,
    );
    parityLog.push(`vec:${vectorId}[${stepIndex}]=>${actual.ok ? "ok" : actual.error_kind}`);
    return "matched";
  }

  for (const suiteDoc of parsedSuites) {
    for (const vec of suiteDoc.vectors) {
      runCase(`vector.${vec.id}`, () => {
        if (vec.kind === "validation_batch") {
          const catalogs = buildRegisteredCatalogs(vec.catalogs, fixtures.catalogs);
          const policy = resolvePolicy(fixtures.policies, vec.policy);
          const validator = new A2uiV1MessageValidator(catalogs, STRICT_VALIDATION_CONFIG);
          const surfaceSnapshots = new Map<
            string,
            { defaultCatalogId: string; components: Map<string, ComponentInstance> }
          >();

          for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
            const step = vec.steps[sIdx]!;
            const actual = runTsValidationBatchStep(
              validator,
              surfaceSnapshots,
              catalogs,
              vec.mode,
              policy,
              step,
            );
            const status = checkOutcomeWithGapRegistry(vec.id, sIdx, actual, step.expect);
            if (status === "recorded_gap") break;
          }
          return;
        }

        if (vec.kind === "data_model_binding") {
          const policy = resolvePolicy(fixtures.policies, vec.policy);
          const dm = new SurfaceDataModel(vec.initial_data_model);

          for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
            const step = vec.steps[sIdx]!;
            if (step.op === "update_data_model") {
              let actual: OutcomeExpect;
              if (!policy.allow_update_data_model) {
                const errs = checkModelChannelMembers({ updateDataModel: {} }, { allowedMembers: new Set() });
                actual = errs.some((e) => e.code === "data_model_write")
                  ? { ok: false, error_kind: "policy_prefill_disallowed" }
                  : { ok: true };
              } else {
                try {
                  dm.set(step.path, step.value);
                  actual = { ok: true };
                } catch (err) {
                  actual = { ok: false, error_kind: mapDataModelErrorToKind(err) };
                }
              }
              checkOutcomeWithGapRegistry(vec.id, sIdx, actual, step.expect);
            } else if (step.op === "input_write") {
              let actual: OutcomeExpect;
              const enforcesUiPrefix =
                policy.writable_path_prefixes?.includes("/ui/") ||
                policy.forbidden_write_prefixes.includes("/bindings/") ||
                policy.forbidden_write_prefixes.includes("/status/");
              if (enforcesUiPrefix) {
                const check = parseUiInputPath(step.path);
                if (!check.ok) {
                  actual = { ok: false, error_kind: "policy_write_path_disallowed" };
                } else {
                  try {
                    dm.set(step.path, step.value);
                    actual = { ok: true };
                  } catch (err) {
                    actual = { ok: false, error_kind: mapDataModelErrorToKind(err) };
                  }
                }
              } else {
                try {
                  dm.set(step.path, step.value);
                  actual = { ok: true };
                } catch (err) {
                  actual = { ok: false, error_kind: mapDataModelErrorToKind(err) };
                }
              }
              checkOutcomeWithGapRegistry(vec.id, sIdx, actual, step.expect);
            } else if (step.op === "read_path") {
              try {
                const resolved = resolveDataPath(step.path, step.context_path ?? "/");
                const val = dm.get(resolved);
                if (step.expect_error) {
                  throw new Error(
                    `${vec.id}[${sIdx}]: expected read error ${step.expect_error.error_kind}, got ${JSON.stringify(val)}`,
                  );
                }
                if (step.expect_absent) {
                  assert(val === undefined, `${vec.id}[${sIdx}]: expected absent at "${resolved}", got ${JSON.stringify(val)}`);
                } else {
                  assert(
                    jsonDeepEqual(val, step.expect_value),
                    `${vec.id}[${sIdx}]: at "${resolved}" expected ${JSON.stringify(step.expect_value)}, got ${JSON.stringify(val)}`,
                  );
                }
                parityLog.push(`vec:${vec.id}[${sIdx}]=>read_ok`);
              } catch (err) {
                if (step.expect_error && err instanceof DataModelError) {
                  const kind = mapDataModelErrorToKind(err);
                  assert(
                    kind === step.expect_error.error_kind,
                    `${vec.id}[${sIdx}]: expected error ${step.expect_error.error_kind}, got ${kind}`,
                  );
                  parityLog.push(`vec:${vec.id}[${sIdx}]=>${kind}`);
                } else {
                  throw err;
                }
              }
            } else if (step.op === "expect_data_model") {
              const root = dm.get("/");
              assert(
                jsonDeepEqual(root, step.expected),
                `${vec.id}[${sIdx}]: data model mismatch — expected ${JSON.stringify(step.expected)}, got ${JSON.stringify(root)}`,
              );
              parityLog.push(`vec:${vec.id}[${sIdx}]=>dm_ok`);
            }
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
              visibleIds(
                vec.components ?? [],
                vec.selection ?? {},
                childIdsOfSelectComponent,
                vec.root_id ?? "root",
              ),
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
            const errs = validateValueAgainstSchema(vec.visible_when, fixtures.visibleWhenSchema);
            const actual: OutcomeExpect =
              errs.length === 0 ? { ok: true } : { ok: false, error_kind: "schema_invalid" };
            checkOutcomeWithGapRegistry(vec.id, 0, actual, vec.expect!);
          }
          return;
        }

        if (vec.kind === "reader_state") {
          const store = new ReaderStateStore();
          for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
            const step = vec.steps[sIdx]!;
            if (step.op === "set_component") {
              store.set(step.bot_id, step.item_key, step.component_id, step.value);
            } else if (step.op === "get_component") {
              const val = store.get(step.bot_id, step.item_key, step.component_id);
              if (step.expect_absent) {
                assert(val === undefined, `${vec.id}[${sIdx}]: expected absent, got ${JSON.stringify(val)}`);
              } else {
                assert(
                  jsonDeepEqual(val, step.expect_value),
                  `${vec.id}[${sIdx}]: expected ${JSON.stringify(step.expect_value)}, got ${JSON.stringify(val)}`,
                );
              }
            } else if (step.op === "revalidate_rev") {
              const byId = new Map<string, Record<string, unknown>>();
              for (const comp of step.components) {
                if (typeof comp.id === "string") byId.set(comp.id, comp);
              }
              store.revalidate(step.bot_id, step.item_key, (componentId, value) => {
                const comp = byId.get(componentId);
                if (!comp) return undefined;
                if (comp.component === "Tabs") {
                  return typeof value === "number" &&
                    Number.isInteger(value) &&
                    value >= 0 &&
                    Array.isArray(comp.tabs) &&
                    value < comp.tabs.length
                    ? value
                    : undefined;
                }
                if (comp.component === "FilterBar") {
                  return filterValueOf(comp as unknown as SelectComponent, value) === value
                    ? value
                    : undefined;
                }
                if (comp.component === "Confirm") {
                  return value;
                }
                return undefined;
              });
            } else if (step.op === "set_ui_draft") {
              store.setUiDraft(step.bot_id, step.item_key, step.rev, step.ui);
            } else if (step.op === "get_ui_draft") {
              const draft = store.uiDraft(step.bot_id, step.item_key, step.rev);
              if (step.expect_absent) {
                assert(draft === undefined, `${vec.id}[${sIdx}]: expected absent draft, got ${JSON.stringify(draft)}`);
              } else {
                assert(
                  jsonDeepEqual(draft, step.expect_value),
                  `${vec.id}[${sIdx}]: expected draft ${JSON.stringify(step.expect_value)}, got ${JSON.stringify(draft)}`,
                );
              }
            }
          }
          parityLog.push(`vec:${vec.id}=>rs_ok`);
          return;
        }

        if (vec.kind === "policy_submit_session") {
          const catalogs = buildRegisteredCatalogs(vec.catalogs, fixtures.catalogs);
          const policy = resolvePolicy(fixtures.policies, vec.policy);
          const validator = new A2uiV1MessageValidator(catalogs, STRICT_VALIDATION_CONFIG);
          const surfaceSnapshots = new Map<
            string,
            { defaultCatalogId: string; components: Map<string, ComponentInstance> }
          >();
          let rev = 0;

          for (let sIdx = 0; sIdx < vec.steps.length; sIdx += 1) {
            const step = vec.steps[sIdx]!;
            if (step.op === "present") {
              const res = runTsValidationBatchStep(
                validator,
                surfaceSnapshots,
                catalogs,
                "two_stage",
                policy,
                { messages: step.messages, integrity_boundary: true, expect: step.expect },
              );
              const actual: OutcomeExpect = res.ok ? { ok: true, rev: ++rev } : res;
              const status = checkOutcomeWithGapRegistry(vec.id, sIdx, actual, step.expect);
              if (status === "recorded_gap") break;
            } else {
              // Legacy TS src/host/ has no stateful one-shot submit lock manager, so submit/dismiss
              // are unchecked (always ok) on legacy TS.
              const actual: OutcomeExpect = { ok: true };
              const status = checkOutcomeWithGapRegistry(vec.id, sIdx, actual, step.expect);
              if (status === "recorded_gap") break;
            }
          }
        }
      });
    }
  }

  runCase("ts_divergences.no_stale_entries", () => {
    const stale = Array.from(divergencesByKey.keys()).filter((k) => !matchedDivergences.has(k));
    assert(
      stale.length === 0,
      `Stale entries in conformance/vectors/ts-divergences.json never triggered: ${stale.join(", ")}`,
    );
    parityLog.push(`vec-gaps:${recordedTsGaps.length}`);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    runtime,
    passed,
    failed,
    results,
    recordedTsGaps,
    parityFingerprint: parityLog.join("|"),
  };
}
