import { cleanup, signal, View, type JSX } from "nsh";
import { textFormatOf } from "../../core/text/index.ts";
import type { CatalogRegistry, VisibilityScope } from "../../registry/index.ts";
import type { ReaderStateStore } from "../../reader-state/index.ts";
import type { ComponentContext, NativeAccessibility } from "../component.ts";
import { isComponentNode, ResolvedBinding, type ComponentNode } from "../core/types.ts";
import type { SurfaceRuntime } from "../runtime.ts";
import type { AcceptedAction, BlockStatus, DiagnosticsSink } from "../types.ts";

/** App-supplied appearance for Host block states. */
export interface BlockAppearance {
  /**
   * Wraps the content of a block the Host wrote a status for. `status` and `retry` are live;
   * the hook decides how `failed`, `degraded` and the other states look.
   */
  readonly block?: (state: { readonly componentId: string; readonly status: () => BlockStatus | undefined; readonly retry: () => void }, content: JSX.Element) => JSX.Element;
}

/** One rendered node, for diagnostics and conformance runs. */
export interface InspectedNode {
  /** Positional path among rendered children (`root/children/0`); changes when siblings move. */
  readonly path: string;
  /** Identity of the render instance: the chain of sibling render keys from the root. */
  readonly renderKey: string;
  readonly componentId: string;
  readonly type: string;
  readonly state: ComponentNode["state"];
  readonly testID: string;
  readonly viewId: number | null;
}

export interface SurfaceInspection {
  /** Native view ids by node path and by component id. */
  readonly viewIdentities: Readonly<Record<string, number>>;
  readonly mountedNodes: Readonly<Record<string, InspectedNode>>;
}

export interface SurfaceViewProps {
  readonly runtime: SurfaceRuntime;
  readonly registry: CatalogRegistry;
  readonly readerState: ReaderStateStore;
  readonly diagnostics: DiagnosticsSink;
  readonly botId: string;
  readonly itemKey: string;
  readonly surfaceId: () => string | null;
  readonly acceptedActions?: () => readonly AcceptedAction[];
  readonly retryBlock?: (componentId: string) => void;
  readonly appearance?: BlockAppearance;
  /** Receives a reader of the rendered tree. */
  readonly inspect?: (read: () => SurfaceInspection) => void;
}

interface ChildEntry {
  readonly key: string;
  readonly node: ComponentNode;
}

interface RenderRecord {
  readonly componentId: string;
  readonly testID: string;
  node: () => ComponentNode | undefined;
  /** Child lists in the order the implementation created them. */
  readonly childLists: (() => readonly ChildEntry[])[];
}

interface Env extends SurfaceViewProps {
  readonly tick: () => number;
  readonly bump: () => void;
  readonly records: Map<string, RenderRecord>;
  readonly viewIds: Map<string, number>;
  readonly trackView: (identity: string) => (view: unknown) => void;
  readonly reportUnknown: (node: ComponentNode) => void;
}

/** Renders one A2UI surface of `runtime` through the registered catalog implementations. */
export function SurfaceView(props: SurfaceViewProps): JSX.Element {
  const tick = signal(0);
  let lastSurfaceId: string | null = null;
  let lastSurfaceVersion = -1;
  const bump = () => tick.update((n) => n + 1);
  cleanup(
    props.runtime.subscribe(() => {
      const sid = props.surfaceId();
      const ver = sid ? props.runtime.surfaceVersion(sid) : -1;
      if (sid === lastSurfaceId && ver === lastSurfaceVersion) return;
      lastSurfaceId = sid;
      lastSurfaceVersion = ver;
      bump();
    }),
  );

  const refIds = new WeakMap<object, number>();
  let nextViewId = 1;
  const viewIds = new Map<string, number>();
  const reported = new Set<string>();

  const env: Env = {
    ...props,
    tick: () => tick(),
    bump,
    records: new Map(),
    viewIds,
    trackView: (identity) => (view) => {
      if (!view || typeof view !== "object") return;
      let id = refIds.get(view);
      if (id === undefined) {
        id = nextViewId++;
        refIds.set(view, id);
      }
      viewIds.set(identity, id);
    },
    reportUnknown: (node) => {
      const surfaceId = props.surfaceId() ?? "";
      const key = JSON.stringify([surfaceId, node.componentId, node.type]);
      if (reported.has(key)) return;
      reported.add(key);
      props.diagnostics({ kind: "unknown_component", surfaceId, componentId: node.componentId, type: node.type });
    },
  };

  props.inspect?.(() => inspect(env));

  const rootEntries = (): readonly ChildEntry[] => {
    tick();
    const surfaceId = props.surfaceId();
    lastSurfaceId = surfaceId;
    lastSurfaceVersion = surfaceId ? props.runtime.surfaceVersion(surfaceId) : -1;
    const root = surfaceId ? props.runtime.root(surfaceId) : undefined;
    return root ? childEntries(env, [root]) : [];
  };

  return (
    <Each of={rootEntries()} key={(entry) => entry.key}>
      {(entry) => <NodeView env={env} node={() => entry().node} identity="root" />}
    </Each>
  );
}

/**
 * Render keys for one child list: component id, resolved catalog and type, plus an occurrence index among siblings
 * with the same id, catalog and type so repeated references stay distinct. Static siblings are keyed by identity
 * across revisions; a node whose catalog or type changes gets a new render instance.
 * TODO(#9): template instances share one component id, so their occurrence index is the row index and they
 * keep the spec's positional identity until A2UI gives template rows a data identity (a2ui#1745).
 */
export function siblingRenderKeys(nodes: readonly ComponentNode[], catalogOf: (node: ComponentNode) => string | undefined): string[] {
  const seen = new Map<string, number>();
  return nodes.map((node) => {
    const base = JSON.stringify([node.componentId, catalogOf(node) ?? "", node.state === "pending" ? "pending" : node.type]);
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `${base}#${occurrence}`;
  });
}

/** Unknown-type and cyclic children take no layout (adapter conformance); unknown ones emit a diagnostic. */
function childEntries(env: Env, nodes: readonly ComponentNode[]): ChildEntry[] {
  const shown = nodes.filter((node) => {
    if (node.state === "cyclic") return false;
    if (node.state === "unknown-type" || (node.state === "resolved" && !implementationOf(env, node))) {
      env.reportUnknown(node);
      return false;
    }
    return true;
  });
  const surfaceId = env.surfaceId();
  const keys = siblingRenderKeys(shown, (node) => (surfaceId ? env.runtime.catalogIdOf(surfaceId, node.componentId) : undefined));
  return shown.map((node, index) => ({ key: keys[index]!, node }));
}

function implementationOf(env: Env, node: ComponentNode) {
  const surfaceId = env.surfaceId();
  const catalogId = surfaceId ? env.runtime.catalogIdOf(surfaceId, node.componentId) : undefined;
  return catalogId ? env.registry.component(catalogId, node.type) : undefined;
}

export function makeNodeTestID(itemKey: string, node: ComponentNode): string {
  if (node.dataPath && node.dataPath !== "/") {
    const suffix = node.dataPath.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
    return `a2ui-${itemKey}-${node.componentId}-${suffix}`;
  }
  return `a2ui-${itemKey}-${node.componentId}`;
}

function NodeView(props: { env: Env; node: () => ComponentNode; identity: string }): JSX.Element {
  const { env, identity } = props;
  const initial = props.node();
  const testID = makeNodeTestID(env.itemKey, initial);
  const record: RenderRecord = {
    componentId: initial.componentId,
    testID,
    node: () => props.node(),
    childLists: [],
  };
  env.records.set(identity, record);
  const ref = env.trackView(identity);

  if (initial.state === "pending") {
    return <View testID={testID} ref={ref} />;
  }

  const registered = implementationOf(env, initial)!;
  const node = () => {
    env.tick();
    return props.node();
  };
  const rawProps = () => node().props;
  let cachedRaw: Readonly<Record<string, unknown>> | null = null;
  let cachedUnwrapped: Readonly<Record<string, unknown>> = {};
  const unwrappedProps = (): Readonly<Record<string, unknown>> => {
    const raw = rawProps();
    if (raw !== cachedRaw) {
      cachedRaw = raw;
      cachedUnwrapped = unwrapProps(raw);
    }
    return cachedUnwrapped;
  };
  const surfaceId = () => env.surfaceId() ?? "";
  const componentId = initial.componentId;

  const ctx: ComponentContext = {
    botId: env.botId,
    itemKey: env.itemKey,
    surfaceId,
    componentId,
    type: initial.type,
    testID,
    node,
    props: unwrappedProps,
    instance: () => env.runtime.instance(surfaceId(), componentId),
    write: (prop, value) => {
      const result = env.runtime.write(surfaceId(), rawProps()[prop], value);
      if (!result.ok) env.bump();
      return result;
    },
    dispatch: (prop = "action") => {
      const action = rawProps()[prop];
      if (typeof action !== "function") return;
      const pending = (action as (options?: { userActivation?: boolean }) => unknown)({ userActivation: true });
      if (pending && typeof (pending as Promise<unknown>).then === "function") {
        (pending as Promise<unknown>).then(env.bump, env.bump);
      }
      env.bump();
    },
    children: (nodes) => {
      const list = () => {
        env.tick();
        return childEntries(env, nodes());
      };
      record.childLists.push(list);
      return (
        <Each of={list()} key={(entry) => entry.key}>
          {(entry) => <NodeView env={env} node={() => entry().node} identity={`${identity}/${entry().key}`} />}
        </Each>
      );
    },
    readerValue: () => {
      env.tick();
      return env.readerState.get(env.botId, env.itemKey, componentId);
    },
    setReaderValue: (value) => {
      env.readerState.set(env.botId, env.itemKey, componentId, value);
      env.bump();
    },
    accessibility: () => canonicalAccessibility(rawProps()),
    ref,
    textFormat: (prop) => textFormatOf(registered.definition, prop),
    blockStatus: () => {
      env.tick();
      const status = env.runtime.surface(surfaceId())?.dataModel.get(`/status/${componentId}`);
      return isBlockStatus(status) ? status : undefined;
    },
    retry: () => env.retryBlock?.(componentId),
    acceptedActions: () => (env.acceptedActions?.() ?? []).filter((a) => a.sourceComponentId === componentId),
    diagnostic: env.diagnostics,
  };

  const block = env.appearance?.block;
  const renderBody = () => {
    // A hidden node renders again when shown, so its child lists are recorded afresh.
    record.childLists.length = 0;
    const content = registered.implementation.render(ctx);
    return block ? block({ componentId, status: ctx.blockStatus, retry: ctx.retry }, content) : content;
  };
  const rules = env.registry.visibilityRules();
  if (rules.length === 0) return renderBody();

  const scope: VisibilityScope = {
    component: (id) => env.runtime.instance(surfaceId(), id),
    components: () => env.runtime.instances(surfaceId()),
    readerValue: (id) => env.readerState.get(env.botId, env.itemKey, id),
  };
  const visible = () => {
    env.tick();
    const instance = ctx.instance();
    return instance ? rules.every((rule) => rule(instance, scope)) : true;
  };
  return <If when={visible()}>{renderBody()}</If>;
}

function inspect(env: Env): SurfaceInspection {
  const viewIdentities: Record<string, number> = {};
  const mountedNodes: Record<string, InspectedNode> = {};
  const visit = (identity: string, path: string) => {
    const record = env.records.get(identity);
    const node = record?.node();
    if (!record || !node) return;
    const viewId = env.viewIds.get(identity) ?? null;
    if (viewId !== null) {
      viewIdentities[path] = viewId;
      viewIdentities[node.componentId] = viewId;
    }
    mountedNodes[path] = {
      path,
      renderKey: identity,
      componentId: node.componentId,
      type: node.type,
      state: node.state,
      testID: record.testID,
      viewId,
    };
    let index = 0;
    for (const list of record.childLists) {
      for (const entry of list()) {
        visit(`${identity}/${entry.key}`, `${path}/children/${index}`);
        index += 1;
      }
    }
  };
  visit("root", "root");
  return { viewIdentities, mountedNodes };
}

/** Binding values unwrapped, in arrays and plain objects too; nodes and closures pass through. */
export function unwrapProps(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in props) {
    if (!Object.hasOwn(props, key)) continue;
    out[key] = unwrapValue(props[key]);
  }
  return out;
}

export function unwrapValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (value instanceof ResolvedBinding) return value.value;
  if (Array.isArray(value)) return value.map(unwrapValue);
  if (!isComponentNode(value) && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const key in value as Record<string, unknown>) {
      if (!Object.hasOwn(value, key)) continue;
      out[key] = unwrapValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Canonical A2UI v1.0 `@accessibility` only; the resolver has already resolved its `@path` values. */
function canonicalAccessibility(props: Readonly<Record<string, unknown>>): NativeAccessibility {
  const raw = props["@accessibility"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const label = unwrapValue(rec.label);
  const description = unwrapValue(rec.description);
  const live = unwrapValue(rec.live);
  const hidden = unwrapValue(rec.hidden);
  return {
    ...(typeof label === "string" ? { accessibilityLabel: label } : {}),
    ...(typeof description === "string" ? { accessibilityDescription: description } : {}),
    ...(live === "none" || live === "polite" || live === "assertive" ? { accessibilityLiveRegion: live } : {}),
    ...(typeof hidden === "boolean" ? { accessibilityElementsHidden: hidden } : {}),
  };
}

const BLOCK_STATUSES = new Set(["ready", "partial", "empty", "degraded", "failed"]);

function isBlockStatus(value: unknown): value is BlockStatus {
  return typeof value === "string" && BLOCK_STATUSES.has(value);
}
