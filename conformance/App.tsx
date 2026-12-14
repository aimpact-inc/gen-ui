import { host, mount, signal, View } from "nsh";
import { ConformanceSurface } from "gen-ui-conformance/native";
import type { ExtraCatalogEntry } from "./harness.ts";
import { ConformanceSession } from "./session.tsx";

interface ConformanceLaunchParams {
  readonly basicCatalogDoc: Record<string, unknown>;
  readonly extraCatalogs?: readonly ExtraCatalogEntry[];
  readonly strictMode?: boolean;
}

const params = (host.params ?? {}) as unknown as ConformanceLaunchParams;
const mounted = signal(true);

const session = new ConformanceSession({
  basicCatalogDoc: params.basicCatalogDoc,
  extraCatalogs: params.extraCatalogs ?? [],
  strictMode: params.strictMode,
});

host.on("clear_step_buffers", () => session.clearStepBuffers());

host.on("process_messages", (batch: unknown) => {
  session.clearStepBuffers();
  session.processMessages(batch);
});

host.on("programmatic_invoke", (payload: unknown) => {
  const p = payload as { targetNode: string; userActivation?: boolean };
  session.clearStepBuffers();
  void session.programmaticInvoke(p.targetNode, p.userActivation ?? false).catch(() => {});
});

host.on("unmount_surface", () => {
  mounted.set(false);
  session.unmount();
});

host.on("snapshot_state", (payload: unknown) => {
  const req = (payload ?? {}) as { disposedCheckIds?: string[] };
  void session.snapshotState(req.disposedCheckIds ?? []).then((state) => {
    host.post("state", state);
  });
});

function ConformanceApp() {
  return (
    <View testID="conformance-shell" class="flex-1 bg-background p-2">
      <If when={mounted()}>
        <ConformanceSurface sessionId={session.id} />
      </If>
    </View>
  );
}

mount(ConformanceApp);
