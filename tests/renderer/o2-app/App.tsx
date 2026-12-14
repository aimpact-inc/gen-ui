/**
 * ADR-068 O2 size probe: the smallest app that mounts one generative UI item through the package entry,
 * using the built-in Rust standard catalog. Built with `nsh build --release`; its JS bundle is measured.
 */
import { mount, signal, View } from "nsh";
import {
  createSurfaceController,
  GenUiSurface,
  ReaderStateStore,
  type CreateSurfaceMessage,
  type ReadResult,
} from "nsh-gen-ui";

const surface: CreateSurfaceMessage = {
  version: "1.0",
  createSurface: {
    surfaceId: "item.r1",
    catalogId: "aimpact-inc/gen-ui/standard/v1",
    components: [{ id: "root", component: "Text", text: "Hello **gen-ui**" }],
    dataModel: { bindings: {}, status: {}, ui: {} },
  },
};

const read = async (): Promise<ReadResult> => ({
  kind: "surface",
  rev: 1,
  createSurface: surface,
});

const readerState = new ReaderStateStore();
const controller = createSurfaceController({
  botId: "bot",
  itemKey: "item",
  read,
});
const snap = signal(controller.snapshot);
controller.subscribe(() => snap.set(controller.snapshot));
controller.setProjection({ rev: 1, acceptedActions: [] });

mount(() => (
  <View class="flex-1 bg-background p-4">
    <GenUiSurface
      botId="bot"
      itemKey="item"
      surface={snap().surface}
      projection={snap().projection}
      readerState={readerState}
    />
  </View>
));
