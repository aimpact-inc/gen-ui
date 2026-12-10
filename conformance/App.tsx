import { host, mount, openUrl, signal, View } from "nsh";
import { isComponentNode, peekValue, type ComponentNode } from "@a2ui/web_core";
import { SurfaceView, makeNodeTestID, unwrapValue, type SurfaceInspection } from "../src/index.ts";
import { extractInfoHints } from "../tests/renderer/support/catalogs.tsx";
import type { ExtraCatalogEntry } from "./harness.ts";
import { ConformanceSession } from "./session.tsx";

interface ConformanceLaunchParams {
  readonly basicCatalogDoc: Record<string, unknown>;
  readonly extraCatalogs?: readonly ExtraCatalogEntry[];
  readonly strictMode?: boolean;
}

const params = (host.params ?? {}) as unknown as ConformanceLaunchParams;
const mounted = signal(true);
let inspect: (() => SurfaceInspection) | null = null;

const session = new ConformanceSession({
  basicCatalogDoc: params.basicCatalogDoc,
  extraCatalogs: params.extraCatalogs ?? [],
  strictMode: params.strictMode,
  onOpenUrl: (url: string) => openUrl(url),
});

function nodesIn(value: unknown): ComponentNode[] {
  if (isComponentNode(value)) return [value];
  return Array.isArray(value) ? value.filter(isComponentNode) : [];
}

/** Active tab child for Tabs and open-only content for Modal, mirroring how the basic catalog renders them. */
function childrenOf(node: ComponentNode): ComponentNode[] {
  const props = peekValue(node.props) as Record<string, unknown>;
  if (Array.isArray(props.tabs)) {
    const tabs = props.tabs as Array<{ child?: unknown }>;
    const stored = session.readerState.get("conformance", "conf", node.componentId);
    const index = typeof stored === "number" && stored < tabs.length ? stored : 0;
    return nodesIn(tabs[index]?.child);
  }
  if (node.type === "Modal") {
    const open = session.readerState.get("conformance", "conf", node.componentId) === true;
    return [...nodesIn(props.trigger), ...(open ? nodesIn(props.content) : [])];
  }
  return [...nodesIn(props.child), ...nodesIn(props.children)];
}

const SKIPPED_PROPS = new Set(["children", "child", "tabs", "trigger", "content", "action"]);

function serializeViewNode(node: ComponentNode, nodePath: string): Record<string, unknown> {
  const props = peekValue(node.props) as Record<string, unknown>;
  const type = node.state === "cyclic" && node.type === "Placeholder" ? (session.getDeclaredComponentType(node.componentId) ?? node.type) : node.type;
  const plainProps: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (SKIPPED_PROPS.has(key)) continue;
    const unwrapped = unwrapValue(value);
    if (typeof unwrapped !== "function") plainProps[key] = unwrapped;
  }
  return {
    path: nodePath,
    id: node.componentId,
    testID: makeNodeTestID("conf", node),
    type,
    state: node.state,
    props: plainProps,
    hints: extractInfoHints(props),
    children: childrenOf(node).map((child, idx) => serializeViewNode(child, `${nodePath}/children/${idx}`)),
  };
}

host.on("clear_step_buffers", () => session.clearStepBuffers());

host.on("process_messages", (batch: unknown) => {
  session.clearStepBuffers();
  session.processMessages(batch);
});

host.on("programmatic_invoke", (payload: unknown) => {
  const p = payload as { targetNode: string; userActivation?: boolean };
  session.clearStepBuffers();
  session.programmaticInvoke(p.targetNode, p.userActivation ?? false);
});

host.on("unmount_surface", () => {
  mounted.set(false);
  session.unmount();
});

host.on("snapshot_state", (payload: unknown) => {
  const req = (payload ?? {}) as { disposedCheckIds?: string[] };
  const root = session.rootNode;
  const disposed: Record<string, boolean> = {};
  for (const id of req.disposedCheckIds ?? []) disposed[id] = session.isNodeDisposed(id);
  const diag = inspect?.() ?? null;
  const targetSurfaceId = session.lastCreatedSurfaceId ?? "adapter_surface";
  host.post("state", {
    viewTree: root && mounted() ? serializeViewNode(root, "root") : null,
    viewIdentities: diag?.viewIdentities ?? {},
    mountedNodes: diag?.mountedNodes ?? {},
    dataModel: session.getDataModelRoot() ?? null,
    actions: session.actions,
    errors: session.errors,
    outbound: session.outbound,
    activeSubscriptions: session.activeSubscriptionCount,
    surfaceRemoved: !session.hasSurface(targetSurfaceId),
    surfaceIds: Array.from(session.runtime.processor.model.surfacesMap.keys()),
    themeAbsent: session.isThemeAbsent(),
    disposed,
  });
});

function ConformanceApp() {
  return (
    <View testID="conformance-shell" class="flex-1 bg-background p-2">
      <If when={mounted()}>
        <SurfaceView
          runtime={session.runtime}
          registry={session.registry}
          readerState={session.readerState}
          diagnostics={(d) => session.diagnostics.push(d)}
          botId="conformance"
          itemKey="conf"
          surfaceId={() => session.surfaceId}
          inspect={(read) => (inspect = read)}
        />
      </If>
    </View>
  );
}

mount(ConformanceApp);
