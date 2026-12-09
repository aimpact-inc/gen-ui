import { z } from "zod";
import {
  Catalog,
  MessageProcessor,
  NodeResolver,
  ResolvedBinding,
  WritableBinding,
  createFunctionImplementation,
  isComponentNode,
  peekValue,
  type ComponentApi,
  type ComponentNode,
  type FunctionImplementation,
  type OutboundMessageListener,
  type ProcessableMessage,
  type SurfaceModel,
} from "@a2ui/web_core";
import { createBasicCatalogFunctions } from "@a2ui/web_core/catalogs/basic/v1";
import { findLegacyBareAccessibilityViolation } from "./core.ts";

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

/**
 * Exact upstream conformance cases intentionally excluded under ADR-068 D3/D4 strict A2UI v1.0 wire rules.
 * Kept in sync with `tests/s0/conformance/allowed_skips.yaml`.
 */
export const STRICT_WIRE_EXCLUDED_CASES: Readonly<Record<string, string>> = {
  "core/accessibility.yaml#test_accessibility_v1_0_legacy_bare_accessibility_dual_read":
    "Strict A2UI v1.0 wire policy (ADR-068 D3/D4): canonical @accessibility only; legacy bare accessibility key is rejected before MessageProcessor normalizes it.",
  "core/adapter_conformance.yaml#accessibility_attributes_and_implicit_label_override":
    "Upstream a2ui@5086aa3 fixture uses legacy bare accessibility keys (lines 604, 613, 618); gen-ui rejects bare accessibility before MessageProcessor normalizes it, and equivalent canonical @accessibility checks run in core/accessibility.yaml.",
};

export function unwrapConformanceValue(value: unknown): unknown {
  if (value instanceof ResolvedBinding) return unwrapConformanceValue(value.value);
  if (Array.isArray(value)) return value.map(unwrapConformanceValue);
  return value;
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

export function buildConformanceBasicCatalog(
  basicCatalogDoc: Record<string, unknown>,
  onOpenUrl: (url: string) => void | Promise<unknown>,
): Catalog<ComponentApi, FunctionImplementation> {
  const base = Catalog.fromJson(basicCatalogDoc);
  const basicFns = createBasicCatalogFunctions().map((fn) => {
    if (fn.name !== "openUrl") return fn;
    // Wires openUrl directly to the native NSH openUrl capability while preserving requiresUserActivation: true.
    return createFunctionImplementation(
      {
        name: "openUrl",
        returnType: "void",
        schema: fn.schema,
        allowedCallers: fn.allowedCallers,
        requiresUserActivation: true,
      },
      (args: { url?: string }) => {
        if (typeof args.url === "string") {
          void onOpenUrl(args.url);
        }
      },
    );
  });

  const incrementCounter = createFunctionImplementation(
    {
      name: "incrementCounter",
      returnType: "void",
      schema: z.object({
        path: z.string().optional(),
        targetPath: z.string().optional(),
        step: z.any().optional(),
        amount: z.any().optional(),
      }),
    },
    (args: { path?: string; targetPath?: string; step?: unknown; amount?: unknown }, context) => {
      const targetPath = args.path ?? args.targetPath ?? "/counter";
      const delta =
        typeof args.step === "number"
          ? args.step
          : typeof args.amount === "number"
            ? args.amount
            : 1;
      const current = Number(context.dataModel.get(targetPath) ?? 0);
      context.dataModel.set(targetPath, current + delta);
    },
  );

  return new Catalog<ComponentApi, FunctionImplementation>(
    base.id,
    base.protocolVersion ?? "1.0",
    Array.from(base.components.values()),
    [...basicFns, incrementCounter],
    base.themeSchema,
    base.instructions,
  );
}

/**
 * Builds extra conformance catalogs accepting ONLY canonical v1.0 `{"@path": string}` bindings
 * (no bare `{path}` compatibility fallback).
 */
export function buildExtraConformanceCatalog(
  entry: ExtraCatalogEntry,
): Catalog<ComponentApi, FunctionImplementation> {
  const components: ComponentApi[] = Object.entries(entry.components ?? {}).map(([name, def]) => {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [propKey, propDef] of Object.entries(def.properties ?? {})) {
      if (propKey === "component") continue;
      shape[propKey] =
        propDef.type === "number"
          ? z.union([z.number(), z.object({ "@path": z.string() })]).optional()
          : z.union([z.string(), z.object({ "@path": z.string() })]).optional();
    }
    return { name, schema: z.object(shape).passthrough() };
  });

  const functions: FunctionImplementation[] = Object.entries(entry.functions ?? {}).map(([name, fnDef]) => {
    const rec = isRecord(fnDef) ? fnDef : {};
    return {
      name,
      returnType: (rec.returnType as string) ?? "any",
      schema: z.object({}).passthrough(),
      allowedCallers: rec.allowedCallers as FunctionImplementation["allowedCallers"],
      requiresUserActivation: rec.requiresUserActivation as boolean | undefined,
    } as unknown as FunctionImplementation;
  });

  return new Catalog<ComponentApi, FunctionImplementation>(
    entry.catalogId,
    entry.protocolVersion ?? "1.0",
    components,
    functions,
  );
}

/**
 * A2UI v1.0 protocol core host for native NSH conformance runs (`MessageProcessor` + `NodeResolver`).
 * Rendering, view identities, layout occupancy, user gestures, and accessibility tree reads are
 * driven exclusively by the mounted native NSH adapter (`spike/renderer/nsh-adapter.tsx`).
 */
export class ConformanceSurfaceHost {
  readonly processor: MessageProcessor<ComponentApi>;
  readonly actions: Array<Record<string, unknown>> = [];
  readonly errors: Array<Record<string, unknown>> = [];
  readonly outbound: Array<Record<string, unknown>> = [];

  #surface: SurfaceModel<ComponentApi, FunctionImplementation> | null = null;
  #resolver: NodeResolver<ComponentApi, FunctionImplementation> | null = null;
  #surfaceErrorSub?: { unsubscribe(): void };
  #surfaceDeleteSub?: { unsubscribe(): void };
  #unmounted = false;
  #lastCallId: string | undefined;
  #allSeenNodes = new Map<string, ComponentNode<ComponentApi>>();
  readonly #onChange?: () => void;

  constructor(options: {
    readonly basicCatalogDoc: Record<string, unknown>;
    readonly extraCatalogs?: readonly ExtraCatalogEntry[];
    readonly strictMode?: boolean;
    readonly onOpenUrl: (url: string) => void | Promise<unknown>;
    readonly onChange?: () => void;
  }) {
    this.#onChange = options.onChange;
    const catalogs = [
      buildConformanceBasicCatalog(options.basicCatalogDoc, options.onOpenUrl),
      ...(options.extraCatalogs ?? []).map(buildExtraConformanceCatalog),
    ];
    const outboundListener: OutboundMessageListener = (msg) => {
      const rec = JSON.parse(JSON.stringify(msg)) as Record<string, unknown>;
      this.outbound.push(rec);
      const callAgent = rec.callAgentFunction as { functionCallId?: string } | undefined;
      if (callAgent?.functionCallId) {
        this.#lastCallId = callAgent.functionCallId;
      }
      this.#onChange?.();
    };
    const validationConfig =
      options.strictMode === false
        ? {
            allowOrphanComponents: true,
            allowDanglingReferences: true,
            allowMissingRoot: true,
            allowUnknownElements: true,
          }
        : undefined;
    this.processor = new MessageProcessor<ComponentApi>(catalogs, undefined, {
      version: "v1.0",
      reportErrorsOnly: true,
      outboundListener,
      validationConfig,
    });
    this.processor.model.onSurfaceCreated.subscribe((surface) => {
      const typedSurface = surface as SurfaceModel<ComponentApi, FunctionImplementation>;
      this.#surface = typedSurface;
      this.#surfaceErrorSub = typedSurface.onError.subscribe((err) => {
        const errRec = err as unknown as Record<string, unknown>;
        this.errors.push({
          code: errRec.code,
          message: errRec.message,
          surfaceId: (errRec.surfaceId as string | undefined) ?? typedSurface.id,
          ...(typeof errRec.path === "string" ? { path: errRec.path } : {}),
        });
        const payload: Record<string, unknown> = {
          code: errRec.code,
          message: errRec.message,
        };
        if (typeof errRec.functionCallId === "string") {
          payload.functionCallId = errRec.functionCallId;
        } else {
          payload.surfaceId = typeof errRec.surfaceId === "string" ? errRec.surfaceId : typedSurface.id;
        }
        if (typeof errRec.path === "string") {
          payload.path = errRec.path;
        }
        this.outbound.push({ version: "1.0", error: payload });
        this.#onChange?.();
      });
      typedSurface.onAction.subscribe((action) => {
        const rec = action as unknown as Record<string, unknown>;
        this.actions.push({
          name: rec.name,
          surfaceId: rec.surfaceId,
          sourceComponentId: rec.sourceComponentId,
          context: rec.context ?? {},
        });
        const payload: Record<string, unknown> = {
          name: rec.name,
          surfaceId: rec.surfaceId,
          sourceComponentId: rec.sourceComponentId,
          timestamp: rec.timestamp,
          context: rec.context ?? {},
        };
        if (rec.userMessage !== undefined) payload.userMessage = rec.userMessage;
        if (rec.metadata !== undefined) payload.metadata = rec.metadata;
        this.outbound.push({ version: "1.0", action: payload });
        this.#onChange?.();
      });
      this.#resolver = new NodeResolver<ComponentApi, FunctionImplementation>(typedSurface);
      this.#onChange?.();
    });
    this.#surfaceDeleteSub = this.processor.model.onSurfaceDeleted.subscribe((deletedId) => {
      if (this.#surface?.id === deletedId && !this.#unmounted) {
        this.unmount();
      }
    });
  }

  get rootNode(): ComponentNode<ComponentApi> | undefined {
    const root = this.#resolver ? peekValue(this.#resolver.rootNode) : undefined;
    if (root) this.#recordSeen(root);
    return root;
  }

  get surface(): SurfaceModel<ComponentApi, FunctionImplementation> | null {
    return this.#surface;
  }

  get activeSubscriptionCount(): number {
    if (!this.#resolver || this.#resolver.disposed) return 0;
    return this.#resolver.activeNodeCount;
  }

  clearStepBuffers(): void {
    this.actions.length = 0;
    this.errors.length = 0;
    this.outbound.length = 0;
  }

  processMessages(messages: readonly ProcessableMessage[]): void {
    const substituted = messages.map((m) =>
      substituteLastCallId(m, this.#lastCallId),
    ) as ProcessableMessage[];
    // Reject legacy bare `accessibility` before `@a2ui/web_core` MessageProcessor normalizes it.
    const legacyViolation = findLegacyBareAccessibilityViolation(substituted);
    if (legacyViolation) {
      const surfaceId = legacyViolation.surfaceId ?? this.#surface?.id;
      const errPayload: Record<string, unknown> = {
        code: "LEGACY_WIRE_KEY",
        message: legacyViolation.message,
        ...(surfaceId ? { surfaceId } : {}),
      };
      this.errors.push(errPayload);
      this.outbound.push({ version: "1.0", error: errPayload });
      this.#onChange?.();
      return;
    }
    const procErrors = this.processor.processMessagesWithErrors(substituted);
    for (const err of procErrors) {
      this.errors.push(err as unknown as Record<string, unknown>);
    }
    const root = this.rootNode;
    if (root) this.#recordSeen(root);
    this.#onChange?.();
  }

  writeBinding(binding: unknown, value: unknown): { ok: true } | { ok: false; reason: string } {
    if (binding instanceof WritableBinding) {
      binding.set(value);
      this.#onChange?.();
      return { ok: true };
    }
    return { ok: false, reason: "not_writable_binding" };
  }

  programmaticInvoke(componentId: string, userActivation = false): void {
    const node = this.#findSeenOrLiveNode(componentId);
    const compModel = this.#surface?.componentsModel.get(componentId);
    const dataContext = node?.context?.dataContext;
    if (!compModel || !dataContext) {
      throw new Error(`Missing componentModel/dataContext for programmatic_invoke("${componentId}")`);
    }
    const maybePromise = dataContext.resolveAction(
      compModel.properties.action as Record<string, unknown>,
      { userActivation },
    );
    if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
      (maybePromise as Promise<void>).catch(() => {});
    }
    this.#onChange?.();
  }

  isNodeDisposed(componentId: string): boolean {
    const node = this.#allSeenNodes.get(componentId);
    return Boolean(node && node.disposed);
  }

  getDeclaredComponentType(componentId: string): string | undefined {
    return this.#surface?.componentsModel.get(componentId)?.type;
  }

  getDataModelRoot(): unknown {
    return this.#surface?.dataModel.get("/");
  }

  hasSurface(surfaceId: string): boolean {
    return this.processor.model.getSurface(surfaceId) !== undefined;
  }

  isThemeAbsent(): boolean {
    const theme = this.#surface?.theme;
    return theme === undefined || Object.keys(theme).length === 0;
  }

  unmount(): void {
    if (this.#resolver) {
      this.#resolver.dispose();
      this.#resolver = null;
    }
    if (this.#surfaceErrorSub) {
      this.#surfaceErrorSub.unsubscribe();
      this.#surfaceErrorSub = undefined;
    }
    if (this.#surfaceDeleteSub) {
      this.#surfaceDeleteSub.unsubscribe();
      this.#surfaceDeleteSub = undefined;
    }
    this.#unmounted = true;
    this.#onChange?.();
  }

  #recordSeen(node: ComponentNode<ComponentApi>): void {
    this.#allSeenNodes.set(node.componentId, node);
    const props = peekValue(node.props);
    if (Array.isArray(props.children)) {
      for (const c of props.children) {
        if (isComponentNode(c)) this.#recordSeen(c);
      }
    }
    if (isComponentNode(props.child)) this.#recordSeen(props.child);
    if (Array.isArray(props.tabs)) {
      for (const t of props.tabs as Array<{ child?: unknown }>) {
        if (isComponentNode(t?.child)) this.#recordSeen(t.child);
      }
    }
    if (isComponentNode(props.trigger)) this.#recordSeen(props.trigger);
    if (isComponentNode(props.content)) this.#recordSeen(props.content);
  }

  #findSeenOrLiveNode(componentId: string): ComponentNode<ComponentApi> | undefined {
    const root = this.rootNode;
    if (root) this.#recordSeen(root);
    return this.#allSeenNodes.get(componentId);
  }
}
