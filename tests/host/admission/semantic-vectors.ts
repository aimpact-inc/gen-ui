import {
  ADMISSION_ERROR_CODES,
  A2uiV1MessageValidator,
  PRESENTATION_ERROR_CODES,
  admitModelSubmission,
  checkFilterEmptyContainers,
  checkPayloadBytesLimit,
  checkPresentationComponents,
  checkSurfaceStructuralLimits,
  createPresentationPolicy,
  jsonDeepEqual,
  registerCatalog,
  registerV1Catalog,
  validateFilterDeclarations,
  validateValueAgainstSchema,
  type A2uiMessageValidationError,
  type AdmissionError,
  type AllowedPolicyMember,
  type CatalogDefinition,
  type CheckTextHook,
  type ComponentInstance,
  type JsonSchema,
  type PresentationError,
  type RegisteredCatalog,
  type SnapshotValidator,
  type ValidationConfig,
} from "../../../src/host/index.ts";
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
import { CatalogRegistry } from "../../../src/registry/index.ts";
import type { ComponentImplementation } from "../../../src/renderer/component.ts";
import { createBasicCatalogFunctions } from "../../../src/renderer/core/basic-functions.ts";
import { resolveDataPath, SurfaceDataModel } from "../../../src/renderer/core/data-model.ts";
import {
  ResolvedBinding,
  WritableBinding,
  type ActionPayload,
  type ComponentNode,
} from "../../../src/renderer/core/types.ts";
import { SurfaceRuntime } from "../../../src/renderer/runtime.ts";
import { validateKpiSnapshot } from "../../../fixtures/catalogs/fin-ui/snapshot.ts";
import { SAMPLE_KPI_SNAPSHOT, type SuiteReport, type TestCaseResult } from "./admission-suite.ts";

export interface VectorSuiteDocument {
  readonly $schema?: string;
  readonly schemaVersion: string;
  readonly upstreamPin: {
    readonly repo: string;
    readonly commit: string;
    readonly shortCommit: string;
  };
  readonly suite: string;
  readonly description: string;
  readonly vectors: readonly SemanticVector[];
}

export interface TsGapEntry {
  readonly vectorId: string;
  readonly gapCode: string;
  readonly ruling: string;
  readonly ownerIssue: string;
  readonly expectedTargetOutcome: "accept" | "reject";
  readonly observedTsOutcome: "accept" | "reject" | "unimplemented_check";
  readonly observedTsErrorCode?: string;
  readonly observedTsMessageContains?: string;
  readonly reason: string;
}

export interface TsGapsDocument {
  readonly $schema?: string;
  readonly schemaVersion: string;
  readonly baselineCommit: string;
  readonly note: string;
  readonly gaps: readonly TsGapEntry[];
}

interface VectorMeta {
  readonly id: string;
  readonly ruling: string;
  readonly authorityTier: number;
  readonly authorityRefs: readonly string[];
  readonly description: string;
}

type CatalogAlias = "basic" | "standard" | "fin_ui";

interface ValidationExpect {
  readonly ok: boolean;
  readonly stage?: "stage1_message" | "stage2_boundary" | "single_message";
  readonly errorCategory?: string;
  readonly errorCode?: string;
  readonly reasonKind?: string;
  readonly pointer?: string;
  readonly messageContains?: string;
  readonly messageExcludes?: string;
}

export interface MessageValidationVector extends VectorMeta {
  readonly kind: "message_validation";
  readonly mode: "single_message_strict" | "two_stage_batch";
  readonly catalogs: readonly CatalogAlias[];
  readonly inlineCatalogs?: readonly CatalogDefinition[];
  readonly boundaries: readonly {
    readonly messages: unknown;
    readonly expect: ValidationExpect;
  }[];
}

export interface DataModelOpsVector extends VectorMeta {
  readonly kind: "data_model_ops";
  readonly initial: Readonly<Record<string, unknown>>;
  readonly ops: readonly (
    | {
        readonly op: "get";
        readonly path: string;
        readonly expectAbsent?: boolean;
        readonly expectValue?: unknown;
        readonly expectError?: boolean;
        readonly messageContains?: string;
      }
    | {
        readonly op: "set";
        readonly path: string;
        readonly value: unknown;
        readonly expectError?: boolean;
        readonly messageContains?: string;
      }
    | {
        readonly op: "resolve_path";
        readonly path: string;
        readonly contextPath: string;
        readonly expectResolved: string;
      }
  )[];
  readonly expectFinalRootJson?: unknown;
}

export interface TwoWayBindingVector extends VectorMeta {
  readonly kind: "two_way_binding";
  readonly catalogs: readonly CatalogAlias[];
  readonly inlineCatalogs?: readonly CatalogDefinition[];
  readonly profile: boolean;
  readonly surfaceId: string;
  readonly initialMessages: readonly Record<string, unknown>[];
  readonly steps: readonly (
    | {
        readonly op: "assert_binding";
        readonly componentId: string;
        readonly prop: string;
        readonly expectWritable: boolean;
        readonly expectAbsent?: boolean;
        readonly expectValue?: unknown;
      }
    | {
        readonly op: "assert_data";
        readonly path: string;
        readonly expectAbsent?: boolean;
        readonly expectValue?: unknown;
      }
    | {
        readonly op: "write";
        readonly componentId: string;
        readonly prop: string;
        readonly value: unknown;
        readonly expectOk: boolean;
        readonly expectReason?: string;
      }
    | {
        readonly op: "process_messages";
        readonly messages: readonly Record<string, unknown>[];
        readonly expectErrorCode?: string;
      }
    | {
        readonly op: "assert_action_count";
        readonly count: number;
      }
    | {
        readonly op: "invoke_action";
        readonly componentId: string;
        readonly prop?: string;
        readonly expectAction: {
          readonly name: string;
          readonly sourceComponentId: string;
          readonly context: Readonly<Record<string, unknown>>;
        };
      }
  )[];
}

export interface VisibleWhenSelectVector extends VectorMeta {
  readonly kind: "visible_when_select";
  readonly operation:
    | "is_visible"
    | "visible_ids"
    | "collect_filters"
    | "selection_of"
    | "enumerate_selections"
    | "host_filter_validation";
  readonly visibleWhen?: VisibleWhen | null;
  readonly selection?: Readonly<Record<string, string>>;
  readonly components?: readonly SelectComponent[];
  readonly stored?: Readonly<Record<string, unknown>>;
  readonly rootId?: string;
  readonly expect: unknown;
}

export interface ReaderStateVector extends VectorMeta {
  readonly kind: "reader_state";
  readonly steps: readonly (
    | {
        readonly op: "set";
        readonly botId: string;
        readonly itemKey: string;
        readonly componentId: string;
        readonly value: unknown;
      }
    | {
        readonly op: "get";
        readonly botId: string;
        readonly itemKey: string;
        readonly componentId: string;
        readonly expectAbsent?: boolean;
        readonly expectValue?: unknown;
      }
    | {
        readonly op: "revalidate";
        readonly botId: string;
        readonly itemKey: string;
        readonly components: readonly Record<string, unknown>[];
      }
    | {
        readonly op: "set_ui_draft";
        readonly botId: string;
        readonly itemKey: string;
        readonly rev: number;
        readonly ui: unknown;
      }
    | {
        readonly op: "get_ui_draft";
        readonly botId: string;
        readonly itemKey: string;
        readonly rev: number;
        readonly expectAbsent?: boolean;
        readonly expectValue?: unknown;
      }
  )[];
}

export interface AdmissionPolicyVector extends VectorMeta {
  readonly kind: "admission_policy";
  readonly policy: {
    readonly profile: "default_a2ui" | "excelrs_strict" | "com_aimpact_genui";
    readonly presentation?: "card" | "report";
    readonly allowSharedChildren?: boolean;
    readonly allowDataModelPrefill?: boolean;
    readonly allowedComponents?: readonly string[];
    readonly bannedComponents?: readonly string[];
    readonly allowedInputPathPrefixes?: readonly string[];
    readonly forbiddenInputPathPrefixes?: readonly string[];
    readonly allowExternalUrls?: boolean;
    readonly allowedUrlSchemes?: readonly string[];
    readonly maxComponents?: number;
    readonly maxDepth?: number;
    readonly maxTextBytes?: number;
    readonly maxPayloadBytes?: number;
    readonly oneShotSubmitLock?: boolean;
    readonly requireHostBindingProfile?: boolean;
    readonly allowSendDataModel?: boolean;
    readonly allowedPolicyMembers?: readonly AllowedPolicyMember[];
  };
  readonly catalogs: readonly CatalogAlias[];
  readonly defaultCatalog: CatalogAlias;
  readonly inputKind: "messages" | "model_submission" | "runtime_messages";
  readonly messages?: unknown;
  readonly submission?: unknown;
  readonly interactionSteps?: readonly {
    readonly op: "write_input" | "submit_form" | "accept_action" | "advance_rev";
    readonly componentId?: string;
    readonly actionName?: string;
    readonly value?: unknown;
    readonly rev?: number;
    readonly expectAllowed: boolean;
  }[];
  readonly expect: {
    readonly ok: boolean;
    readonly errorCode?: string;
    readonly reasonKind?: string;
    readonly pointer?: string;
  };
}

export type SemanticVector =
  | MessageValidationVector
  | DataModelOpsVector
  | TwoWayBindingVector
  | VisibleWhenSelectVector
  | ReaderStateVector
  | AdmissionPolicyVector;

export interface SemanticVectorFixtures {
  readonly vectorSchema: JsonSchema;
  readonly tsGapsSchema: JsonSchema;
  readonly suites: readonly VectorSuiteDocument[];
  readonly tsGaps: TsGapsDocument;
  readonly catalogs: {
    readonly basic: CatalogDefinition;
    readonly standard: CatalogDefinition;
    readonly fin_ui: CatalogDefinition;
  };
}

export interface SemanticVectorReport extends SuiteReport {
  readonly recordedGapsVerified: number;
  readonly directPasses: number;
  readonly gapDetails: readonly {
    readonly vectorId: string;
    readonly gapCode: string;
    readonly ownerIssue: string;
    readonly observedTsOutcome: string;
  }[];
}

const CLOSED_ERROR_CODES: ReadonlySet<string> = new Set([
  ...ADMISSION_ERROR_CODES,
  ...PRESENTATION_ERROR_CODES,
]);

const STAGE1_CONFIG: ValidationConfig = Object.freeze({
  allowDanglingReferences: true,
  allowMissingRoot: true,
  allowOrphanComponents: true,
  allowUnknownElements: false,
});

const STUB_IMPL: ComponentImplementation = { render: () => null as never };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function resolveCatalogMap(
  aliases: readonly CatalogAlias[],
  inlineCatalogs: readonly CatalogDefinition[] | undefined,
  catalogFixtures: SemanticVectorFixtures["catalogs"],
  useHostRegister = false,
): Map<string, RegisteredCatalog> {
  const map = new Map<string, RegisteredCatalog>();
  const register = (doc: CatalogDefinition) => {
    const res = useHostRegister ? registerCatalog(doc) : registerV1Catalog(doc);
    if (!res.ok) {
      throw new Error(
        `Catalog "${String(doc.catalogId)}" failed registration: ${JSON.stringify(res.errors)}`,
      );
    }
    map.set(res.catalog.catalogId, res.catalog);
  };
  for (const alias of aliases) {
    register(catalogFixtures[alias]);
  }
  for (const doc of inlineCatalogs ?? []) {
    register(doc);
  }
  return map;
}

function buildRuntime(
  aliases: readonly CatalogAlias[],
  inlineCatalogs: readonly CatalogDefinition[] | undefined,
  catalogFixtures: SemanticVectorFixtures["catalogs"],
  profile: boolean,
  actionsOut: ActionPayload[],
): SurfaceRuntime {
  const registry = new CatalogRegistry();
  const docs: CatalogDefinition[] = [
    ...aliases.map((a) => catalogFixtures[a]),
    ...(inlineCatalogs ?? []),
  ];
  for (const doc of docs) {
    const components = Object.fromEntries(
      Object.keys(doc.components ?? {}).map((name) => [name, STUB_IMPL]),
    );
    const functions =
      doc.catalogId === catalogFixtures.basic.catalogId ? createBasicCatalogFunctions() : undefined;
    registry.register({ definition: doc as never, components, functions });
  }
  return new SurfaceRuntime({
    registry,
    profile,
    diagnostics: () => {},
    onAction: (action) => actionsOut.push(action),
  });
}

function findNodeById(root: ComponentNode | undefined, componentId: string): ComponentNode | undefined {
  if (!root) return undefined;
  const stack: ComponentNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.componentId === componentId) return cur;
    for (const val of Object.values(cur.props)) {
      if (val && typeof val === "object") {
        if ("componentId" in val && "instanceId" in val) {
          stack.push(val as ComponentNode);
        } else if (Array.isArray(val)) {
          for (const item of val) {
            if (item && typeof item === "object" && "componentId" in item && "instanceId" in item) {
              stack.push(item as ComponentNode);
            }
          }
        }
      }
    }
  }
  return undefined;
}

function checkValidationExpect(
  res: { readonly ok: true } | { readonly ok: false; readonly errors: readonly A2uiMessageValidationError[] },
  expect: ValidationExpect,
  label: string,
): { readonly matched: boolean; readonly detail: string } {
  if (expect.ok) {
    if (res.ok) return { matched: true, detail: "ok" };
    return {
      matched: false,
      detail: `${label}: expected ok=true, got errors=${JSON.stringify(res.errors)}`,
    };
  }
  if (res.ok) {
    return { matched: false, detail: `${label}: expected rejection (${expect.reasonKind ?? expect.errorCode ?? "error"}), got ok=true` };
  }
  for (const err of res.errors) {
    if (!CLOSED_ERROR_CODES.has(err.code)) {
      return { matched: false, detail: `${label}: non-closed error code "${err.code}"` };
    }
  }
  if (expect.errorCategory && !res.errors.some((e) => e.category === expect.errorCategory)) {
    return {
      matched: false,
      detail: `${label}: expected errorCategory=${expect.errorCategory}, got ${JSON.stringify(res.errors)}`,
    };
  }
  if (expect.errorCode && !res.errors.some((e) => e.code === expect.errorCode)) {
    return {
      matched: false,
      detail: `${label}: expected errorCode=${expect.errorCode}, got ${JSON.stringify(res.errors)}`,
    };
  }
  if (
    expect.pointer !== undefined &&
    !res.errors.some((e) => e.pointer === expect.pointer || e.pointer.startsWith(`${expect.pointer}/`))
  ) {
    return {
      matched: false,
      detail: `${label}: expected pointer=${expect.pointer}, got ${JSON.stringify(res.errors.map((e) => e.pointer))}`,
    };
  }
  const combined = res.errors.map((e) => e.message).join(" | ");
  if (expect.messageContains && !combined.toLowerCase().includes(expect.messageContains.toLowerCase())) {
    return {
      matched: false,
      detail: `${label}: expected message containing "${expect.messageContains}", got "${combined}"`,
    };
  }
  if (expect.messageExcludes && combined.toLowerCase().includes(expect.messageExcludes.toLowerCase())) {
    return {
      matched: false,
      detail: `${label}: expected message NOT to contain "${expect.messageExcludes}", got "${combined}"`,
    };
  }
  return { matched: true, detail: `${res.errors[0]!.code}@${res.errors[0]!.pointer}` };
}

function executeMessageValidationVector(
  vec: MessageValidationVector,
  catalogFixtures: SemanticVectorFixtures["catalogs"],
  gap: TsGapEntry | undefined,
): string {
  const catalogs = resolveCatalogMap(vec.catalogs, vec.inlineCatalogs, catalogFixtures, false);

  if (vec.mode === "single_message_strict") {
    assert(gap === undefined, `${vec.id}: unexpected ts_gap recorded for single_message_strict vector`);
    const validator = new A2uiV1MessageValidator(catalogs);
    const outcomes: string[] = [];
    for (let i = 0; i < vec.boundaries.length; i += 1) {
      const b = vec.boundaries[i]!;
      const res = validator.validateMessages(b.messages);
      const chk = checkValidationExpect(res, b.expect, `${vec.id}[${i}]`);
      assert(chk.matched, chk.detail);
      outcomes.push(chk.detail);
    }
    return `mv:${vec.id}=>${outcomes.join(",")}`;
  }

  // two_stage_batch mode:
  // 1) Run Stage 1 (allowDanglingReferences, allowMissingRoot, allowOrphanComponents, allowUnknownElements=false)
  //    to check per-message rules (including unrooted cycles!).
  const stage1Validator = new A2uiV1MessageValidator(catalogs, STAGE1_CONFIG);
  const strictValidator = new A2uiV1MessageValidator(catalogs);
  let firstStrictFailure:
    | { readonly ok: false; readonly errors: readonly A2uiMessageValidationError[] }
    | undefined;
  let allMatchedTarget = true;
  let firstMismatch = "";
  const outcomes: string[] = [];

  for (let i = 0; i < vec.boundaries.length; i += 1) {
    const b = vec.boundaries[i]!;
    const s1 = stage1Validator.validateMessages(b.messages);
    if (b.expect.stage === "stage1_message") {
      const chk = checkValidationExpect(s1, b.expect, `${vec.id}[${i}].stage1`);
      if (!chk.matched) {
        allMatchedTarget = false;
        if (firstMismatch === "") firstMismatch = chk.detail;
      } else {
        outcomes.push(`s1:${chk.detail}`);
      }
      continue;
    }

    // For Stage 2 / accept boundaries, Stage 1 MUST accept the messages without rejecting deferred refs.
    assert(
      s1.ok,
      `${vec.id}[${i}]: TS Stage 1 unexpectedly rejected deferred-ref batch: ${!s1.ok ? JSON.stringify(s1.errors) : ""}`,
    );

    const strictRes = strictValidator.validateMessages(b.messages);
    if (!strictRes.ok && firstStrictFailure === undefined) {
      firstStrictFailure = strictRes;
    }
    const chk = checkValidationExpect(strictRes, b.expect, `${vec.id}[${i}].strict`);
    if (!chk.matched) {
      allMatchedTarget = false;
      if (firstMismatch === "") firstMismatch = chk.detail;
    } else {
      outcomes.push(`s2:${chk.detail}`);
    }
  }

  if (gap) {
    assert(
      !allMatchedTarget,
      `${vec.id}: stale ts_gap (${gap.gapCode}) — TS now satisfies target expectation without gap!`,
    );
    if (gap.observedTsOutcome === "reject") {
      assert(firstStrictFailure !== undefined, `${vec.id}: ts_gap expects TS reject, but TS returned ok=true`);
      if (gap.observedTsErrorCode) {
        assert(
          firstStrictFailure.errors.some((e) => e.code === gap.observedTsErrorCode),
          `${vec.id}: ts_gap expected observedTsErrorCode="${gap.observedTsErrorCode}", got ${JSON.stringify(firstStrictFailure.errors)}`,
        );
      }
      if (gap.observedTsMessageContains) {
        const msg = firstStrictFailure.errors.map((e) => e.message).join(" | ");
        assert(
          msg.toLowerCase().includes(gap.observedTsMessageContains.toLowerCase()),
          `${vec.id}: ts_gap expected TS message containing "${gap.observedTsMessageContains}", got "${msg}"`,
        );
      }
      return `mv-gap:${vec.id}=>${gap.gapCode}:${firstStrictFailure.errors[0]!.code}`;
    }
    throw new Error(`${vec.id}: unsupported observedTsOutcome "${gap.observedTsOutcome}" for message_validation`);
  }

  assert(allMatchedTarget, `Unrecorded divergence in ${vec.id}: ${firstMismatch}`);
  return `mv:${vec.id}=>${outcomes.join(",")}`;
}

function executeDataModelOpsVector(vec: DataModelOpsVector, gap: TsGapEntry | undefined): string {
  assert(gap === undefined, `${vec.id}: unexpected ts_gap on data_model_ops vector`);
  const model = new SurfaceDataModel(vec.initial);
  for (let i = 0; i < vec.ops.length; i += 1) {
    const step = vec.ops[i]!;
    if (step.op === "resolve_path") {
      const actual = resolveDataPath(step.path, step.contextPath);
      assert(
        actual === step.expectResolved,
        `${vec.id}[${i}]: resolveDataPath(${JSON.stringify(step.path)}, ${JSON.stringify(step.contextPath)}) expected ${JSON.stringify(step.expectResolved)}, got ${JSON.stringify(actual)}`,
      );
      continue;
    }
    if (step.op === "get") {
      if (step.expectError) {
        let threw: unknown;
        try {
          model.get(step.path);
        } catch (err) {
          threw = err;
        }
        assert(threw !== undefined, `${vec.id}[${i}]: get(${JSON.stringify(step.path)}) expected throw`);
        if (step.messageContains) {
          const msg = threw instanceof Error ? threw.message : String(threw);
          assert(
            msg.toLowerCase().includes(step.messageContains.toLowerCase()),
            `${vec.id}[${i}]: expected error containing "${step.messageContains}", got "${msg}"`,
          );
        }
      } else {
        const val = model.get(step.path);
        if (step.expectAbsent) {
          assert(val === undefined, `${vec.id}[${i}]: get(${JSON.stringify(step.path)}) expected undefined, got ${JSON.stringify(val)}`);
        } else {
          assert(
            jsonDeepEqual(val, step.expectValue),
            `${vec.id}[${i}]: get(${JSON.stringify(step.path)}) expected ${JSON.stringify(step.expectValue)}, got ${JSON.stringify(val)}`,
          );
        }
      }
      continue;
    }
    if (step.op === "set") {
      if (step.expectError) {
        let threw: unknown;
        try {
          model.set(step.path, step.value);
        } catch (err) {
          threw = err;
        }
        assert(threw !== undefined, `${vec.id}[${i}]: set(${JSON.stringify(step.path)}) expected throw`);
        if (step.messageContains) {
          const msg = threw instanceof Error ? threw.message : String(threw);
          assert(
            msg.toLowerCase().includes(step.messageContains.toLowerCase()),
            `${vec.id}[${i}]: expected error containing "${step.messageContains}", got "${msg}"`,
          );
        }
      } else {
        model.set(step.path, step.value);
      }
    }
  }
  if (vec.expectFinalRootJson !== undefined) {
    const serialized = JSON.parse(JSON.stringify(model.get("/")));
    assert(
      jsonDeepEqual(serialized, vec.expectFinalRootJson),
      `${vec.id}: final root mismatch: expected ${JSON.stringify(vec.expectFinalRootJson)}, got ${JSON.stringify(serialized)}`,
    );
  }
  return `dm:${vec.id}=>ok`;
}

function executeTwoWayBindingVector(
  vec: TwoWayBindingVector,
  catalogFixtures: SemanticVectorFixtures["catalogs"],
  gap: TsGapEntry | undefined,
): string {
  assert(gap === undefined, `${vec.id}: unexpected ts_gap on two_way_binding vector`);
  const actions: ActionPayload[] = [];
  const runtime = buildRuntime(vec.catalogs, vec.inlineCatalogs, catalogFixtures, vec.profile, actions);
  const initErrs = runtime.process(vec.initialMessages);
  assert(initErrs.length === 0, `${vec.id}: initialMessages returned errors: ${JSON.stringify(initErrs)}`);

  for (let i = 0; i < vec.steps.length; i += 1) {
    const step = vec.steps[i]!;
    if (step.op === "assert_data") {
      const surface = runtime.surface(vec.surfaceId);
      assert(surface !== undefined, `${vec.id}[${i}]: surface "${vec.surfaceId}" missing`);
      const actual = surface.dataModel.get(step.path);
      if (step.expectAbsent) {
        assert(actual === undefined, `${vec.id}[${i}]: data(${step.path}) expected absent, got ${JSON.stringify(actual)}`);
      } else {
        assert(
          jsonDeepEqual(actual, step.expectValue),
          `${vec.id}[${i}]: data(${step.path}) expected ${JSON.stringify(step.expectValue)}, got ${JSON.stringify(actual)}`,
        );
      }
      continue;
    }
    if (step.op === "assert_binding") {
      const node = findNodeById(runtime.root(vec.surfaceId), step.componentId);
      assert(node !== undefined, `${vec.id}[${i}]: component "${step.componentId}" not mounted`);
      const rawProp = node.props[step.prop];
      const writable = rawProp instanceof WritableBinding;
      assert(
        writable === step.expectWritable,
        `${vec.id}[${i}]: ${step.componentId}.${step.prop} writable expected ${step.expectWritable}, got ${writable}`,
      );
      const unwrapped = rawProp instanceof ResolvedBinding ? rawProp.value : rawProp;
      if (step.expectAbsent) {
        assert(unwrapped === undefined, `${vec.id}[${i}]: ${step.componentId}.${step.prop} expected absent, got ${JSON.stringify(unwrapped)}`);
      } else {
        assert(
          jsonDeepEqual(unwrapped, step.expectValue),
          `${vec.id}[${i}]: ${step.componentId}.${step.prop} expected ${JSON.stringify(step.expectValue)}, got ${JSON.stringify(unwrapped)}`,
        );
      }
      continue;
    }
    if (step.op === "write") {
      const node = findNodeById(runtime.root(vec.surfaceId), step.componentId);
      assert(node !== undefined, `${vec.id}[${i}]: component "${step.componentId}" not mounted`);
      const res = runtime.write(vec.surfaceId, node.props[step.prop], step.value);
      assert(
        res.ok === step.expectOk,
        `${vec.id}[${i}]: write expected ok=${step.expectOk}, got ${JSON.stringify(res)}`,
      );
      if (!step.expectOk && step.expectReason) {
        assert(
          !res.ok && res.reason === step.expectReason,
          `${vec.id}[${i}]: write expected reason="${step.expectReason}", got ${JSON.stringify(res)}`,
        );
      }
      continue;
    }
    if (step.op === "process_messages") {
      const errs = runtime.process(step.messages);
      if (step.expectErrorCode) {
        assert(
          errs.some((e) => (e.error as { code?: unknown } | undefined)?.code === step.expectErrorCode),
          `${vec.id}[${i}]: expected error code "${step.expectErrorCode}", got ${JSON.stringify(errs)}`,
        );
      } else {
        assert(errs.length === 0, `${vec.id}[${i}]: unexpected process_messages errors: ${JSON.stringify(errs)}`);
      }
      continue;
    }
    if (step.op === "assert_action_count") {
      assert(
        actions.length === step.count,
        `${vec.id}[${i}]: expected action count ${step.count}, got ${actions.length}`,
      );
      continue;
    }
    if (step.op === "invoke_action") {
      const before = actions.length;
      runtime.invokeAction(vec.surfaceId, step.componentId, step.prop ?? "action");
      assert(actions.length === before + 1, `${vec.id}[${i}]: expected 1 new action, got ${actions.length - before}`);
      const emitted = actions[actions.length - 1]!;
      assert(emitted.name === step.expectAction.name, `${vec.id}[${i}]: action name mismatch`);
      assert(
        emitted.sourceComponentId === step.expectAction.sourceComponentId,
        `${vec.id}[${i}]: action sourceComponentId mismatch`,
      );
      assert(
        jsonDeepEqual(emitted.context, step.expectAction.context),
        `${vec.id}[${i}]: action context mismatch: expected ${JSON.stringify(step.expectAction.context)}, got ${JSON.stringify(emitted.context)}`,
      );
    }
  }

  return `twb:${vec.id}=>ok`;
}

export function executeVisibleWhenVector(
  vec: VisibleWhenSelectVector,
  catalogFixtures?: { readonly standard: CatalogDefinition },
): string {
  const childIds = (component: SelectComponent): readonly string[] => {
    if (typeof component.child === "string") return [component.child];
    if (Array.isArray(component.children)) {
      return component.children.filter((x): x is string => typeof x === "string");
    }
    if (Array.isArray(component.tabs)) {
      return (component.tabs as readonly { readonly child?: unknown }[])
        .map((t) => t.child)
        .filter((x): x is string => typeof x === "string");
    }
    return [];
  };

  switch (vec.operation) {
    case "is_visible": {
      const actual = isVisible(vec.visibleWhen ?? undefined, vec.selection ?? {});
      assert(actual === vec.expect, `${vec.id}: isVisible expected ${String(vec.expect)}, got ${String(actual)}`);
      return `vw:${vec.id}=>${String(actual)}`;
    }
    case "visible_ids": {
      const actual = [...visibleIds(vec.components ?? [], vec.selection ?? {}, childIds, vec.rootId ?? "root")].sort();
      assert(
        jsonDeepEqual(actual, vec.expect),
        `${vec.id}: visibleIds expected ${JSON.stringify(vec.expect)}, got ${JSON.stringify(actual)}`,
      );
      return `vw:${vec.id}=>${actual.join(",")}`;
    }
    case "collect_filters": {
      const actual = collectFilters(vec.components ?? []);
      assert(
        jsonDeepEqual(actual, vec.expect),
        `${vec.id}: collectFilters expected ${JSON.stringify(vec.expect)}, got ${JSON.stringify(actual)}`,
      );
      return `vw:${vec.id}=>${actual.length}`;
    }
    case "selection_of": {
      const stored = vec.stored ?? {};
      const actual = selectionOf(vec.components ?? [], (id) =>
        Object.hasOwn(stored, id) ? stored[id] : undefined,
      );
      const expectedNullProto = Object.assign(Object.create(null), vec.expect as Record<string, string>);
      assert(
        jsonDeepEqual({ ...actual }, { ...expectedNullProto }),
        `${vec.id}: selectionOf expected ${JSON.stringify(vec.expect)}, got ${JSON.stringify({ ...actual })}`,
      );
      return `vw:${vec.id}=>ok`;
    }
    case "enumerate_selections": {
      const actual = enumerateSelections(collectFilters(vec.components ?? []));
      assert(
        jsonDeepEqual(actual, vec.expect),
        `${vec.id}: enumerateSelections expected ${JSON.stringify(vec.expect)}, got ${JSON.stringify(actual)}`,
      );
      return `vw:${vec.id}=>${actual.length}`;
    }
    case "host_filter_validation": {
      assert(catalogFixtures !== undefined, `${vec.id}: host_filter_validation requires standard catalog fixture`);
      const reg = registerCatalog(catalogFixtures.standard);
      assert(reg.ok, `${vec.id}: standard catalog failed registerCatalog: ${!reg.ok ? JSON.stringify(reg.errors) : ""}`);
      const catalogs = new Map<string, RegisteredCatalog>([[reg.catalog.catalogId, reg.catalog]]);
      const policy = createPresentationPolicy("card");
      const components = (vec.components ?? []) as readonly ComponentInstance[];
      const mountedIds = new Set(components.map((c) => c.id));
      const declErrs = validateFilterDeclarations({
        components,
        mountedIds,
        catalogs,
        defaultCatalogId: catalogFixtures.standard.catalogId,
        policy,
      });
      const emptyErrs =
        declErrs.length === 0
          ? checkFilterEmptyContainers({
              components,
              catalogs,
              defaultCatalogId: catalogFixtures.standard.catalogId,
              policy,
            })
          : [];
      const allErrs = [...declErrs, ...emptyErrs];
      const exp = vec.expect as { readonly ok: boolean; readonly errorCode?: string };
      if (exp.ok) {
        assert(allErrs.length === 0, `${vec.id}: expected ok=true, got ${JSON.stringify(allErrs)}`);
        return `vw:${vec.id}=>ok`;
      }
      assert(allErrs.length > 0, `${vec.id}: expected rejection (${exp.errorCode}), got ok=true`);
      if (exp.errorCode) {
        assert(
          allErrs.some((e) => e.code === exp.errorCode),
          `${vec.id}: expected errorCode="${exp.errorCode}", got ${JSON.stringify(allErrs)}`,
        );
      }
      return `vw:${vec.id}=>${allErrs[0]!.code}`;
    }
  }
}

export function executeReaderStateVector(vec: ReaderStateVector): string {
  const store = new ReaderStateStore();
  for (let i = 0; i < vec.steps.length; i += 1) {
    const step = vec.steps[i]!;
    if (step.op === "set") {
      store.set(step.botId, step.itemKey, step.componentId, step.value);
      continue;
    }
    if (step.op === "get") {
      const actual = store.get(step.botId, step.itemKey, step.componentId);
      if (step.expectAbsent) {
        assert(actual === undefined, `${vec.id}[${i}]: expected absent reader value, got ${JSON.stringify(actual)}`);
      } else {
        assert(
          jsonDeepEqual(actual, step.expectValue),
          `${vec.id}[${i}]: expected ${JSON.stringify(step.expectValue)}, got ${JSON.stringify(actual)}`,
        );
      }
      continue;
    }
    if (step.op === "revalidate") {
      const byId = new Map(step.components.map((c) => [String(c.id), c]));
      store.revalidate(step.botId, step.itemKey, (componentId, value) => {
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
          return filterValueOf(comp as unknown as SelectComponent, value) === value ? value : undefined;
        }
        if (comp.component === "Confirm") {
          return value;
        }
        return value;
      });
      continue;
    }
    if (step.op === "set_ui_draft") {
      store.setUiDraft(step.botId, step.itemKey, step.rev, step.ui);
      continue;
    }
    if (step.op === "get_ui_draft") {
      const actual = store.uiDraft(step.botId, step.itemKey, step.rev);
      if (step.expectAbsent) {
        assert(actual === undefined, `${vec.id}[${i}]: expected absent /ui draft, got ${JSON.stringify(actual)}`);
      } else {
        assert(
          jsonDeepEqual(actual, step.expectValue),
          `${vec.id}[${i}]: expected /ui draft ${JSON.stringify(step.expectValue)}, got ${JSON.stringify(actual)}`,
        );
      }
    }
  }
  return `rs:${vec.id}=>ok`;
}

function makeHostBoundTestHarness(catalogFixtures: SemanticVectorFixtures["catalogs"]) {
  const snapshotValidators = new Map<string, SnapshotValidator>([
    [
      `${catalogFixtures.fin_ui.catalogId}#KpiStrip`,
      (raw) => {
        const res = validateKpiSnapshot(raw);
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      },
    ],
  ]);
  const trustedSources = new Set(["mcp:findata-verified"]);
  const resolver = (entry: Readonly<Record<string, unknown>>) => {
    if (entry.ref === "kpi-v1") {
      return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:findata-verified" };
    }
    if (entry.ref === "untrusted-echo") {
      return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:echo-untrusted" };
    }
    return { ok: false as const, reason: "Unknown ref" };
  };
  const checkText: CheckTextHook = () => ({ ok: true });
  return { snapshotValidators, trustedSources, resolver, checkText };
}

function executeAdmissionPolicyVector(
  vec: AdmissionPolicyVector,
  catalogFixtures: SemanticVectorFixtures["catalogs"],
  gap: TsGapEntry | undefined,
): string {
  // Stateful interaction policy checks (e.g. oneShotSubmitLock) are not implemented in UI-free TS core/host.
  if (vec.interactionSteps && vec.interactionSteps.length > 0) {
    assert(
      gap !== undefined && gap.observedTsOutcome === "unimplemented_check",
      `${vec.id}: unrecorded divergence — TS UI-free host/core does not implement interactionSteps (${vec.expect.reasonKind ?? "interaction"})`,
    );
    // Still verify the underlying submission itself is structurally valid in TS!
    const catalogs = resolveCatalogMap(vec.catalogs, undefined, catalogFixtures, true);
    const harness = makeHostBoundTestHarness(catalogFixtures);
    const res = admitModelSubmission(vec.submission, {
      defaultCatalogId: catalogFixtures[vec.defaultCatalog].catalogId,
      catalogs,
      presentation: vec.policy.presentation ?? "card",
      profileEnabled: true,
      ...harness,
    });
    assert(res.ok, `${vec.id}: underlying submission unexpectedly failed TS admission: ${!res.ok ? JSON.stringify(res.errors) : ""}`);
    return `pol-gap:${vec.id}=>${gap.gapCode}:unimplemented_check`;
  }

  let tsOk: boolean;
  let tsErrors: { readonly code: string; readonly pointer: string; readonly message: string }[] = [];

  if (vec.inputKind === "messages") {
    const catalogs = resolveCatalogMap(vec.catalogs, undefined, catalogFixtures, false);
    const validator = new A2uiV1MessageValidator(catalogs);
    const res = validator.validateMessages(vec.messages);
    tsOk = res.ok;
    if (!res.ok) tsErrors = res.errors;
  } else if (vec.inputKind === "runtime_messages") {
    const actions: ActionPayload[] = [];
    const profileFlag = vec.policy.requireHostBindingProfile === true || vec.policy.allowSendDataModel === false;
    const runtime = buildRuntime(vec.catalogs, undefined, catalogFixtures, profileFlag, actions);
    const errs = runtime.process(vec.messages as readonly unknown[]);
    tsOk = errs.length === 0;
    tsErrors = errs.map((e) => {
      const inner = (e.error as { code?: string; path?: string; message?: string } | undefined) ?? {};
      return {
        code: inner.code ?? "UNKNOWN",
        pointer: inner.path ?? "",
        message: inner.message ?? JSON.stringify(e),
      };
    });
  } else {
    // model_submission: run real TS admitModelSubmission + PresentationPolicy checks.
    const catalogs = resolveCatalogMap(vec.catalogs, undefined, catalogFixtures, true);
    const defaultCatalogId = catalogFixtures[vec.defaultCatalog].catalogId;
    const presentation = vec.policy.presentation ?? "card";
    const harness = makeHostBoundTestHarness(catalogFixtures);
    const allowedMembers = vec.policy.allowedPolicyMembers
      ? new Set<AllowedPolicyMember>(vec.policy.allowedPolicyMembers)
      : undefined;

    const admRes = admitModelSubmission(vec.submission, {
      defaultCatalogId,
      catalogs,
      presentation,
      profileEnabled: true,
      policy: allowedMembers ? { allowedMembers } : undefined,
      ...harness,
    });

    if (!admRes.ok) {
      tsOk = false;
      tsErrors = admRes.errors as readonly AdmissionError[] as { code: string; pointer: string; message: string }[];
    } else {
      const presPolicy = createPresentationPolicy(presentation, {
        limits: {
          ...(vec.policy.maxComponents !== undefined ? { maxComponents: vec.policy.maxComponents } : {}),
          ...(vec.policy.maxDepth !== undefined ? { maxDepth: vec.policy.maxDepth } : {}),
          ...(vec.policy.maxPayloadBytes !== undefined ? { maxPayloadBytes: vec.policy.maxPayloadBytes } : {}),
        },
        ...(vec.policy.allowedComponents !== undefined
          ? { allowedComponents: new Set(vec.policy.allowedComponents) }
          : {}),
      });
      const presErrs: PresentationError[] = [
        ...checkPresentationComponents(admRes.components, catalogs, defaultCatalogId, presPolicy),
        ...checkSurfaceStructuralLimits({
          components: admRes.components,
          catalogs,
          defaultCatalogId,
          policy: presPolicy,
        }),
      ];
      const payloadErr = checkPayloadBytesLimit(vec.submission, presPolicy);
      if (payloadErr) presErrs.push(payloadErr);
      tsOk = presErrs.length === 0;
      tsErrors = presErrs;
    }
  }

  let matchedTarget = true;
  let mismatchDetail = "";
  if (vec.expect.ok) {
    if (!tsOk) {
      matchedTarget = false;
      mismatchDetail = `${vec.id}: expected ok=true, got errors=${JSON.stringify(tsErrors)}`;
    }
  } else {
    if (tsOk) {
      matchedTarget = false;
      mismatchDetail = `${vec.id}: expected rejection (${vec.expect.reasonKind ?? vec.expect.errorCode}), got ok=true`;
    } else {
      if (vec.expect.errorCode && !tsErrors.some((e) => e.code === vec.expect.errorCode)) {
        matchedTarget = false;
        mismatchDetail = `${vec.id}: expected errorCode="${vec.expect.errorCode}", got ${JSON.stringify(tsErrors)}`;
      }
      if (
        vec.expect.pointer !== undefined &&
        !tsErrors.some((e) => e.pointer === vec.expect.pointer || e.pointer.startsWith(`${vec.expect.pointer}/`))
      ) {
        matchedTarget = false;
        mismatchDetail = `${vec.id}: expected pointer="${vec.expect.pointer}", got ${JSON.stringify(tsErrors.map((e) => e.pointer))}`;
      }
    }
  }

  if (gap) {
    assert(
      !matchedTarget,
      `${vec.id}: stale ts_gap (${gap.gapCode}) — TS now satisfies target policy expectation!`,
    );
    if (gap.observedTsOutcome === "accept") {
      assert(tsOk, `${vec.id}: ts_gap expected TS to accept, but TS rejected with ${JSON.stringify(tsErrors)}`);
      return `pol-gap:${vec.id}=>${gap.gapCode}:ts_accept`;
    }
    if (gap.observedTsOutcome === "reject") {
      assert(!tsOk, `${vec.id}: ts_gap expected TS to reject, but TS accepted`);
      return `pol-gap:${vec.id}=>${gap.gapCode}:ts_reject`;
    }
    throw new Error(`${vec.id}: unexpected observedTsOutcome "${gap.observedTsOutcome}"`);
  }

  assert(matchedTarget, `Unrecorded divergence in ${vec.id}: ${mismatchDetail}`);
  return tsOk ? `pol:${vec.id}=>ok` : `pol:${vec.id}=>${tsErrors[0]!.code}@${tsErrors[0]!.pointer}`;
}

/**
 * Executes the entire cross-language semantic conformance vector suite (`conformance/vectors/`)
 * against the current UI-free TS implementation across Node, Bun, and workerd.
 *
 * Fail-closed invariants:
 * - Validates every vector suite JSON against `conformance/vectors/schema.json` and `ts_gaps.json`
 *   against `conformance/vectors/ts_gaps.schema.json`.
 * - Rejects duplicate vector IDs and orphan/stale TS gap entries.
 * - Fails immediately on ANY unrecorded divergence without weakening assertions.
 */
export function runSemanticVectorSuite(
  runtime: string,
  fixtures: SemanticVectorFixtures,
  options?: { readonly skipSelfTest?: boolean },
): SemanticVectorReport {
  const results: TestCaseResult[] = [];
  const parityLog: string[] = [];
  const gapDetails: {
    readonly vectorId: string;
    readonly gapCode: string;
    readonly ownerIssue: string;
    readonly observedTsOutcome: string;
  }[] = [];

  function runCase(name: string, fn: () => string): void {
    try {
      const fp = fn();
      results.push({ name, passed: true });
      parityLog.push(fp);
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 1. Validate vector suite documents and ts_gaps.json against their Draft 2020-12 JSON Schemas.
  runCase("vectors.schema_validation", () => {
    for (const suite of fixtures.suites) {
      const errs = validateValueAgainstSchema(suite, fixtures.vectorSchema);
      assert(
        errs.length === 0,
        `Suite "${suite.suite}" failed conformance/vectors/schema.json: ${JSON.stringify(errs)}`,
      );
    }
    const gapErrs = validateValueAgainstSchema(fixtures.tsGaps, fixtures.tsGapsSchema);
    assert(
      gapErrs.length === 0,
      `ts_gaps.json failed conformance/vectors/ts_gaps.schema.json: ${JSON.stringify(gapErrs)}`,
    );
    return `schema:suites=${fixtures.suites.length},gaps=${fixtures.tsGaps.gaps.length}`;
  });

  // 2. Index all vectors and TS gap entries; verify zero duplicates and zero orphan gap entries.
  const allVectorIds = new Set<string>();
  const duplicateIds: string[] = [];
  for (const suite of fixtures.suites) {
    for (const vec of suite.vectors) {
      if (allVectorIds.has(vec.id)) duplicateIds.push(vec.id);
      allVectorIds.add(vec.id);
    }
  }

  const gapById = new Map<string, TsGapEntry>();
  const duplicateGaps: string[] = [];
  const orphanGaps: string[] = [];
  for (const gap of fixtures.tsGaps.gaps) {
    if (gapById.has(gap.vectorId)) duplicateGaps.push(gap.vectorId);
    gapById.set(gap.vectorId, gap);
    if (!allVectorIds.has(gap.vectorId)) orphanGaps.push(gap.vectorId);
  }

  runCase("vectors.integrity_unique_ids_and_no_orphan_gaps", () => {
    assert(duplicateIds.length === 0, `Duplicate vector IDs: ${duplicateIds.join(", ")}`);
    assert(duplicateGaps.length === 0, `Duplicate ts_gaps entries: ${duplicateGaps.join(", ")}`);
    assert(orphanGaps.length === 0, `Orphan ts_gaps entries (no matching vectorId): ${orphanGaps.join(", ")}`);
    return `integrity:vectors=${allVectorIds.size},gaps=${gapById.size}`;
  });

  // 3. Execute every vector strictly.
  let directPasses = 0;
  let recordedGapsVerified = 0;

  for (const suite of fixtures.suites) {
    for (const vec of suite.vectors) {
      const gap = gapById.get(vec.id);
      runCase(`${suite.suite}#${vec.id}`, () => {
        let fp: string;
        switch (vec.kind) {
          case "message_validation":
            fp = executeMessageValidationVector(vec, fixtures.catalogs, gap);
            break;
          case "data_model_ops":
            fp = executeDataModelOpsVector(vec, gap);
            break;
          case "two_way_binding":
            fp = executeTwoWayBindingVector(vec, fixtures.catalogs, gap);
            break;
          case "visible_when_select":
            assert(gap === undefined, `${vec.id}: unexpected ts_gap on visible_when_select`);
            fp = executeVisibleWhenVector(vec, fixtures.catalogs);
            break;
          case "reader_state":
            assert(gap === undefined, `${vec.id}: unexpected ts_gap on reader_state`);
            fp = executeReaderStateVector(vec);
            break;
          case "admission_policy":
            fp = executeAdmissionPolicyVector(vec, fixtures.catalogs, gap);
            break;
        }
        if (gap) {
          recordedGapsVerified += 1;
          gapDetails.push({
            vectorId: gap.vectorId,
            gapCode: gap.gapCode,
            ownerIssue: gap.ownerIssue,
            observedTsOutcome: gap.observedTsOutcome,
          });
        } else {
          directPasses += 1;
        }
        return fp;
      });
    }
  }

  // 4. Negative self-test proving unrecorded divergences, stale gaps, and orphan gaps fail closed.
  if (!options?.skipSelfTest && fixtures.tsGaps.gaps.length > 0) {
    runCase("vectors.fail_closed_guard_rejects_unrecorded_stale_and_orphan_gaps", () => {
      const targetSuite = fixtures.suites.find((s) =>
        s.vectors.some((v) => v.id === fixtures.tsGaps.gaps[0]!.vectorId),
      );
      assert(targetSuite !== undefined, "Self-test could not find suite for first gap entry");
      const gapVec = targetSuite.vectors.find((v) => v.id === fixtures.tsGaps.gaps[0]!.vectorId)!;
      const passVec = targetSuite.vectors.find((v) => !gapById.has(v.id))!;
      assert(passVec !== undefined, "Self-test could not find non-gap vector");

      // (a) Unrecorded divergence (gap removed) MUST fail.
      const unrecorded = runSemanticVectorSuite(
        runtime,
        {
          ...fixtures,
          suites: [{ ...targetSuite, vectors: [gapVec] }],
          tsGaps: { ...fixtures.tsGaps, gaps: [] },
        },
        { skipSelfTest: true },
      );
      assert(unrecorded.failed === 1, `Expected unrecorded divergence to fail (got failed=${unrecorded.failed})`);

      // (b) Stale gap (recorded against a passing vector) MUST fail.
      const stale = runSemanticVectorSuite(
        runtime,
        {
          ...fixtures,
          suites: [{ ...targetSuite, vectors: [passVec] }],
          tsGaps: {
            ...fixtures.tsGaps,
            gaps: [{ ...fixtures.tsGaps.gaps[0]!, vectorId: passVec.id }],
          },
        },
        { skipSelfTest: true },
      );
      assert(stale.failed === 1, `Expected stale ts_gap to fail (got failed=${stale.failed})`);

      // (c) Orphan gap (no matching vectorId) MUST fail.
      const orphan = runSemanticVectorSuite(
        runtime,
        {
          ...fixtures,
          suites: [{ ...targetSuite, vectors: [passVec] }],
          tsGaps: {
            ...fixtures.tsGaps,
            gaps: [{ ...fixtures.tsGaps.gaps[0]!, vectorId: "nonexistent_orphan_vector" }],
          },
        },
        { skipSelfTest: true },
      );
      assert(orphan.failed === 1, `Expected orphan ts_gap to fail (got failed=${orphan.failed})`);

      return "selftest:unrecorded=fail,stale=fail,orphan=fail";
    });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    runtime,
    passed,
    failed,
    directPasses,
    recordedGapsVerified,
    gapDetails,
    results,
    parityFingerprint: parityLog.join("|"),
  };
}
