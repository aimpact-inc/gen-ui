import { Text, type JSX } from "nsh";
import { z } from "zod";
import {
  createFunctionImplementation,
  isComponentNode,
  peekValue,
  type ComponentNode,
  type FunctionImplementation,
  type OutboundMessageListener,
  type ProcessableMessage,
} from "@a2ui/web_core";
import { createBasicCatalogFunctions } from "@a2ui/web_core/catalogs/basic/v1";
import {
  CatalogRegistry,
  ReaderStateStore,
  SurfaceRuntime,
  type RendererDiagnostic,
} from "../src/index.ts";
import { basicCatalogComponents, propComponent } from "../tests/renderer/support/catalogs.tsx";
import { isRecord, substituteLastCallId, validateAgentToRendererBatch, type ExtraCatalogEntry } from "./harness.ts";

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
  const basic = createBasicCatalogFunctions().map((fn) =>
    fn.name !== "openUrl"
      ? fn
      : createFunctionImplementation(
          { name: "openUrl", returnType: "void", schema: fn.schema, allowedCallers: fn.allowedCallers, requiresUserActivation: true },
          (args: { url?: string }) => {
            if (typeof args.url === "string") void onOpenUrl(args.url);
          },
        ),
  );
  const incrementCounter = createFunctionImplementation(
    {
      name: "incrementCounter",
      returnType: "void",
      schema: z.object({ path: z.string().optional(), targetPath: z.string().optional(), step: z.any().optional(), amount: z.any().optional() }),
    },
    (args: { path?: string; targetPath?: string; step?: unknown; amount?: unknown }, context) => {
      const targetPath = args.path ?? args.targetPath ?? "/counter";
      const delta = typeof args.step === "number" ? args.step : typeof args.amount === "number" ? args.amount : 1;
      context.dataModel.set(targetPath, Number(context.dataModel.get(targetPath) ?? 0) + delta);
    },
  );
  return [...(basic as unknown as FunctionImplementation[]), incrementCounter];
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
    const model = this.runtime.processor.model;
    model.onSurfaceCreated.subscribe((surface) => {
      this.#surfaceId = surface.id;
      this.#lastCreatedSurfaceId = surface.id;
      surface.onError.subscribe((err) => {
        const rec = err as unknown as Record<string, unknown>;
        const surfaceId = typeof rec.surfaceId === "string" ? rec.surfaceId : surface.id;
        this.errors.push({ code: rec.code, message: rec.message, surfaceId, ...(typeof rec.path === "string" ? { path: rec.path } : {}) });
        const payload: Record<string, unknown> = { code: rec.code, message: rec.message };
        if (typeof rec.functionCallId === "string") payload.functionCallId = rec.functionCallId;
        else payload.surfaceId = surfaceId;
        if (typeof rec.path === "string") payload.path = rec.path;
        this.outbound.push({ version: "1.0", error: payload });
      });
      surface.onAction.subscribe((action) => {
        const rec = action as unknown as Record<string, unknown>;
        this.actions.push({ name: rec.name, surfaceId: rec.surfaceId, sourceComponentId: rec.sourceComponentId, context: rec.context ?? {} });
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
    });
    model.onSurfaceDeleted.subscribe((id) => {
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
    const node = this.#seen.get(componentId);
    const surface = this.#surfaceId ? this.runtime.surface(this.#surfaceId) : undefined;
    const compModel = surface?.componentsModel.get(componentId);
    const dataContext = node?.context?.dataContext;
    if (!compModel || !dataContext) throw new Error(`Missing componentModel/dataContext for programmatic_invoke("${componentId}")`);
    const pending = dataContext.resolveAction(compModel.properties.action as Record<string, unknown>, { userActivation });
    if (pending && typeof (pending as Promise<void>).catch === "function") (pending as Promise<void>).catch(() => {});
  }

  isNodeDisposed(componentId: string): boolean {
    return Boolean(this.#seen.get(componentId)?.disposed);
  }

  getDeclaredComponentType(componentId: string): string | undefined {
    return this.#surfaceId ? this.runtime.surface(this.#surfaceId)?.componentsModel.get(componentId)?.type : undefined;
  }

  getDataModelRoot(): unknown {
    return this.#surfaceId ? this.runtime.surface(this.#surfaceId)?.dataModel.get("/") : undefined;
  }

  hasSurface(surfaceId: string): boolean {
    return this.runtime.processor.model.getSurface(surfaceId) !== undefined;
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
    const props = peekValue(node.props) as Record<string, unknown>;
    for (const key of ["children", "child", "trigger", "content"]) {
      const value = props[key];
      for (const child of Array.isArray(value) ? value : [value]) if (isComponentNode(child)) this.#record(child);
    }
    if (Array.isArray(props.tabs)) {
      for (const tab of props.tabs) if (isRecord(tab) && isComponentNode(tab.child)) this.#record(tab.child);
    }
  }
}
