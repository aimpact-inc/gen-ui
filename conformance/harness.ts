/** Upstream A2UI v1.0 conformance case types, strict-dispatch key tables, unsupported check registry and comparison helpers. */
export type ProcessableMessage = Readonly<Record<string, unknown>>;

export interface ExpectedAccessibilityNode {
  label?: string;
  description?: string;
  live?: string;
  hidden?: boolean;
  role?: string;
  checked?: boolean;
}

export interface ExpectedViewNode {
  id?: string;
  type?: string;
  state?: string;
  occupiesLayout?: boolean;
  isValid?: boolean;
  validationErrors?: string[];
  validationResults?: Array<Record<string, unknown>>;
  hints?: string[];
  children?: ExpectedViewNode[];
  [key: string]: unknown;
}

export interface ExtraCatalogEntry {
  catalogId: string;
  protocolVersion?: string;
  components?: Record<
    string,
    {
      type: string;
      required?: string[];
      properties?: Record<string, { type?: string; const?: string; $ref?: string }>;
    }
  >;
  functions?: Record<string, unknown>;
}

export interface AdapterStep {
  description?: string;
  op?: "process_messages" | "user_input" | "user_gesture" | "programmatic_invoke" | "unmount_surface";
  messages?: ProcessableMessage[];
  targetNode?: string;
  inputValue?: unknown;
  userActivation?: boolean;
  expectViewTree?: ExpectedViewNode;
  expectAccessibilityTree?: Record<string, ExpectedAccessibilityNode>;
  expectDataModel?: Record<string, unknown>;
  expectActions?: Array<Record<string, unknown>>;
  expectErrors?: Array<Record<string, unknown>>;
  expectOutbound?: Array<Record<string, unknown>>;
  expectSameViewIdentity?: string[];
  expectNewViewIdentity?: string[];
  expectDisposedNodes?: string[];
  expectSurfaceRemoved?: boolean;
  expectThemeAbsent?: boolean;
  expectActiveSubscriptions?: number;
}

export interface AdapterTestCase {
  name: string;
  description?: string;
  features?: string[];
  protocolVersion: string;
  strictMode?: boolean;
  action: string;
  catalogPaths?: string[];
  catalogs?: ExtraCatalogEntry[];
  steps: AdapterStep[];
}

export interface AccessibilityAssertionsBlock {
  accessibilityTree?: Record<string, ExpectedAccessibilityNode>;
  axeCore?: string[];
}

export interface AccessibilityTestCase {
  name: string;
  description?: string;
  features?: string[];
  protocolVersion: string;
  catalogPath?: string;
  action: string;
  surface?: Record<string, unknown>;
  messages?: ProcessableMessage[];
  assertions?: AccessibilityAssertionsBlock;
  steps?: Array<{
    messages: ProcessableMessage[];
    assertions: AccessibilityAssertionsBlock;
  }>;
}

export interface AssertionOutcome {
  readonly kind: string;
  readonly status: "passed" | "failed";
  readonly detail?: string;
}

export type UnsupportedCheckKey =
  | "accessibility_check.assertions.axeCore"
  | "accessibilityTree.live"
  | "accessibilityTree.hiddenLabel";

export interface UnsupportedCheckDefinition {
  readonly key: UnsupportedCheckKey;
  readonly kind: "axeCore" | "accessibilityLiveRegion" | "accessibilityHiddenLabel";
  readonly reason: string;
}

/**
 * Checks explicitly registered as unsupported on native NSH (ADR-068 D4).
 * Every registered entry must match at least one check in a run so stale entries fail closed.
 */
export const UNSUPPORTED_CHECKS: Readonly<Record<UnsupportedCheckKey, UnsupportedCheckDefinition>> = Object.freeze({
  "accessibility_check.assertions.axeCore": Object.freeze({
    key: "accessibility_check.assertions.axeCore",
    kind: "axeCore",
    reason:
      "DOM-only axe-core rules require a browser DOM; native NSH has no browser DOM (ADR-068 D4). Native NSH accessibilityTree assertions run on every case.",
  }),
  "accessibilityTree.live": Object.freeze({
    key: "accessibilityTree.live",
    kind: "accessibilityLiveRegion",
    reason:
      "NSH 0.11.0 test runner AccessibilityNode does not expose accessibilityLiveRegion; cannot be observed at the rendered NSH boundary.",
  }),
  "accessibilityTree.hiddenLabel": Object.freeze({
    key: "accessibilityTree.hiddenLabel",
    kind: "accessibilityHiddenLabel",
    reason:
      "NSH 0.11.0 test runner omits elements with accessibilityElementsHidden=true from AccessibilityNode; label cannot be observed while hidden.",
  }),
});

export interface UnsupportedCheckReport {
  readonly step: number;
  readonly key: UnsupportedCheckKey;
  readonly kind: UnsupportedCheckDefinition["kind"];
  readonly rules: readonly string[];
  readonly reason: string;
}

export interface CapturedOutboundEnvelope {
  readonly step: number;
  readonly index: number;
  readonly envelope: Record<string, unknown>;
}

export type CaseExecutionMode = "direct" | "strict-v1-legacy-rejected-canonical-twin";

export interface ConformanceCaseReport {
  readonly harness: "gen-ui-nsh";
  readonly suite: "core/adapter_conformance.yaml" | "core/accessibility.yaml";
  readonly case: string;
  readonly protocolVersion: string;
  readonly action: string;
  readonly executionMode: CaseExecutionMode;
  readonly status: "passed" | "failed" | "skipped";
  readonly reason?: string;
  readonly error?: string;
  readonly assertions: readonly AssertionOutcome[];
  readonly unsupportedChecks: readonly UnsupportedCheckReport[];
  readonly outboundEnvelopes: readonly CapturedOutboundEnvelope[];
}

export interface BatchRejection {
  readonly code: "VALIDATION_FAILED";
  readonly path: string;
  readonly message: string;
}

/** Strict-dispatch allowlists (conformance_harness_implementation_guide.md §2.2). */
export const KNOWN_KEYS = Object.freeze({
  adapterCase: new Set([
    "name",
    "description",
    "features",
    "protocolVersion",
    "strictMode",
    "action",
    "catalogPaths",
    "catalogs",
    "steps",
  ]),
  adapterStep: new Set([
    "description",
    "op",
    "messages",
    "targetNode",
    "inputValue",
    "userActivation",
    "expectViewTree",
    "expectAccessibilityTree",
    "expectDataModel",
    "expectActions",
    "expectErrors",
    "expectOutbound",
    "expectSameViewIdentity",
    "expectNewViewIdentity",
    "expectDisposedNodes",
    "expectSurfaceRemoved",
    "expectThemeAbsent",
    "expectActiveSubscriptions",
  ]),
  adapterStepOps: new Set([
    "process_messages",
    "user_input",
    "user_gesture",
    "programmatic_invoke",
    "unmount_surface",
  ]),
  accessibilityCase: new Set([
    "name",
    "description",
    "features",
    "protocolVersion",
    "catalogPath",
    "action",
    "surface",
    "messages",
    "assertions",
    "steps",
  ]),
  accessibilityStep: new Set(["messages", "assertions"]),
  accessibilityAssertions: new Set(["accessibilityTree", "axeCore"]),
  accessibilityNode: new Set(["label", "description", "live", "hidden", "role", "checked"]),
});

export function assertKnownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  kind: string,
  where: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown ${kind} '${key}' in ${where}`);
    }
  }
}

export function assertKnownAccessibilityTree(
  tree: Record<string, unknown>,
  where: string,
): void {
  for (const [compId, nodeSpec] of Object.entries(tree)) {
    if (!isRecord(nodeSpec)) {
      throw new Error(`Invalid accessibilityTree entry for '${compId}' in ${where}`);
    }
    assertKnownKeys(nodeSpec, KNOWN_KEYS.accessibilityNode, "accessibilityTree field", `${where}.${compId}`);
  }
}

export function assertKnownAdapterCase(tc: Record<string, unknown>, suite: string): void {
  const caseName = String(tc.name ?? "<unnamed>");
  const where = `${suite}#${caseName}`;
  assertKnownKeys(tc, KNOWN_KEYS.adapterCase, "case key", where);
  if (tc.action !== "render_surface") {
    throw new Error(`Unknown action '${String(tc.action)}' in ${where}`);
  }
  if (!Array.isArray(tc.steps) || tc.steps.length === 0) {
    throw new Error(`Missing or empty steps in ${where}`);
  }
  tc.steps.forEach((step, idx) => {
    const stepWhere = `${where}.steps[${idx}]`;
    if (!isRecord(step)) {
      throw new Error(`Step must be an object in ${stepWhere}`);
    }
    assertKnownKeys(step, KNOWN_KEYS.adapterStep, "step key", stepWhere);
    const op = step.op ?? "process_messages";
    if (typeof op !== "string" || !KNOWN_KEYS.adapterStepOps.has(op)) {
      throw new Error(`Unknown step op '${String(op)}' in ${stepWhere}`);
    }
    if (step.expectAccessibilityTree !== undefined) {
      if (!isRecord(step.expectAccessibilityTree)) {
        throw new Error(`Invalid expectAccessibilityTree in ${stepWhere}`);
      }
      assertKnownAccessibilityTree(step.expectAccessibilityTree, `${stepWhere}.expectAccessibilityTree`);
    }
  });
}

export function assertKnownAccessibilityCase(tc: Record<string, unknown>, suite: string): void {
  const caseName = String(tc.name ?? "<unnamed>");
  const where = `${suite}#${caseName}`;
  assertKnownKeys(tc, KNOWN_KEYS.accessibilityCase, "case key", where);
  if (tc.action !== "accessibility_check") {
    throw new Error(`Unknown action '${String(tc.action)}' in ${where}`);
  }
  if (tc.assertions !== undefined) {
    if (!isRecord(tc.assertions)) {
      throw new Error(`Invalid assertions block in ${where}`);
    }
    assertKnownKeys(tc.assertions, KNOWN_KEYS.accessibilityAssertions, "assertions key", `${where}.assertions`);
    if (tc.assertions.accessibilityTree !== undefined) {
      if (!isRecord(tc.assertions.accessibilityTree)) {
        throw new Error(`Invalid assertions.accessibilityTree in ${where}`);
      }
      assertKnownAccessibilityTree(tc.assertions.accessibilityTree, `${where}.assertions.accessibilityTree`);
    }
  }
  if (tc.steps !== undefined) {
    if (!Array.isArray(tc.steps) || tc.steps.length === 0) {
      throw new Error(`Empty steps in ${where}`);
    }
    tc.steps.forEach((step, idx) => {
      const stepWhere = `${where}.steps[${idx}]`;
      if (!isRecord(step)) {
        throw new Error(`Step must be an object in ${stepWhere}`);
      }
      assertKnownKeys(step, KNOWN_KEYS.accessibilityStep, "step key", stepWhere);
      if (step.assertions !== undefined) {
        if (!isRecord(step.assertions)) {
          throw new Error(`Invalid assertions block in ${stepWhere}`);
        }
        assertKnownKeys(step.assertions, KNOWN_KEYS.accessibilityAssertions, "assertions key", `${stepWhere}.assertions`);
        if (step.assertions.accessibilityTree !== undefined) {
          if (!isRecord(step.assertions.accessibilityTree)) {
            throw new Error(`Invalid assertions.accessibilityTree in ${stepWhere}`);
          }
          assertKnownAccessibilityTree(step.assertions.accessibilityTree, `${stepWhere}.assertions.accessibilityTree`);
        }
      }
    });
  }
}

const V1_0_OPERATION_KEYS = new Set([
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
  "callRendererFunction",
  "agentFunctionResponse",
]);

/** Component mixins whose only v1.0 schema form is `@<key>`; checked on top-level component keys only. */
export const LEGACY_BARE_MIXIN_KEYS = ["accessibility", "checks", "catalogId", "metadata"] as const;

/**
 * Accepts only a flat list of A2UI v1.0 agent-to-renderer messages, each `{version: "1.0", <one operation>}`,
 * whose components carry no legacy bare mixin key (`LEGACY_BARE_MIXIN_KEYS`).
 *
 * The pinned `@a2ui/web_core@0.17.0` processor also accepts nested arrays, `{messages}` wrappers and
 * pre-1.0 versions, and rewrites bare mixins into their canonical `@` forms; any input it would have to
 * normalize is rejected here, whole, before the processor sees any of it (ADR-068 D3/D4).
 */
export function validateAgentToRendererBatch(
  input: unknown,
): { readonly ok: true; readonly messages: ProcessableMessage[] } | { readonly ok: false; readonly errors: BatchRejection[] } {
  const reject = (path: string, message: string) => ({
    ok: false as const,
    errors: [{ code: "VALIDATION_FAILED" as const, path, message }],
  });
  if (!Array.isArray(input)) {
    return reject("", "Expected a flat list of A2UI v1.0 messages; wrapped or single-message batches are not supported");
  }
  const errors: BatchRejection[] = [];
  input.forEach((msg, idx) => {
    if (!isRecord(msg)) {
      errors.push({ code: "VALIDATION_FAILED", path: `/${idx}`, message: "Each batch entry must be an A2UI v1.0 message object" });
      return;
    }
    if (msg.version !== "1.0") {
      errors.push({ code: "VALIDATION_FAILED", path: `/${idx}/version`, message: 'Only A2UI "1.0" messages are supported' });
    }
    const opKeys = Object.keys(msg).filter((k) => k !== "version");
    if (opKeys.length !== 1 || !V1_0_OPERATION_KEYS.has(opKeys[0]!)) {
      errors.push({
        code: "VALIDATION_FAILED",
        path: `/${idx}`,
        message: `Expected exactly one A2UI v1.0 operation, got ${JSON.stringify(opKeys)}`,
      });
      return;
    }
    const op = opKeys[0]!;
    if (op !== "createSurface" && op !== "updateComponents") return;
    const body = msg[op];
    const components = isRecord(body) ? body.components : undefined;
    if (!Array.isArray(components)) return;
    components.forEach((comp, compIdx) => {
      if (!isRecord(comp)) return;
      for (const key of LEGACY_BARE_MIXIN_KEYS) {
        if (!Object.hasOwn(comp, key)) continue;
        errors.push({
          code: "VALIDATION_FAILED",
          path: `/${idx}/${op}/components/${compIdx}/${key}`,
          message: `Legacy bare "${key}" is not supported; use "@${key}"`,
        });
      }
    });
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, messages: input as ProcessableMessage[] };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

export function matchWithWildcards(actual: unknown, expected: unknown): boolean {
  if (isRecord(expected) && expected.$match === "any") {
    return actual !== undefined && actual !== null;
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((e, i) => matchWithWildcards(actual[i], e))
    );
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return false;
    return Object.entries(expected).every(([k, v]) => matchWithWildcards(actual[k], v));
  }
  return Object.is(actual, expected);
}

export function substituteLastCallId(value: unknown, lastCallId: string | undefined): unknown {
  if (isRecord(value) && value.$ref === "lastCallId") {
    return lastCallId;
  }
  if (Array.isArray(value)) {
    return value.map((v) => substituteLastCallId(v, lastCallId));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteLastCallId(v, lastCallId);
    }
    return out;
  }
  return value;
}
