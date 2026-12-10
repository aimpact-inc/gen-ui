import { joinPointer, resolveDataPath } from "./data-model.ts";
import {
  coerceDynamicBoolean,
  ExpressionError,
  isActionObject,
  isDataBinding,
  isFunctionCall,
  unescapeAtKey,
} from "./expressions.ts";
import type { AgentCallHandle, ManagedSurface } from "./surface.ts";
import {
  COMPONENT_NODE_MARK,
  isPlainObject,
  ResolvedBinding,
  WritableBinding,
  type ActionDispatchOptions,
  type ActionHandler,
  type CompiledCatalog,
  type ComponentNode,
  type ComponentNodeState,
  type FunctionContext,
  type PropPlan,
  type StoredComponent,
  type ValidationResult,
} from "./types.ts";

const PLACEHOLDER_TYPE = "Placeholder";
const UAX31_ID_RE = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;

class MutableNode implements ComponentNode {
  readonly [COMPONENT_NODE_MARK] = true as const;
  readonly instanceId: string;
  readonly componentId: string;
  readonly type: string;
  readonly catalogId: string | undefined;
  readonly dataPath: string;
  readonly state: ComponentNodeState;
  props: Readonly<Record<string, unknown>>;
  metadata: Readonly<Record<string, unknown>> | undefined;
  disposed = false;

  constructor(
    instanceId: string,
    componentId: string,
    type: string,
    catalogId: string | undefined,
    dataPath: string,
    state: ComponentNodeState,
    props: Readonly<Record<string, unknown>>,
    metadata: Readonly<Record<string, unknown>> | undefined,
  ) {
    this.instanceId = instanceId;
    this.componentId = componentId;
    this.type = type;
    this.catalogId = catalogId;
    this.dataPath = dataPath;
    this.state = state;
    this.props = props;
    this.metadata = metadata;
  }
}

interface DeferredEval {
  readonly __deferred: true;
  readonly handle: AgentCallHandle;
  errorReported?: boolean;
}

function isDeferred(value: unknown): value is DeferredEval {
  return typeof value === "object" && value !== null && "__deferred" in value;
}

/**
 * Reconciling A2UI v1.0 tree resolver for one surface: resolves static and template children,
 * `@path` two-way bindings, `@call` functions, `@index`, `@checks`, `@accessibility`, `@metadata`,
 * lazy dispatch-time actions, placeholders (`pending`, `unknown-type`, `cyclic`), and node disposal.
 */
export class SurfaceResolver {
  readonly #surface: ManagedSurface;
  #activeNodes = new Map<string, MutableNode>();
  #rootNode: MutableNode | undefined;
  #lastVersion = -1;
  #disposed = false;
  readonly #emittedErrors = new Set<string>();

  constructor(surface: ManagedSurface) {
    this.#surface = surface;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  get activeNodeCount(): number {
    return this.#disposed ? 0 : this.#activeNodes.size;
  }

  root(): ComponentNode | undefined {
    if (this.#disposed) return undefined;
    if (this.#lastVersion !== this.#surface.version) {
      this.#reconcile();
    }
    return this.#rootNode;
  }

  /** Finds a live node by componentId (used by programmatic action dispatch). */
  findByComponentId(componentId: string): ComponentNode | undefined {
    if (this.#disposed) return undefined;
    if (this.#lastVersion !== this.#surface.version) this.#reconcile();
    for (const node of this.#activeNodes.values()) {
      if (node.componentId === componentId) return node;
    }
    return undefined;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const node of this.#activeNodes.values()) {
      node.disposed = true;
    }
    this.#activeNodes.clear();
    this.#rootNode = undefined;
  }

  #reconcile(): void {
    this.#lastVersion = this.#surface.version;
    const prevNodes = this.#activeNodes;
    const nextNodes = new Map<string, MutableNode>();

    if (this.#surface.component("root")) {
      this.#rootNode = this.#resolveNode(
        "root",
        "root",
        "/",
        undefined,
        new Set<string>(),
        prevNodes,
        nextNodes,
      );
    } else {
      this.#rootNode = undefined;
    }

    for (const [key, node] of prevNodes) {
      if (!nextNodes.has(key) || nextNodes.get(key) !== node) {
        node.disposed = true;
      }
    }
    this.#activeNodes = nextNodes;
  }

  #resolveNode(
    instanceKey: string,
    componentId: string,
    dataPath: string,
    index: number | undefined,
    ancestors: Set<string>,
    prevNodes: Map<string, MutableNode>,
    nextNodes: Map<string, MutableNode>,
  ): MutableNode {
    const stored = this.#surface.component(componentId);

    if (!stored) {
      return this.#keepOrCreate(
        instanceKey,
        componentId,
        PLACEHOLDER_TYPE,
        undefined,
        dataPath,
        "pending",
        {},
        undefined,
        prevNodes,
        nextNodes,
      );
    }

    const cycleKey = `${componentId}\0${dataPath}`;
    if (ancestors.has(cycleKey)) {
      this.#emitErrorOnce(
        "CYCLIC_REFERENCE",
        componentId,
        dataPath,
        `Component '${componentId}' at '${dataPath}' is referenced by one of its own descendants; rendering a placeholder instead.`,
      );
      return this.#keepOrCreate(
        instanceKey,
        componentId,
        stored.type,
        stored.catalogId,
        dataPath,
        "cyclic",
        {},
        undefined,
        prevNodes,
        nextNodes,
      );
    }

    const catalog = this.#surface.resolveCatalog(stored.catalogId);
    const compiled = catalog?.components.get(stored.type);
    if (!catalog || !compiled) {
      this.#emitErrorOnce(
        catalog ? "UNKNOWN_COMPONENT_TYPE" : "CATALOG_NOT_FOUND",
        componentId,
        dataPath,
        catalog
          ? `Unknown component type '${stored.type}' in catalog '${catalog.id}' for component '${componentId}'.`
          : `No registered catalog resolves component '${componentId}' (catalogId: ${stored.catalogId}).`,
      );
      return this.#keepOrCreate(
        instanceKey,
        componentId,
        stored.type,
        stored.catalogId,
        dataPath,
        "unknown-type",
        {},
        undefined,
        prevNodes,
        nextNodes,
      );
    }

    ancestors.add(cycleKey);
    const props = this.#resolveComponentProps(
      instanceKey,
      stored,
      catalog,
      compiled.plans,
      dataPath,
      index,
      ancestors,
      prevNodes,
      nextNodes,
    );
    ancestors.delete(cycleKey);

    return this.#keepOrCreate(
      instanceKey,
      componentId,
      stored.type,
      stored.catalogId,
      dataPath,
      "resolved",
      props,
      stored.metadata,
      prevNodes,
      nextNodes,
    );
  }

  #keepOrCreate(
    instanceKey: string,
    componentId: string,
    type: string,
    catalogId: string | undefined,
    dataPath: string,
    state: ComponentNodeState,
    props: Readonly<Record<string, unknown>>,
    metadata: Readonly<Record<string, unknown>> | undefined,
    prevNodes: Map<string, MutableNode>,
    nextNodes: Map<string, MutableNode>,
  ): MutableNode {
    const existing = prevNodes.get(instanceKey);
    if (
      existing &&
      !existing.disposed &&
      existing.componentId === componentId &&
      existing.type === type &&
      existing.catalogId === catalogId &&
      existing.dataPath === dataPath &&
      existing.state === state
    ) {
      existing.props = props;
      existing.metadata = metadata;
      nextNodes.set(instanceKey, existing);
      return existing;
    }
    const created = new MutableNode(instanceKey, componentId, type, catalogId, dataPath, state, props, metadata);
    nextNodes.set(instanceKey, created);
    return created;
  }

  #resolveComponentProps(
    instanceKey: string,
    stored: StoredComponent,
    catalog: CompiledCatalog,
    plans: ReadonlyMap<string, PropPlan>,
    dataPath: string,
    index: number | undefined,
    ancestors: Set<string>,
    prevNodes: Map<string, MutableNode>,
    nextNodes: Map<string, MutableNode>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const hasPlans = plans.size > 0;
    const rawProps = stored.properties;

    for (const key in rawProps) {
      if (!Object.hasOwn(rawProps, key)) continue;
      const value = rawProps[key];
      const plan = hasPlans ? plans.get(key) : undefined;

      if (plan !== undefined) {
        out[key] = this.#resolveWithPlan(
          `${instanceKey}/${key}`,
          value,
          plan,
          stored,
          catalog,
          dataPath,
          index,
          ancestors,
          prevNodes,
          nextNodes,
        );
        continue;
      }

      // Fast path for static primitive props (avoids recursion and wrapper allocation on hot surfaces).
      if (value === null || value === undefined || typeof value !== "object") {
        out[key] = value;
        continue;
      }

      if (isActionObject(value)) {
        out[key] = this.#bindAction(stored.id, value, catalog, dataPath, index);
        continue;
      }

      out[key] = this.#resolveDynamic(value, catalog, dataPath, index, false, false);
    }

    if (stored.accessibility) {
      out["@accessibility"] = this.#resolveAccessibility(stored.accessibility, catalog, dataPath, index);
    }

    if (stored.checks !== undefined) {
      const checkState = this.#evaluateChecks(stored.checks, catalog, dataPath, index);
      out.isValid = checkState.isValid;
      out.validationErrors = checkState.validationErrors;
      out.validationResults = checkState.validationResults;
    }

    return out;
  }

  #resolveWithPlan(
    slotKey: string,
    value: unknown,
    plan: PropPlan,
    stored: StoredComponent,
    catalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
    ancestors: Set<string>,
    prevNodes: Map<string, MutableNode>,
    nextNodes: Map<string, MutableNode>,
  ): unknown {
    switch (plan.kind) {
      case "child": {
        if (typeof value === "string") {
          return this.#resolveNode(slotKey, value, dataPath, index, ancestors, prevNodes, nextNodes);
        }
        return value;
      }
      case "childList": {
        if (Array.isArray(value)) {
          const children = new Array<unknown>(value.length);
          for (let i = 0; i < value.length; i += 1) {
            const entry = value[i];
            children[i] =
              typeof entry === "string"
                ? this.#resolveNode(`${slotKey}/${i}`, entry, dataPath, index, ancestors, prevNodes, nextNodes)
                : entry;
          }
          return children;
        }
        if (isPlainObject(value) && typeof value.componentId === "string" && typeof value.path === "string") {
          return this.#resolveTemplateChildren(
            slotKey,
            value.componentId,
            value.path,
            dataPath,
            ancestors,
            prevNodes,
            nextNodes,
          );
        }
        return [];
      }
      case "action": {
        if (isActionObject(value)) {
          return this.#bindAction(stored.id, value, catalog, dataPath, index);
        }
        return value;
      }
      case "boolean": {
        return this.#resolveDynamic(value, catalog, dataPath, index, true, false);
      }
      case "array": {
        if (!Array.isArray(value)) return value;
        const items = new Array<unknown>(value.length);
        for (let i = 0; i < value.length; i += 1) {
          items[i] = this.#resolveWithPlan(
            `${slotKey}/${i}`,
            value[i],
            plan.item,
            stored,
            catalog,
            dataPath,
            index,
            ancestors,
            prevNodes,
            nextNodes,
          );
        }
        return items;
      }
      case "object": {
        if (!isPlainObject(value)) return value;
        const result: Record<string, unknown> = {};
        for (const [fieldKey, fieldValue] of Object.entries(value)) {
          const fieldPlan = plan.fields.get(fieldKey);
          if (fieldPlan) {
            result[fieldKey] = this.#resolveWithPlan(
              `${slotKey}/${fieldKey}`,
              fieldValue,
              fieldPlan,
              stored,
              catalog,
              dataPath,
              index,
              ancestors,
              prevNodes,
              nextNodes,
            );
          } else if (fieldValue === null || fieldValue === undefined || typeof fieldValue !== "object") {
            result[fieldKey] = fieldValue;
          } else {
            result[fieldKey] = this.#resolveDynamic(fieldValue, catalog, dataPath, index, false, false);
          }
        }
        return result;
      }
    }
  }

  #resolveTemplateChildren(
    slotKey: string,
    templateComponentId: string,
    templatePath: string,
    parentDataPath: string,
    ancestors: Set<string>,
    prevNodes: Map<string, MutableNode>,
    nextNodes: Map<string, MutableNode>,
  ): ComponentNode[] {
    const absPath = resolveDataPath(templatePath, parentDataPath);
    let collection: unknown;
    try {
      collection = this.#surface.dataModel.get(absPath);
    } catch {
      return [];
    }
    if (Array.isArray(collection)) {
      const nodes = new Array<ComponentNode>(collection.length);
      for (let i = 0; i < collection.length; i += 1) {
        const itemPath = joinPointer(absPath, i);
        nodes[i] = this.#resolveNode(
          `${slotKey}/${i}`,
          templateComponentId,
          itemPath,
          i,
          ancestors,
          prevNodes,
          nextNodes,
        );
      }
      return nodes;
    }
    if (isPlainObject(collection)) {
      const keys = Object.keys(collection);
      const nodes = new Array<ComponentNode>(keys.length);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        const itemPath = joinPointer(absPath, key);
        nodes[i] = this.#resolveNode(
          `${slotKey}/${i}`,
          templateComponentId,
          itemPath,
          i,
          ancestors,
          prevNodes,
          nextNodes,
        );
      }
      return nodes;
    }
    return [];
  }

  #resolveDynamic(
    value: unknown,
    catalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
    asBoolean: boolean,
    allowAsyncAgent: boolean,
    userActivation = false,
  ): unknown {
    if (value === null || value === undefined || typeof value !== "object") {
      return asBoolean ? coerceDynamicBoolean(value) : value;
    }

    if (isDataBinding(value)) {
      const absPath = resolveDataPath(value["@path"], dataPath);
      let raw: unknown;
      try {
        raw = this.#surface.dataModel.get(absPath);
      } catch (err) {
        this.#reportExpressionError(err);
        raw = undefined;
      }
      const resolved = asBoolean ? coerceDynamicBoolean(raw) : raw;
      return new WritableBinding(resolved, absPath, (next) => {
        this.#surface.dataModel.set(absPath, next);
      });
    }

    if (isFunctionCall(value)) {
      const evaluated = this.#evaluateFunctionCall(
        value,
        catalog,
        dataPath,
        index,
        userActivation,
        allowAsyncAgent,
      );
      if (isDeferred(evaluated)) return evaluated;
      const finalVal = asBoolean ? coerceDynamicBoolean(evaluated) : evaluated;
      return new ResolvedBinding(finalVal);
    }

    if (Array.isArray(value)) {
      let changed = false;
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const next =
          item === null || item === undefined || typeof item !== "object"
            ? item
            : this.#resolveDynamic(item, catalog, dataPath, index, false, allowAsyncAgent, userActivation);
        if (next !== item) changed = true;
        out[i] = next;
      }
      return changed ? out : value;
    }

    if (isPlainObject(value)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(value)) {
        const outKey = unescapeAtKey(k);
        if (outKey !== k) changed = true;
        const next =
          inner === null || inner === undefined || typeof inner !== "object"
            ? inner
            : this.#resolveDynamic(inner, catalog, dataPath, index, false, allowAsyncAgent, userActivation);
        if (next !== inner) changed = true;
        out[outKey] = next;
      }
      return changed ? out : value;
    }

    return value;
  }

  #resolveAccessibility(
    raw: Readonly<Record<string, unknown>>,
    catalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (raw.label !== undefined) {
      out.label = unwrapBinding(this.#resolveDynamic(raw.label, catalog, dataPath, index, false, false));
    }
    if (raw.description !== undefined) {
      out.description = unwrapBinding(this.#resolveDynamic(raw.description, catalog, dataPath, index, false, false));
    }
    if (raw.live !== undefined) {
      out.live = raw.live;
    }
    if (raw.hidden !== undefined) {
      out.hidden = unwrapBinding(this.#resolveDynamic(raw.hidden, catalog, dataPath, index, true, false));
    }
    return out;
  }

  #evaluateChecks(
    checks: readonly unknown[],
    catalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
  ): { isValid: boolean; validationErrors: string[]; validationResults: ValidationResult[] } {
    const validationResults: ValidationResult[] = [];
    const validationErrors: string[] = [];

    for (let i = 0; i < checks.length; i += 1) {
      const rule = checks[i];
      if (!isPlainObject(rule) || rule.condition === undefined) continue;
      const fallbackMessage = typeof rule.message === "string" ? rule.message : undefined;
      const evaluated = unwrapBinding(this.#resolveDynamic(rule.condition, catalog, dataPath, index, false, false));

      if (typeof evaluated === "boolean") {
        if (!evaluated) {
          const entry: ValidationResult = {
            valid: false,
            ...(fallbackMessage !== undefined ? { message: fallbackMessage } : {}),
            severity: "error",
          };
          validationResults.push(entry);
          if (entry.message !== undefined) validationErrors.push(entry.message);
        }
        continue;
      }

      if (isPlainObject(evaluated) && typeof evaluated.valid === "boolean") {
        if (!evaluated.valid) {
          const severity =
            evaluated.severity === "warning" || evaluated.severity === "info" || evaluated.severity === "error"
              ? evaluated.severity
              : "error";
          const message = typeof evaluated.message === "string" ? evaluated.message : fallbackMessage;
          const code = typeof evaluated.code === "string" ? evaluated.code : undefined;
          const entry: ValidationResult = {
            valid: false,
            ...(code !== undefined ? { code } : {}),
            ...(message !== undefined ? { message } : {}),
            severity,
          };
          validationResults.push(entry);
          if (severity === "error" && message !== undefined) {
            validationErrors.push(message);
          }
        }
        continue;
      }

      // Non-boolean / invalid condition result fails with the rule's fallback message.
      const entry: ValidationResult = {
        valid: false,
        ...(fallbackMessage !== undefined ? { message: fallbackMessage } : {}),
        severity: "error",
      };
      validationResults.push(entry);
      if (entry.message !== undefined) validationErrors.push(entry.message);
    }

    const isValid = !validationResults.some((r) => (r.severity ?? "error") === "error");
    return { isValid, validationErrors, validationResults };
  }

  #bindAction(
    sourceComponentId: string,
    action:
      | { readonly event: Record<string, unknown> }
      | { readonly functionCall: { readonly "@call": string; readonly args?: Record<string, unknown>; readonly catalogId?: string } },
    catalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
  ): ActionHandler {
    return (options?: ActionDispatchOptions): void | Promise<void> => {
      const userActivation = options?.userActivation === true;

      if ("event" in action) {
        this.#dispatchEventAction(sourceComponentId, action.event, catalog, dataPath, index, userActivation, options?.metadata);
        return;
      }

      const pending = this.#executeActionFunctionCall(
        action.functionCall,
        catalog,
        dataPath,
        index,
        userActivation,
      );
      return pending;
    };
  }

  #dispatchEventAction(
    sourceComponentId: string,
    eventSpec: Record<string, unknown>,
    catalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
    userActivation: boolean,
    metadata?: Readonly<Record<string, unknown>>,
  ): void {
    if (typeof eventSpec.name !== "string" || eventSpec.name.length === 0) {
      this.#surface.emitError({
        code: "INVALID_ACTION",
        surfaceId: this.#surface.id,
        message: "Action event is missing a valid string 'name'.",
      });
      return;
    }

    if (metadata !== undefined && !isValidMetadataEnvelope(metadata)) {
      this.#surface.emitError({
        code: "VALIDATION_FAILED",
        surfaceId: this.#surface.id,
        message: "Action dispatch metadata contains an invalid extension key.",
      });
      return;
    }

    let resolvedUserMessage: string | undefined;
    if (eventSpec.userMessage !== undefined) {
      const val = unwrapDeep(this.#resolveDynamic(eventSpec.userMessage, catalog, dataPath, index, false, false, userActivation));
      if (typeof val !== "string") {
        this.#surface.emitError({
          code: "INVALID_ACTION",
          surfaceId: this.#surface.id,
          message: "Action event 'userMessage' must resolve to a string.",
        });
        return;
      }
      resolvedUserMessage = val;
    }

    const context: Record<string, unknown> = {};
    if (isPlainObject(eventSpec.context)) {
      for (const [key, rawVal] of Object.entries(eventSpec.context)) {
        const outKey = unescapeAtKey(key);
        context[outKey] = unwrapDeep(
          this.#resolveDynamic(rawVal, catalog, dataPath, index, false, false, userActivation),
        );
      }
    }

    this.#surface.emitAction({
      name: eventSpec.name,
      surfaceId: this.#surface.id,
      sourceComponentId,
      timestamp: new Date().toISOString(),
      context,
      ...(resolvedUserMessage !== undefined ? { userMessage: resolvedUserMessage } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    });
  }

  #executeActionFunctionCall(
    call: { readonly "@call": string; readonly args?: Record<string, unknown>; readonly catalogId?: string },
    catalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
    userActivation: boolean,
  ): void | Promise<void> {
    const result = this.#evaluateFunctionCall(call, catalog, dataPath, index, userActivation, true);
    if (isDeferred(result)) {
      result.handle.onResult(
        () => {},
        (err) => {
          if (result.errorReported) return;
          result.errorReported = true;
          this.#surface.emitError({
            code: "EXPRESSION_ERROR",
            surfaceId: this.#surface.id,
            functionCallId: err.functionCallId,
            message: err.message,
          });
        },
      );
      return result.handle.promise.then(
        () => undefined,
        () => undefined,
      );
    }
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return (result as Promise<unknown>).then(
        () => undefined,
        (err: unknown) => {
          this.#reportExpressionError(err);
        },
      );
    }
    return undefined;
  }

  #evaluateFunctionCall(
    call: { readonly "@call": string; readonly args?: Record<string, unknown>; readonly catalogId?: string },
    defaultCatalog: CompiledCatalog,
    dataPath: string,
    index: number | undefined,
    userActivation: boolean,
    allowAsyncAgent: boolean,
  ): unknown {
    const name = call["@call"];

    // Built-in `@index` system function (available in every v1.0 catalog inside template iteration).
    if (name === "@index") {
      if (index === undefined) {
        this.#surface.emitError({
          code: "EXPRESSION_ERROR",
          surfaceId: this.#surface.id,
          message: "@index function can only be evaluated inside a collection template iteration scope.",
        });
        return undefined;
      }
      const rawOffset = call.args?.offset;
      const offsetVal =
        rawOffset === undefined
          ? 0
          : unwrapBinding(this.#resolveDynamic(rawOffset, defaultCatalog, dataPath, index, false, false, userActivation));
      const offset = typeof offsetVal === "number" && !Number.isNaN(offsetVal) ? offsetVal : 0;
      return index + offset;
    }

    const targetCatalog = call.catalogId ? this.#surface.resolveCatalog(call.catalogId) : defaultCatalog;
    const compiledFn = targetCatalog?.functions.get(name);
    if (!targetCatalog || !compiledFn) {
      this.#surface.emitError({
        code: "EXPRESSION_ERROR",
        surfaceId: this.#surface.id,
        message: `Function '${name}' not found in catalog '${call.catalogId ?? defaultCatalog.id}'.`,
      });
      return undefined;
    }

    if (compiledFn.requiresUserActivation && !userActivation) {
      this.#surface.emitError({
        code: "EXPRESSION_ERROR",
        surfaceId: this.#surface.id,
        message: `Function '${name}' requires user activation context to execute.`,
      });
      return undefined;
    }

    // Evaluate argument map; if any argument triggers an async agent call, defer execution until it settles.
    const rawArgs = call.args ?? {};
    const evaluatedArgs: Record<string, unknown> = {};
    const deferredEntries: Array<[string, DeferredEval]> = [];

    for (const [argKey, argRaw] of Object.entries(rawArgs)) {
      const resolved = this.#resolveDynamic(
        argRaw,
        defaultCatalog,
        dataPath,
        index,
        false,
        allowAsyncAgent,
        userActivation,
      );
      if (isDeferred(resolved)) {
        deferredEntries.push([argKey, resolved]);
      } else {
        evaluatedArgs[argKey] = unwrapDeep(resolved);
      }
    }

    const invokeTarget = (finalArgs: Record<string, unknown>): unknown => {
      // No local implementation -> remote agent function call over RPC.
      if (!compiledFn.implementation) {
        if (!allowAsyncAgent) {
          this.#surface.emitError({
            code: "EXPRESSION_ERROR",
            surfaceId: this.#surface.id,
            message: `Agent function '${name}' cannot be invoked synchronously in this context.`,
          });
          return undefined;
        }
        try {
          const handle = this.#surface.callAgentFunction({
            "@call": name,
            ...(call.catalogId ? { catalogId: call.catalogId } : {}),
            args: finalArgs,
          });
          return { __deferred: true, handle } satisfies DeferredEval;
        } catch (err) {
          this.#reportExpressionError(err);
          return undefined;
        }
      }

      const fnContext: FunctionContext = {
        surfaceId: this.#surface.id,
        dataModel: this.#surface.dataModel,
        dataPath,
        userActivation,
        index,
        resolvePath: (p) => resolveDataPath(p, dataPath),
        resolveValue: (v) => unwrapDeep(this.#resolveDynamic(v, targetCatalog, dataPath, index, false, false, userActivation)),
        invokeFunction: (fnName, fnArgs, fnCatalogId) =>
          this.#invokeNestedLocal(fnName, fnArgs, fnCatalogId ? this.#surface.resolveCatalog(fnCatalogId) : targetCatalog, dataPath, index, userActivation),
      };

      try {
        return compiledFn.implementation.execute(finalArgs, fnContext);
      } catch (err) {
        this.#reportExpressionError(err, err instanceof ExpressionError ? err.code : "EXECUTION_ERROR");
        return undefined;
      }
    };

    if (deferredEntries.length === 0) {
      return invokeTarget(evaluatedArgs);
    }

    // Wait for all deferred agent calls; on error halt pipeline and emit EXPRESSION_ERROR with functionCallId.
    let remaining = deferredEntries.length;
    let failed = false;
    let resolveChain!: (v: unknown) => void;
    let rejectChain!: (e: unknown) => void;
    const chainPromise = new Promise<unknown>((res, rej) => {
      resolveChain = res;
      rejectChain = rej;
    });
    chainPromise.catch(() => {});
    const listeners: Array<{ onResolve: (v: unknown) => void; onReject: (e: { code: string; message: string; functionCallId: string }) => void }> = [];

    const combinedHandle: AgentCallHandle = {
      functionCallId: deferredEntries[0]![1].handle.functionCallId,
      promise: chainPromise,
      onResult(onResolve, onReject) {
        listeners.push({ onResolve, onReject });
      },
    };
    const deferredResult: DeferredEval = { __deferred: true, handle: combinedHandle, errorReported: false };

    const triggerFail = (err: { code: string; message: string; functionCallId: string }) => {
      if (failed) return;
      failed = true;
      deferredResult.errorReported = true;
      this.#surface.emitError({
        code: "EXPRESSION_ERROR",
        surfaceId: this.#surface.id,
        functionCallId: err.functionCallId,
        message: err.message,
      });
      for (const l of listeners) l.onReject(err);
      rejectChain(err);
    };

    for (const [argKey, deferred] of deferredEntries) {
      deferred.handle.onResult(
        (value) => {
          if (failed) return;
          evaluatedArgs[argKey] = value;
          remaining -= 1;
          if (remaining === 0) {
            const finalResult = invokeTarget(evaluatedArgs);
            for (const l of listeners) l.onResolve(finalResult);
            resolveChain(finalResult);
          }
        },
        (err) => triggerFail(err),
      );
    }

    return deferredResult;
  }

  #invokeNestedLocal(
    name: string,
    args: Record<string, unknown>,
    catalog: CompiledCatalog | undefined,
    dataPath: string,
    index: number | undefined,
    userActivation: boolean,
  ): unknown {
    if (name === "@index") {
      if (index === undefined) {
        throw new ExpressionError("@index function can only be evaluated inside a collection template iteration scope.");
      }
      const offset = typeof args.offset === "number" && !Number.isNaN(args.offset) ? args.offset : 0;
      return index + offset;
    }
    const compiledFn = catalog?.functions.get(name);
    if (!catalog || !compiledFn?.implementation) {
      throw new ExpressionError(`Function '${name}' not found`);
    }
    if (compiledFn.requiresUserActivation && !userActivation) {
      throw new ExpressionError(`Function '${name}' requires user activation context to execute.`);
    }
    const fnContext: FunctionContext = {
      surfaceId: this.#surface.id,
      dataModel: this.#surface.dataModel,
      dataPath,
      userActivation,
      index,
      resolvePath: (p) => resolveDataPath(p, dataPath),
      resolveValue: (v) => unwrapDeep(this.#resolveDynamic(v, catalog, dataPath, index, false, false, userActivation)),
      invokeFunction: (fnName, fnArgs, fnCatalogId) =>
        this.#invokeNestedLocal(fnName, fnArgs, fnCatalogId ? this.#surface.resolveCatalog(fnCatalogId) : catalog, dataPath, index, userActivation),
    };
    return compiledFn.implementation.execute(args, fnContext);
  }

  #emitErrorOnce(code: string, componentId: string, dataPath: string, message: string): void {
    const key = `${code}\0${componentId}\0${dataPath}`;
    if (this.#emittedErrors.has(key)) return;
    this.#emittedErrors.add(key);
    this.#surface.emitError({ code, surfaceId: this.#surface.id, message });
  }

  #reportExpressionError(err: unknown, fallbackCode = "EXPRESSION_ERROR"): void {
    const code = err instanceof ExpressionError ? err.code : fallbackCode;
    const message = err instanceof Error ? err.message : String(err);
    this.#surface.emitError({ code, surfaceId: this.#surface.id, message });
  }
}

function unwrapBinding(value: unknown): unknown {
  return value instanceof ResolvedBinding ? value.value : value;
}

function unwrapDeep(value: unknown): unknown {
  if (value instanceof ResolvedBinding) return value.value;
  if (Array.isArray(value)) return value.map(unwrapDeep);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = unwrapDeep(v);
    return out;
  }
  return value;
}

function isValidMetadataEnvelope(metadata: Readonly<Record<string, unknown>>): boolean {
  for (const key of Object.keys(metadata)) {
    if (key !== "extensions") return false;
  }
  const extensions = metadata.extensions;
  if (extensions === undefined) return true;
  if (!isPlainObject(extensions)) return false;
  for (const extKey of Object.keys(extensions)) {
    if (!UAX31_ID_RE.test(extKey)) return false;
  }
  return true;
}
