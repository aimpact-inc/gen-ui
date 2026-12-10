/** Upstream conformance case types and the comparison helpers of the gen-ui NSH conformance run. */
import type { ProcessableMessage } from "@a2ui/web_core";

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
  protocolVersion: string;
  strictMode?: boolean;
  action: string;
  catalogPaths?: string[];
  catalogs?: ExtraCatalogEntry[];
  steps: AdapterStep[];
}

export interface AccessibilityTestCase {
  name: string;
  description?: string;
  protocolVersion: string;
  action: string;
  messages?: ProcessableMessage[];
  assertions?: {
    accessibilityTree?: Record<string, ExpectedAccessibilityNode>;
    axeCore?: string[];
  };
  steps?: Array<{
    messages: ProcessableMessage[];
    assertions: {
      accessibilityTree?: Record<string, ExpectedAccessibilityNode>;
      axeCore?: string[];
    };
  }>;
}

export interface AssertionOutcome {
  readonly kind: string;
  readonly status: "passed" | "failed";
  readonly detail?: string;
}

export interface UnsupportedCheckReport {
  readonly step: number;
  readonly kind: "axeCore" | "accessibilityLiveRegion" | "accessibilityHiddenLabel";
  readonly rules: readonly string[];
  readonly reason: string;
}

export interface ConformanceCaseReport {
  readonly harness: "gen-ui-nsh";
  readonly suite: "core/adapter_conformance.yaml" | "core/accessibility.yaml";
  readonly case: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly reason?: string;
  readonly error?: string;
  readonly assertions: readonly AssertionOutcome[];
  readonly unsupportedChecks: readonly UnsupportedCheckReport[];
}

export interface BatchRejection {
  readonly code: "VALIDATION_FAILED";
  readonly path: string;
  readonly message: string;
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
 * normalize is rejected here, whole, before the processor sees any of it (ADR-068 D3/D4). Like Host
 * admission, the bare keys are rejected even where a catalog could declare one as its own property.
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
    return actual !== undefined;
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
