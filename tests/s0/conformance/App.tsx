import { host, mount, openUrl, signal, Text, View } from "nsh";
import { peekValue, type ComponentApi, type ComponentNode, type ProcessableMessage } from "@a2ui/web_core";
import { ReaderStateStore, unwrapResolved } from "../../../spike/renderer/core.ts";
import {
  A2uiNshSurface,
  extractInfoHints,
  getDirectAdapterChildren,
  makeNodeTestID,
  type DomainComponentRenderer,
  type NshAdapterDiagnostics,
} from "../../../spike/renderer/nsh-adapter.tsx";
import {
  ConformanceSurfaceHost,
  unwrapConformanceValue,
  type ExtraCatalogEntry,
} from "../../../spike/renderer/conformance-adapter.ts";

interface ConformanceLaunchParams {
  readonly basicCatalogDoc: Record<string, unknown>;
  readonly extraCatalogs?: readonly ExtraCatalogEntry[];
  readonly strictMode?: boolean;
}

const params = (host.params ?? {}) as unknown as ConformanceLaunchParams;
const revTick = signal(0);
const mounted = signal(true);
const readerState = new ReaderStateStore();
const diagnosticsRef: { current: (() => NshAdapterDiagnostics) | null } = { current: null };

const session = new ConformanceSurfaceHost({
  basicCatalogDoc: params.basicCatalogDoc,
  extraCatalogs: params.extraCatalogs ?? [],
  strictMode: params.strictMode,
  onOpenUrl: (url: string) => openUrl(url),
  onChange: () => revTick.update((n) => n + 1),
});

// Generic native NSH renderer for extra custom catalog components declared by conformance cases (e.g. StatusBadge).
const domainRenderers = new Map<string, DomainComponentRenderer>();
for (const cat of params.extraCatalogs ?? []) {
  for (const compName of Object.keys(cat.components ?? {})) {
    domainRenderers.set(compName, ({ getProps }) => {
      const textVal = () => {
        const p = getProps();
        const parts: string[] = [];
        for (const [k, v] of Object.entries(p)) {
          if (k === "component" || k.startsWith("@")) continue;
          const u = unwrapResolved(v);
          if (typeof u === "string" || typeof u === "number") parts.push(String(u));
        }
        return parts.join(" ");
      };
      return <Text class="text-sm text-foreground">{textVal()}</Text>;
    });
  }
}

const openModalIds = new Set<string>();

function serializeViewNode(node: ComponentNode<ComponentApi>, nodePath: string): Record<string, unknown> {
  const props = peekValue(node.props);
  const actualType =
    node.state === "cyclic" && node.type === "Placeholder"
      ? (session.getDeclaredComponentType(node.componentId) ?? node.type)
      : node.type;

  const plainProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (k === "children" || k === "child" || k === "tabs" || k === "trigger" || k === "content" || k === "action") {
      continue;
    }
    const unwrapped = unwrapConformanceValue(v);
    if (typeof unwrapped !== "function") {
      plainProps[k] = unwrapped;
    }
  }
  const hints = extractInfoHints(props);
  const kids = getDirectAdapterChildren(
    node,
    (cid) => readerState.getTab("conformance", "conf", cid),
    (cid) => openModalIds.has(cid),
  );
  return {
    path: nodePath,
    id: node.componentId,
    testID: makeNodeTestID("conf", node),
    type: actualType,
    state: node.state,
    props: plainProps,
    hints,
    children: kids.map((child, idx) => serializeViewNode(child, `${nodePath}/children/${idx}`)),
  };
}

host.on("clear_step_buffers", () => {
  session.clearStepBuffers();
});

host.on("process_messages", (messages: unknown) => {
  session.clearStepBuffers();
  session.processMessages((messages ?? []) as ProcessableMessage[]);
  revTick.update((n) => n + 1);
});

host.on("programmatic_invoke", (payload: unknown) => {
  const p = payload as { targetNode: string; userActivation?: boolean };
  session.clearStepBuffers();
  session.programmaticInvoke(p.targetNode, p.userActivation ?? false);
  revTick.update((n) => n + 1);
});

host.on("unmount_surface", () => {
  mounted.set(false);
  session.unmount();
  revTick.update((n) => n + 1);
});

host.on("snapshot_state", (payload: unknown) => {
  const req = (payload ?? {}) as { disposedCheckIds?: string[] };
  const root = session.rootNode;
  const disposed: Record<string, boolean> = {};
  for (const id of req.disposedCheckIds ?? []) {
    disposed[id] = session.isNodeDisposed(id);
  }
  // Detect any open modal by checking mountedNodes for Modal content paths.
  const diag = diagnosticsRef.current ? diagnosticsRef.current() : null;
  if (diag) {
    for (const info of Object.values(diag.mountedNodes)) {
      if (info.type === "Modal") {
        const contentKey = `${info.path}/children/1`;
        if (diag.mountedNodes[contentKey]) {
          openModalIds.add(info.componentId);
        }
      }
    }
  }
  host.post("state", {
    viewTree: root && mounted() ? serializeViewNode(root, "root") : null,
    viewIdentities: diag?.viewIdentities ?? {},
    mountedNodes: diag?.mountedNodes ?? {},
    dataModel: session.getDataModelRoot() ?? null,
    actions: session.actions,
    errors: session.errors,
    outbound: session.outbound,
    activeSubscriptions: session.activeSubscriptionCount,
    surfaceRemoved: !session.hasSurface("adapter_surface"),
    hasAnySurface: session.surface !== null,
    themeAbsent: session.isThemeAbsent(),
    disposed,
  });
});

function ConformanceApp() {
  return (
    <View testID="conformance-shell" class="flex-1 bg-background p-2">
      <If when={mounted()}>
        <A2uiNshSurface
          botId="conformance"
          itemKey="conf"
          controller={session}
          readerState={readerState}
          domainRenderers={domainRenderers}
          revTick={() => revTick()}
          useTextFieldDrafts={false}
          diagnosticsRef={diagnosticsRef}
        />
      </If>
    </View>
  );
}

mount(ConformanceApp);
