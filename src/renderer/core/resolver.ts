import { joinPointer, resolveDataPath } from "./data-model.ts";
import {
  coerceDynamicBoolean,
  isActionObject,
  isDataBinding,
  isFunctionCall,
  unescapeAtKey,
} from "./expressions.ts";
import { isPromiseLike, settleValues } from "./function-call.ts";
import { RendererFunctions, type EvaluationScope } from "./renderer-function.ts";
import type { ManagedSurface } from "./surface.ts";
import {
  COMPONENT_NODE_MARK,
  isPlainObject,
  ResolvedBinding,
  WritableBinding,
  type ActionDispatchOptions,
  type ActionHandler,
  type ComponentNode,
  type ComponentNodeState,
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

/**
 * Reconciling A2UI v1.0 tree resolver for one surface: resolves static and template children,
 * `@path` two-way bindings, `@call` functions, `@index`, `@checks`, `@accessibility`, `@metadata`,
 * lazy dispatch-time actions, placeholders (`pending`, `unknown-type`, `cyclic`), and node disposal.
 */
export class SurfaceResolver {
  readonly #surface: ManagedSurface;
  readonly #functions: RendererFunctions;
  #activeNodes = new Map<string, MutableNode>();
  #rootNode: MutableNode | undefined;
  #lastVersion = -1;
  #disposed = false;
  readonly #emittedErrors = new Set<string>();

  constructor(surface: ManagedSurface) {
    this.#surface = surface;
    this.#functions = new RendererFunctions(surface);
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
        out[key] = this.#bindAction(stored.id, value, dataPath, index);
        continue;
      }

      out[key] = this.#resolveDynamic(value, dataPath, index, false);
    }

    if (stored.accessibility) {
      out["@accessibility"] = this.#resolveAccessibility(stored.accessibility, dataPath, index);
    }

    if (stored.checks !== undefined) {
      const checkState = this.#evaluateChecks(stored.checks, dataPath, index);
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
          return this.#bindAction(stored.id, value, dataPath, index);
        }
        return value;
      }
      case "boolean": {
        return this.#resolveDynamic(value, dataPath, index, true);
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
              dataPath,
              index,
              ancestors,
              prevNodes,
              nextNodes,
            );
          } else if (fieldValue === null || fieldValue === undefined || typeof fieldValue !== "object") {
            result[fieldKey] = fieldValue;
          } else {
            result[fieldKey] = this.#resolveDynamic(fieldValue, dataPath, index, false);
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
    dataPath: string,
    index: number | undefined,
    asBoolean: boolean,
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
        this.#functions.report(err);
        raw = undefined;
      }
      const resolved = asBoolean ? coerceDynamicBoolean(raw) : raw;
      return new WritableBinding(resolved, absPath, (next) => {
        this.#surface.dataModel.set(absPath, next);
      });
    }

    if (isFunctionCall(value)) {
      const evaluated = this.#functions.reactive(value, dataPath, index);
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
            : this.#resolveDynamic(item, dataPath, index, false);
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
            : this.#resolveDynamic(inner, dataPath, index, false);
        if (next !== inner) changed = true;
        out[outKey] = next;
      }
      return changed ? out : value;
    }

    return value;
  }

  #resolveAccessibility(
    raw: Readonly<Record<string, unknown>>,
    dataPath: string,
    index: number | undefined,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (raw.label !== undefined) {
      out.label = unwrapBinding(this.#resolveDynamic(raw.label, dataPath, index, false));
    }
    if (raw.description !== undefined) {
      out.description = unwrapBinding(this.#resolveDynamic(raw.description, dataPath, index, false));
    }
    if (raw.live !== undefined) {
      out.live = raw.live;
    }
    if (raw.hidden !== undefined) {
      out.hidden = unwrapBinding(this.#resolveDynamic(raw.hidden, dataPath, index, true));
    }
    return out;
  }

  #evaluateChecks(
    checks: readonly unknown[],
    dataPath: string,
    index: number | undefined,
  ): { isValid: boolean; validationErrors: string[]; validationResults: ValidationResult[] } {
    const validationResults: ValidationResult[] = [];
    const validationErrors: string[] = [];

    for (let i = 0; i < checks.length; i += 1) {
      const rule = checks[i];
      if (!isPlainObject(rule) || rule.condition === undefined) continue;
      const evaluated = unwrapBinding(this.#resolveDynamic(rule.condition, dataPath, index, false));
      const failure = isFunctionCall(rule.condition) ? this.#functions.track(rule.condition, dataPath, index).error : undefined;
      const fallbackMessage = typeof rule.message === "string" ? rule.message : failure;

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
    dataPath: string,
    index: number | undefined,
  ): ActionHandler {
    return (options?: ActionDispatchOptions): void | Promise<void> => {
      if (this.#disposed) return;
      const scope = { dataPath, index, userActivation: options?.userActivation === true };
      try {
        const result = "event" in action
          ? this.#dispatchEventAction(sourceComponentId, action.event, scope, options?.metadata)
          : this.#functions.evaluate(action.functionCall, scope);
        if (isPromiseLike(result)) {
          return Promise.resolve(result).then(() => undefined, (error) => this.#functions.report(error, true));
        }
      } catch (error) {
        this.#functions.report(error, true);
      }
    };
  }

  #dispatchEventAction(
    sourceComponentId: string,
    eventSpec: Record<string, unknown>,
    scope: EvaluationScope,
    metadata?: Readonly<Record<string, unknown>>,
  ): unknown {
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

    const name = eventSpec.name;
    const userMessage = this.#functions.resolveValue(eventSpec.userMessage, scope);
    const context = this.#functions.resolveValue(eventSpec.context ?? {}, scope);
    return settleValues([userMessage, context], ([resolvedMessage, resolvedContext]) => {
      if (this.#disposed) return;
      if (eventSpec.userMessage !== undefined && typeof resolvedMessage !== "string") {
        this.#surface.emitError({
          code: "INVALID_ACTION",
          surfaceId: this.#surface.id,
          message: "Action event 'userMessage' must resolve to a string.",
        });
        return;
      }
      this.#surface.emitAction({
        name,
        surfaceId: this.#surface.id,
        sourceComponentId,
        timestamp: new Date().toISOString(),
        context: resolvedContext as Record<string, unknown>,
        ...(typeof resolvedMessage === "string" ? { userMessage: resolvedMessage } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
      });
    });
  }

  #emitErrorOnce(code: string, componentId: string, dataPath: string, message: string): void {
    const key = `${code}\0${componentId}\0${dataPath}`;
    if (this.#emittedErrors.has(key)) return;
    this.#emittedErrors.add(key);
    this.#surface.emitError({ code, surfaceId: this.#surface.id, message });
  }
}

function unwrapBinding(value: unknown): unknown {
  return value instanceof ResolvedBinding ? value.value : value;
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
