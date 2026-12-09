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

export interface ExpectedAccessibilityNode {
  label?: string | { path?: string };
  description?: string;
  live?: string;
  hidden?: boolean | { path?: string };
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

export interface RenderedViewInstance {
  readonly viewId: number;
  readonly node: ComponentNode<ComponentApi>;
  readonly componentId: string;
  readonly type: string;
  activeTabIndex: number;
  modalOpen: boolean;
}

function unwrap(value: unknown): unknown {
  if (value instanceof ResolvedBinding) return unwrap(value.value);
  if (Array.isArray(value)) return value.map(unwrap);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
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

function matchWithWildcards(actual: unknown, expected: unknown): boolean {
  if (isRecord(expected) && expected.$match === "any") {
    return actual !== undefined;
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matchWithWildcards(actual[i], e));
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return false;
    return Object.entries(expected).every(([k, v]) => matchWithWildcards(actual[k], v));
  }
  return Object.is(actual, expected);
}

function substituteLastCallId(value: unknown, lastCallId: string | undefined): unknown {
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

function buildConformanceBasicCatalog(
  basicCatalogDoc: Record<string, unknown>,
  openedUrls: string[],
): Catalog<ComponentApi, FunctionImplementation> {
  const base = Catalog.fromJson(basicCatalogDoc);
  const basicFns = createBasicCatalogFunctions().map((fn) => {
    if (fn.name !== "openUrl") return fn;
    // Non-DOM openUrl implementation for NSH/headless conformance; keeps requiresUserActivation: true.
    return createFunctionImplementation(
      {
        name: "openUrl",
        returnType: "void",
        schema: fn.schema,
        allowedCallers: fn.allowedCallers,
        requiresUserActivation: true,
      },
      (args: { url?: string }) => {
        if (typeof args.url === "string") openedUrls.push(args.url);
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

function buildExtraConformanceCatalog(entry: ExtraCatalogEntry): Catalog<ComponentApi, FunctionImplementation> {
  const components: ComponentApi[] = Object.entries(entry.components ?? {}).map(([name, def]) => {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [propKey, propDef] of Object.entries(def.properties ?? {})) {
      if (propKey === "component") continue;
      shape[propKey] =
        propDef.type === "number"
          ? z.union([z.number(), z.object({ "@path": z.string() }), z.object({ path: z.string() })]).optional()
          : z.union([z.string(), z.object({ "@path": z.string() }), z.object({ path: z.string() })]).optional();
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
 * Gen-ui NSH adapter conformance runner over `@a2ui/web_core@0.17.0` (`MessageProcessor` + `NodeResolver`).
 * Implements real mounted view identity tracking, subscription lifecycle, two-way bindings,
 * action & agent-function routing, validation results/hints, and native accessibility semantics
 * (recording DOM-only `axeCore` checks as unsupported per ADR-068 D4).
 */
export class NshAdapterConformanceSession {
  readonly processor: MessageProcessor<ComponentApi>;
  readonly openedUrls: string[] = [];
  readonly actions: Array<Record<string, unknown>> = [];
  readonly errors: Array<Record<string, unknown>> = [];
  readonly outbound: Array<Record<string, unknown>> = [];
  readonly unsupportedChecks: string[] = [];

  #surface: SurfaceModel<ComponentApi, FunctionImplementation> | null = null;
  #resolver: NodeResolver<ComponentApi, FunctionImplementation> | null = null;
  #surfaceErrorSub?: { unsubscribe(): void };
  #surfaceDeleteSub?: { unsubscribe(): void };
  #unmounted = false;
  #nextViewId = 1;
  #viewsByNode = new Map<ComponentNode<ComponentApi>, RenderedViewInstance>();
  #viewsByKey = new Map<string, RenderedViewInstance>();
  #allSeenNodes = new Map<string, ComponentNode<ComponentApi>>();
  #lastCallId: string | undefined;

  constructor(
    basicCatalogDoc: Record<string, unknown>,
    extraCatalogs: readonly ExtraCatalogEntry[] = [],
    options: { strictMode?: boolean } = {},
  ) {
    const catalogs = [
      buildConformanceBasicCatalog(basicCatalogDoc, this.openedUrls),
      ...extraCatalogs.map(buildExtraConformanceCatalog),
    ];
    const outboundListener: OutboundMessageListener = (msg) => {
      const rec = JSON.parse(JSON.stringify(msg)) as Record<string, unknown>;
      this.outbound.push(rec);
      const callAgent = rec.callAgentFunction as { functionCallId?: string } | undefined;
      if (callAgent?.functionCallId) {
        this.#lastCallId = callAgent.functionCallId;
      }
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
      });
      this.#resolver = new NodeResolver<ComponentApi, FunctionImplementation>(typedSurface);
    });
    this.#surfaceDeleteSub = this.processor.model.onSurfaceDeleted.subscribe((deletedId) => {
      if (this.#surface?.id === deletedId && !this.#unmounted) {
        this.unmount();
      }
    });
  }

  #ensureMounted(_surfaceId: string): void {
    // Mounted automatically on onSurfaceCreated.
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
    this.#viewsByNode.clear();
    this.#viewsByKey.clear();
  }

  #syncView(node: ComponentNode<ComponentApi>): RenderedViewInstance {
    this.#allSeenNodes.set(node.componentId, node);
    const existingByNode = this.#viewsByNode.get(node);
    if (existingByNode) return existingByNode;

    // Preserve identity across placeholder upgrade or list position survival only when type matches (or upgrading from Placeholder).
    const key = `${node.componentId}::${node.dataPath}`;
    const prior = this.#viewsByKey.get(key);
    const canReuse =
      prior !== undefined &&
      (prior.type === node.type || prior.node.state === "pending") &&
      node.state === "resolved";

    const view: RenderedViewInstance = canReuse
      ? {
          viewId: prior.viewId,
          node,
          componentId: node.componentId,
          type: node.type,
          activeTabIndex: prior.activeTabIndex,
          modalOpen: prior.modalOpen,
        }
      : {
          viewId: this.#nextViewId++,
          node,
          componentId: node.componentId,
          type: node.type,
          activeTabIndex: 0,
          modalOpen: false,
        };
    this.#viewsByNode.set(node, view);
    this.#viewsByKey.set(key, view);
    return view;
  }

  #directChildren(node: ComponentNode<ComponentApi>): ComponentNode<ComponentApi>[] {
    const props = peekValue(node.props);
    if (Array.isArray(props.children)) {
      return props.children.filter(isComponentNode);
    }
    if (isComponentNode(props.child)) {
      return [props.child];
    }
    if (Array.isArray(props.tabs)) {
      const view = this.#syncView(node);
      const active = (props.tabs as Array<{ child?: unknown }>)[view.activeTabIndex];
      return active && isComponentNode(active.child) ? [active.child] : [];
    }
    if (isComponentNode(props.trigger)) {
      const view = this.#syncView(node);
      const result: ComponentNode<ComponentApi>[] = [props.trigger];
      if (view.modalOpen && isComponentNode(props.content)) {
        result.push(props.content);
      }
      return result;
    }
    return [];
  }

  #collectViewIdentities(): Map<string, number> {
    const map = new Map<string, number>();
    const root = this.#resolver ? peekValue(this.#resolver.rootNode) : undefined;
    if (!root) return map;
    const visit = (node: ComponentNode<ComponentApi>, path: string) => {
      const view = this.#syncView(node);
      map.set(path, view.viewId);
      map.set(node.componentId, view.viewId);
      const children = this.#directChildren(node);
      children.forEach((child, idx) => visit(child, `${path}/children/${idx}`));
    };
    visit(root, "root");
    return map;
  }

  #findNode(targetId: string): { node: ComponentNode<ComponentApi>; parent?: ComponentNode<ComponentApi> } | undefined {
    const root = this.#resolver ? peekValue(this.#resolver.rootNode) : undefined;
    if (!root) return undefined;
    const visit = (
      node: ComponentNode<ComponentApi>,
      parent?: ComponentNode<ComponentApi>,
    ): { node: ComponentNode<ComponentApi>; parent?: ComponentNode<ComponentApi> } | undefined => {
      this.#syncView(node);
      if (node.componentId === targetId) return { node, parent };
      for (const child of this.#directChildren(node)) {
        const hit = visit(child, node);
        if (hit) return hit;
      }
      return undefined;
    };
    return visit(root);
  }

  #extractAccessibility(node: ComponentNode<ComponentApi>): Record<string, unknown> {
    const props = peekValue(node.props);
    const model = this.#surface?.componentsModel.get(node.componentId);
    const rawProps = (model?.properties ?? {}) as Record<string, unknown>;
    const rawA11y = (props.accessibility ?? props["@accessibility"] ?? rawProps["@accessibility"] ?? rawProps.accessibility) as
      | Record<string, unknown>
      | undefined;

    const resolveDynamicField = (val: unknown): unknown => {
      const unwrapped = unwrap(val);
      if (isRecord(unwrapped) && typeof unwrapped["@path"] === "string") {
        return this.#surface?.dataModel.get(unwrapped["@path"]);
      }
      if (isRecord(unwrapped) && typeof unwrapped.path === "string") {
        return this.#surface?.dataModel.get(unwrapped.path);
      }
      return unwrapped;
    };

    const result: Record<string, unknown> = {};
    if (rawA11y && isRecord(rawA11y)) {
      if (rawA11y.label !== undefined) result.label = resolveDynamicField(rawA11y.label);
      if (rawA11y.description !== undefined) result.description = resolveDynamicField(rawA11y.description);
      if (rawA11y.live !== undefined) result.live = resolveDynamicField(rawA11y.live);
      if (rawA11y.hidden !== undefined) result.hidden = resolveDynamicField(rawA11y.hidden);
    }

    // Semantic role & state mapping for NSH adapter
    switch (node.type) {
      case "Button":
        result.role = "button";
        if (result.label === undefined) {
          // Implicit label inference from child Text component
          const child = isComponentNode(props.child) ? props.child : undefined;
          const childProps = child ? peekValue(child.props) : undefined;
          const childText = childProps ? unwrap(childProps.text) : undefined;
          if (typeof childText === "string") result.label = childText;
        }
        break;
      case "TextField":
        result.role = "textbox";
        if (result.label === undefined && typeof unwrap(props.label) === "string") {
          result.label = unwrap(props.label);
        }
        break;
      case "CheckBox":
        result.role = "checkbox";
        result.checked = Boolean(unwrap(props.value));
        if (result.label === undefined && typeof unwrap(props.label) === "string") {
          result.label = unwrap(props.label);
        }
        break;
      case "ChoicePicker":
        result.role = unwrap(props.variant) === "mutuallyExclusive" ? "radiogroup" : "listbox";
        if (result.label === undefined && typeof unwrap(props.label) === "string") {
          result.label = unwrap(props.label);
        }
        break;
    }

    return result;
  }

  #assertViewNode(node: ComponentNode<ComponentApi> | undefined, expected: ExpectedViewNode, nodePath: string): void {
    if (!node) throw new Error(`Missing view node at ${nodePath}`);
    this.#syncView(node);
    const props = peekValue(node.props);
    const actualType =
      node.state === "cyclic" && node.type === "Placeholder"
        ? (this.#surface?.componentsModel.get(node.componentId)?.type ?? node.type)
        : node.type;

    if (expected.id !== undefined && node.componentId !== expected.id) {
      throw new Error(`${nodePath}.id: expected ${expected.id}, got ${node.componentId}`);
    }
    if (expected.type !== undefined && actualType !== expected.type) {
      throw new Error(`${nodePath}.type: expected ${expected.type}, got ${actualType}`);
    }
    if (expected.state !== undefined && node.state !== expected.state) {
      throw new Error(`${nodePath}.state: expected ${expected.state}, got ${node.state}`);
    }
    if (expected.occupiesLayout !== undefined) {
      // Unknown-type and cyclic nodes render null in NSH adapter (occupiesLayout: false).
      const occupies = node.state === "resolved";
      if (occupies !== expected.occupiesLayout) {
        throw new Error(`${nodePath}.occupiesLayout: expected ${expected.occupiesLayout}, got ${occupies}`);
      }
    }
    if (expected.isValid !== undefined) {
      const actualValid = unwrap(props.isValid);
      if (actualValid !== expected.isValid) {
        throw new Error(`${nodePath}.isValid: expected ${expected.isValid}, got ${String(actualValid)}`);
      }
    }
    if (expected.validationErrors !== undefined) {
      const actualErrors = unwrap(props.validationErrors);
      if (!deepEqual(actualErrors, expected.validationErrors)) {
        throw new Error(`${nodePath}.validationErrors: expected ${JSON.stringify(expected.validationErrors)}, got ${JSON.stringify(actualErrors)}`);
      }
    }
    if (expected.validationResults !== undefined) {
      const actualResults = unwrap(props.validationResults);
      if (!deepEqual(actualResults, expected.validationResults)) {
        throw new Error(`${nodePath}.validationResults: expected ${JSON.stringify(expected.validationResults)}, got ${JSON.stringify(actualResults)}`);
      }
    }
    if (expected.hints !== undefined) {
      // Info-severity validation results are surfaced as helper hints by the NSH TextField adapter.
      const results = (unwrap(props.validationResults) ?? []) as Array<{ severity?: string; message?: string }>;
      const actualHints = results
        .filter((r) => r.severity === "info" && typeof r.message === "string")
        .map((r) => r.message!);
      if (!deepEqual(actualHints, expected.hints)) {
        throw new Error(`${nodePath}.hints: expected ${JSON.stringify(expected.hints)}, got ${JSON.stringify(actualHints)}`);
      }
    }

    const reserved = new Set([
      "id",
      "type",
      "state",
      "occupiesLayout",
      "isValid",
      "validationErrors",
      "validationResults",
      "hints",
      "children",
    ]);
    for (const [k, expVal] of Object.entries(expected)) {
      if (reserved.has(k)) continue;
      const actualVal = unwrap(props[k]);
      if (!deepEqual(actualVal, expVal)) {
        throw new Error(`${nodePath}.${k}: expected ${JSON.stringify(expVal)}, got ${JSON.stringify(actualVal)}`);
      }
    }

    if (expected.children !== undefined) {
      const children = this.#directChildren(node);
      if (children.length !== expected.children.length) {
        throw new Error(`${nodePath}.children length: expected ${expected.children.length}, got ${children.length}`);
      }
      expected.children.forEach((expChild, idx) => {
        this.#assertViewNode(children[idx], expChild, `${nodePath}/children/${idx}`);
      });
    }
  }

  #activeSubscriptionCount(): number {
    if (!this.#resolver || this.#resolver.disposed) return 0;
    return this.#resolver.activeNodeCount;
  }

  async runAdapterCase(testCase: AdapterTestCase): Promise<void> {
    let prevIdentities = new Map<string, number>();

    for (let stepIdx = 0; stepIdx < testCase.steps.length; stepIdx += 1) {
      const step = testCase.steps[stepIdx]!;
      this.actions.length = 0;
      this.errors.length = 0;
      this.outbound.length = 0;

      const op = step.op ?? "process_messages";
      if (op === "process_messages") {
        const msgs = (step.messages ?? []).map((m) =>
          substituteLastCallId(m, this.#lastCallId),
        ) as ProcessableMessage[];
        const createMsg = msgs.find((m) => isRecord(m) && isRecord(m.createSurface)) as
          | { createSurface: { surfaceId: string } }
          | undefined;
        const procErrors = this.processor.processMessagesWithErrors(msgs);
        for (const err of procErrors) {
          this.errors.push(err as unknown as Record<string, unknown>);
        }
        if (createMsg) {
          this.#ensureMounted(createMsg.createSurface.surfaceId);
        }
      } else if (op === "user_input") {
        const hit = this.#findNode(step.targetNode!);
        if (!hit) throw new Error(`Step ${stepIdx}: targetNode "${step.targetNode}" not found`);
        const props = peekValue(hit.node.props);
        if (hit.node.type === "Tabs" && typeof step.inputValue === "number") {
          const view = this.#syncView(hit.node);
          view.activeTabIndex = step.inputValue;
        } else if (props.value instanceof WritableBinding) {
          props.value.set(step.inputValue);
        } else {
          throw new Error(`Step ${stepIdx}: targetNode "${step.targetNode}" value is not writable`);
        }
      } else if (op === "user_gesture") {
        const hit = this.#findNode(step.targetNode!);
        if (!hit) throw new Error(`Step ${stepIdx}: targetNode "${step.targetNode}" not found`);
        const props = peekValue(hit.node.props);
        if (hit.parent?.type === "Modal") {
          const modalView = this.#syncView(hit.parent);
          modalView.modalOpen = true;
        }
        const actionFn = props.action as ((opts?: { userActivation?: boolean }) => void | Promise<void>) | undefined;
        if (typeof actionFn === "function") {
          const maybePromise = actionFn({ userActivation: step.userActivation ?? true });
          if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
            (maybePromise as Promise<void>).catch(() => {});
          }
        }
      } else if (op === "programmatic_invoke") {
        const hit = this.#findNode(step.targetNode!);
        if (!hit) throw new Error(`Step ${stepIdx}: targetNode "${step.targetNode}" not found`);
        const compModel = this.#surface?.componentsModel.get(step.targetNode!);
        const dataContext = hit.node.context?.dataContext;
        if (!compModel || !dataContext) {
          throw new Error(`Step ${stepIdx}: missing componentModel/dataContext for "${step.targetNode}"`);
        }
        const maybePromise = dataContext.resolveAction(
          compModel.properties.action as Record<string, unknown>,
          { userActivation: step.userActivation ?? false },
        );
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
          (maybePromise as Promise<void>).catch(() => {});
        }
      } else if (op === "unmount_surface") {
        this.unmount();
      }

      // Allow microtasks/reactive effects to settle.
      await new Promise((r) => setTimeout(r, 0));

      const currentIdentities = this.#collectViewIdentities();

      if (step.expectSameViewIdentity) {
        for (const key of step.expectSameViewIdentity) {
          const before = prevIdentities.get(key);
          const after = currentIdentities.get(key);
          if (before === undefined || before !== after) {
            throw new Error(`Step ${stepIdx}: expectSameViewIdentity "${key}" changed (${before} -> ${after})`);
          }
        }
      }
      if (step.expectNewViewIdentity) {
        for (const key of step.expectNewViewIdentity) {
          const before = prevIdentities.get(key);
          const after = currentIdentities.get(key);
          if (before === undefined || after === undefined || before === after) {
            throw new Error(`Step ${stepIdx}: expectNewViewIdentity "${key}" did not change (${before} -> ${after})`);
          }
        }
      }
      if (step.expectDisposedNodes) {
        for (const id of step.expectDisposedNodes) {
          const node = this.#allSeenNodes.get(id);
          if (!node || !node.disposed) {
            throw new Error(`Step ${stepIdx}: expected node "${id}" to be disposed`);
          }
        }
      }
      if (step.expectSurfaceRemoved) {
        if (this.processor.model.getSurface("adapter_surface") !== undefined) {
          throw new Error(`Step ${stepIdx}: expected surface to be removed`);
        }
      }
      if (step.expectThemeAbsent) {
        const theme = this.#surface?.theme;
        if (theme !== undefined && Object.keys(theme).length > 0) {
          throw new Error(`Step ${stepIdx}: expected theme absent, got ${JSON.stringify(theme)}`);
        }
      }
      if (step.expectActiveSubscriptions !== undefined) {
        const active = this.#activeSubscriptionCount();
        if (active !== step.expectActiveSubscriptions) {
          throw new Error(`Step ${stepIdx}: expectActiveSubscriptions=${step.expectActiveSubscriptions}, got ${active}`);
        }
      }
      if (step.expectViewTree) {
        const root = this.#resolver ? peekValue(this.#resolver.rootNode) : undefined;
        this.#assertViewNode(root, step.expectViewTree, "root");
      }
      if (step.expectAccessibilityTree) {
        this.assertAccessibilityTree(step.expectAccessibilityTree, `step[${stepIdx}]`);
      }
      if (step.expectDataModel) {
        const dm = this.#surface?.dataModel.get("/");
        if (!deepEqual(dm, step.expectDataModel)) {
          throw new Error(`Step ${stepIdx}: expectDataModel mismatch\nexpected: ${JSON.stringify(step.expectDataModel)}\nactual:   ${JSON.stringify(dm)}`);
        }
      }
      if (step.expectActions !== undefined) {
        if (this.actions.length !== step.expectActions.length) {
          throw new Error(`Step ${stepIdx}: expectActions length ${step.expectActions.length}, got ${this.actions.length}`);
        }
        step.expectActions.forEach((exp, idx) => {
          if (!matchWithWildcards(this.actions[idx], exp)) {
            throw new Error(`Step ${stepIdx}: expectActions[${idx}] mismatch: ${JSON.stringify(this.actions[idx])}`);
          }
        });
      }
      if (step.expectErrors !== undefined) {
        if (this.errors.length !== step.expectErrors.length) {
          throw new Error(`Step ${stepIdx}: expectErrors length ${step.expectErrors.length}, got ${this.errors.length}: ${JSON.stringify(this.errors)}`);
        }
        step.expectErrors.forEach((exp, idx) => {
          const act = this.errors[idx]!;
          if (exp.code !== undefined && act.code !== exp.code) {
            throw new Error(`Step ${stepIdx}: expectErrors[${idx}].code expected ${exp.code}, got ${String(act.code)}`);
          }
          if (exp.surfaceId !== undefined && act.surfaceId !== exp.surfaceId) {
            throw new Error(`Step ${stepIdx}: expectErrors[${idx}].surfaceId expected ${exp.surfaceId}, got ${String(act.surfaceId)}`);
          }
          if (typeof exp.message === "string" && !String(act.message ?? "").includes(exp.message)) {
            throw new Error(`Step ${stepIdx}: expectErrors[${idx}].message expected "${exp.message}" in "${String(act.message)}"`);
          }
        });
      }
      if (step.expectOutbound !== undefined) {
        if (this.outbound.length !== step.expectOutbound.length) {
          throw new Error(`Step ${stepIdx}: expectOutbound length ${step.expectOutbound.length}, got ${this.outbound.length}: ${JSON.stringify(this.outbound)}`);
        }
        step.expectOutbound.forEach((exp, idx) => {
          if (!matchWithWildcards(this.outbound[idx], exp)) {
            throw new Error(
              `Step ${stepIdx}: expectOutbound[${idx}] mismatch\nexpected: ${JSON.stringify(exp)}\nactual:   ${JSON.stringify(this.outbound[idx])}`,
            );
          }
        });
      }

      prevIdentities = currentIdentities;
    }

    this.unmount();
  }

  assertAccessibilityTree(
    expectedTree: Record<string, ExpectedAccessibilityNode>,
    where: string,
  ): void {
    for (const [compId, expected] of Object.entries(expectedTree)) {
      const hit = this.#findNode(compId);
      if (!hit) throw new Error(`${where}: accessibility node "${compId}" not found`);
      const actual = this.#extractAccessibility(hit.node);
      for (const [key, expVal] of Object.entries(expected)) {
        const expectedResolved =
          isRecord(expVal) && typeof expVal.path === "string"
            ? this.#surface?.dataModel.get(expVal.path)
            : expVal;
        if (!deepEqual(actual[key], expectedResolved)) {
          throw new Error(
            `${where}.accessibilityTree.${compId}.${key}: expected ${JSON.stringify(expectedResolved)}, got ${JSON.stringify(actual[key])}`,
          );
        }
      }
    }
  }

  async runAccessibilityCase(testCase: AccessibilityTestCase): Promise<void> {
    const steps = testCase.steps ?? [{ messages: testCase.messages ?? [], assertions: testCase.assertions ?? {} }];
    for (let idx = 0; idx < steps.length; idx += 1) {
      const step = steps[idx]!;
      const createMsg = step.messages.find((m) => isRecord(m) && isRecord(m.createSurface)) as
        | { createSurface: { surfaceId: string } }
        | undefined;
      this.processor.processMessagesWithErrors(step.messages);
      if (createMsg) this.#ensureMounted(createMsg.createSurface.surfaceId);
      await new Promise((r) => setTimeout(r, 0));

      if (step.assertions.axeCore && step.assertions.axeCore.length > 0) {
        // ADR-068 D4: axeCore requires a browser DOM and is recorded as unsupported on NSH;
        // native accessibilityTree assertions still run below.
        this.unsupportedChecks.push(`${testCase.name}/axeCore:${step.assertions.axeCore.join(",")}`);
      }
      if (step.assertions.accessibilityTree) {
        this.assertAccessibilityTree(step.assertions.accessibilityTree, `${testCase.name}.step[${idx}]`);
      }
    }
    this.unmount();
  }
}
