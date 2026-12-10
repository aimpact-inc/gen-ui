import { Text, type JSX } from "nsh";
import {
  CatalogRegistry,
  isComponentNode,
  ReaderStateStore,
  SurfaceRuntime,
  type ComponentNode,
  type FunctionImplementation,
  type OutboundMessageListener,
  type RendererDiagnostic,
} from "../src/index.ts";
import { createBasicCatalogFunctions } from "../src/renderer/core/basic-functions.ts";
import { basicCatalogComponents, propComponent } from "../tests/renderer/support/catalogs.tsx";
import { isRecord, substituteLastCallId, validateAgentToRendererBatch, type ExtraCatalogEntry, type ProcessableMessage } from "./harness.ts";

/** Renders a case's inline custom component (e.g. `StatusBadge`) from its string and number props. */
function TextOfProps(props: { props: () => Readonly<Record<string, unknown>> }): JSX.Element {
  const text = () =>
    Object.entries(props.props())
      .filter(([key, value]) => key !== "component" && !key.startsWith("@") && (typeof value === "string" || typeof value === "number"))
      .map(([, value]) => String(value))
      .join(" ");
  return <Text class="text-sm text-foreground">{text()}</Text>;
}

/** Basic-catalog functions with `openUrl` wired to NSH (user-activation gated) plus the corpus' counter helper. */
function basicFunctions(onOpenUrl: (url: string) => void | Promise<unknown>): FunctionImplementation[] {
  const basic = createBasicCatalogFunctions({ onOpenUrl });
  const incrementCounter: FunctionImplementation = {
    name: "incrementCounter",
    returnType: "void",
    execute: (args, context) => {
      const targetPath =
        typeof args.path === "string"
          ? args.path
          : typeof args.targetPath === "string"
            ? args.targetPath
            : "/counter";
      const delta = typeof args.step === "number" ? args.step : typeof args.amount === "number" ? args.amount : 1;
      context.dataModel.set(targetPath, Number(context.dataModel.get(targetPath) ?? 0) + delta);
    },
  };
  return [...basic, incrementCounter];
}

/**
 * One conformance case's session over the public gen-ui renderer (`SurfaceRuntime`, `CatalogRegistry`,
 * `ReaderStateStore`), recording actions, surface errors, outbound wire envelopes and diagnostics.
 */
export class ConformanceSession {
  readonly registry = new CatalogRegistry();
  readonly readerState = new ReaderStateStore();
  readonly runtime: SurfaceRuntime;
  readonly actions: Array<Record<string, unknown>> = [];
  readonly errors: Array<Record<string, unknown>> = [];
  readonly outbound: Array<Record<string, unknown>> = [];
  readonly diagnostics: RendererDiagnostic[] = [];
  #surfaceId: string | null = null;
  #lastCreatedSurfaceId: string | null = null;
  #unmounted = false;
  #lastCallId: string | undefined;
  readonly #seen = new Map<string, ComponentNode>();

  constructor(options: {
    readonly basicCatalogDoc: Record<string, unknown>;
    readonly extraCatalogs: readonly ExtraCatalogEntry[];
    readonly strictMode?: boolean;
    readonly onOpenUrl: (url: string) => void | Promise<unknown>;
  }) {
    this.registry.register({
      definition: options.basicCatalogDoc as never,
      components: basicCatalogComponents({ textFieldDrafts: false }),
      functions: basicFunctions(options.onOpenUrl),
    });
    for (const entry of options.extraCatalogs) {
      const components = Object.fromEntries(
        Object.keys(entry.components ?? {}).map((name) => [
          name,
          propComponent((props) => <TextOfProps props={props} />),
        ]),
      );
      this.registry.register({ definition: entry as never, components });
    }
    const outboundListener: OutboundMessageListener = (msg) => {
      const rec = JSON.parse(JSON.stringify(msg)) as Record<string, unknown>;
      this.outbound.push(rec);
      const callId = (rec.callAgentFunction as { functionCallId?: string } | undefined)?.functionCallId;
      if (callId) this.#lastCallId = callId;
    };
    this.runtime = new SurfaceRuntime({
      registry: this.registry,
      profile: false,
      diagnostics: (d) => this.diagnostics.push(d),
      outboundListener,
      validationConfig:
        options.strictMode === false
          ? { allowOrphanComponents: true, allowDanglingReferences: true, allowMissingRoot: true, allowUnknownElements: true }
          : undefined,
    });
    this.runtime.onSurfaceCreated((surface) => {
      this.#surfaceId = surface.id;
      this.#lastCreatedSurfaceId = surface.id;
      surface.onError.subscribe((err) => {
        const surfaceId = err.surfaceId ?? surface.id;
        this.errors.push({ code: err.code, message: err.message, surfaceId, ...(err.path !== undefined ? { path: err.path } : {}) });
        const payload: Record<string, unknown> = { code: err.code, message: err.message };
        if (err.functionCallId !== undefined) payload.functionCallId = err.functionCallId;
        else payload.surfaceId = surfaceId;
        if (err.path !== undefined) payload.path = err.path;
        this.outbound.push({ version: "1.0", error: payload });
      });
      surface.onAction.subscribe((action) => {
        this.actions.push({
          name: action.name,
          surfaceId: action.surfaceId,
          sourceComponentId: action.sourceComponentId,
          context: action.context ?? {},
        });
        const payload: Record<string, unknown> = {
          name: action.name,
          surfaceId: action.surfaceId,
          sourceComponentId: action.sourceComponentId,
          timestamp: action.timestamp,
          context: action.context ?? {},
        };
        if (action.userMessage !== undefined) payload.userMessage = action.userMessage;
        if (action.metadata !== undefined) payload.metadata = action.metadata;
        this.outbound.push({ version: "1.0", action: payload });
      });
    });
    this.runtime.onSurfaceDeleted((id) => {
      if (id === this.#surfaceId) this.#unmounted = true;
    });
  }

  get surfaceId(): string | null {
    return this.#unmounted ? null : this.#surfaceId;
  }

  get lastCreatedSurfaceId(): string | null {
    return this.#lastCreatedSurfaceId;
  }

  get rootNode(): ComponentNode | undefined {
    const id = this.surfaceId;
    const root = id ? this.runtime.root(id) : undefined;
    if (root) this.#record(root);
    return root;
  }

  get activeSubscriptionCount(): number {
    return this.#surfaceId ? this.runtime.activeNodeCount(this.#surfaceId) : 0;
  }

  clearStepBuffers(): void {
    this.actions.length = 0;
    this.errors.length = 0;
    this.outbound.length = 0;
  }

  processMessages(batch: unknown): void {
    const validated = validateAgentToRendererBatch(batch);
    if (!validated.ok) {
      this.errors.push(...validated.errors.map((e) => ({ ...e })));
      return;
    }
    const messages = validated.messages.map((m) => substituteLastCallId(m, this.#lastCallId)) as ProcessableMessage[];
    for (const err of this.runtime.process(messages)) this.errors.push(err);
    void this.rootNode;
  }

  programmaticInvoke(componentId: string, userActivation = false): void {
    void this.rootNode;
    if (!this.#surfaceId) throw new Error(`Missing surface for programmatic_invoke("${componentId}")`);
    const pending = this.runtime.invokeAction(this.#surfaceId, componentId, "action", { userActivation });
    if (pending && typeof (pending as Promise<void>).catch === "function") (pending as Promise<void>).catch(() => {});
  }

  isNodeDisposed(componentId: string): boolean {
    return Boolean(this.#seen.get(componentId)?.disposed);
  }

  getDeclaredComponentType(componentId: string): string | undefined {
    return this.#surfaceId ? this.runtime.surface(this.#surfaceId)?.component(componentId)?.type : undefined;
  }

  getDataModelRoot(): unknown {
    return this.#surfaceId ? this.runtime.surface(this.#surfaceId)?.dataModel.get("/") : undefined;
  }

  hasSurface(surfaceId: string): boolean {
    return this.runtime.surface(surfaceId) !== undefined;
  }

  isThemeAbsent(): boolean {
    const theme = this.#surfaceId ? this.runtime.surface(this.#surfaceId)?.theme : undefined;
    return theme === undefined || Object.keys(theme).length === 0;
  }

  /** Unmounting the view deletes the surface, matching the renderer lifecycle (ADR-068 D2). */
  unmount(): void {
    if (this.#unmounted) return;
    this.#unmounted = true;
    if (this.#surfaceId) this.runtime.deleteSurface(this.#surfaceId);
  }

  #record(node: ComponentNode): void {
    this.#seen.set(node.componentId, node);
    const props = node.props;
    for (const key of ["children", "child", "trigger", "content"]) {
      const value = props[key];
      for (const child of Array.isArray(value) ? value : [value]) if (isComponentNode(child)) this.#record(child);
    }
    if (Array.isArray(props.tabs)) {
      for (const tab of props.tabs) if (isRecord(tab) && isComponentNode(tab.child)) this.#record(tab.child);
    }
  }
}
