/** Shared fixtures for SurfaceItemController unit tests on the Rust-backed nsh-gen-ui API. */
import {
  createSurfaceController,
  type ControllerLifecycleEvent,
  type CreateSurfaceMessage,
  type ReadResult,
  type SurfaceItemController,
} from "nsh-gen-ui";

export const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

export const textSurface = (itemKey: string, rev: number): ReadResult => {
  const createSurface: CreateSurfaceMessage = {
    version: "1.0",
    createSurface: {
      surfaceId: `${itemKey}.r${rev}`,
      catalogId: STANDARD_CATALOG_ID,
      components: [{ id: "root", component: "Text", text: `rev ${rev}` }],
      dataModel: { bindings: {}, status: {}, ui: { choice: "annual" } },
    },
  };
  return { kind: "surface", rev, createSurface };
};

export const upgrade = (n: number): ReadResult => ({
  kind: "upgrade_required",
  reason: "unknown_item_catalog",
  missingCatalogIds: [`example/${n}/v1`],
});

export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** A controller whose reads settle only when the test resolves or rejects them, in any order. */
export function deferredController(itemKey = "item"): {
  controller: SurfaceItemController;
  replies: Array<(result: ReadResult) => void>;
  rejects: Array<(error: unknown) => void>;
  events: ControllerLifecycleEvent[];
  notifications: number[];
} {
  const replies: Array<(result: ReadResult) => void> = [];
  const rejects: Array<(error: unknown) => void> = [];
  const events: ControllerLifecycleEvent[] = [];
  const notifications: number[] = [];

  const controller = createSurfaceController({
    botId: "bot",
    itemKey,
    read: () =>
      new Promise<ReadResult>((resolve, reject) => {
        replies.push(resolve);
        rejects.push(reject);
      }),
    onLifecycle: (ev) => events.push(ev),
  });
  controller.subscribe(() => notifications.push(notifications.length + 1));

  return { controller, replies, rejects, events, notifications };
}
