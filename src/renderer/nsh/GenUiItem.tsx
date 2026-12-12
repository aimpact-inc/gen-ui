import { cleanup, effect, signal, View, type JSX } from "nsh";
import type { GenUiRenderer, ItemController } from "../renderer.ts";
import type { ItemProjection, UpgradeRequiredRead } from "../types.ts";
import { SurfaceView, type BlockAppearance, type SurfaceInspection } from "./SurfaceView.tsx";

export interface ItemAppearance extends BlockAppearance {
  /** Shown in place of the item when the Host answers `upgrade_required`; nothing is shown without it. */
  readonly upgradeRequired?: (read: UpgradeRequiredRead) => JSX.Element;
}

export interface GenUiItemProps {
  readonly renderer: GenUiRenderer;
  readonly botId: string;
  readonly itemKey: string;
  /** The item projection from the app's transcript; a newer `rev` reads and mounts the new revision. */
  readonly projection: () => ItemProjection;
  readonly appearance?: ItemAppearance;
  readonly inspect?: (read: () => SurfaceInspection) => void;
  /** Receives the item's controller, for apps that drive print or export from its mounted surface. */
  readonly controller?: (controller: ItemController) => void;
}

/**
 * One generative UI item. Mounting reads the projected revision; unmounting emits `deleteSurface`,
 * so a later mount creates the surface again, with the reader state the renderer kept for it: tab and
 * filter values, and the reader's `/ui` writes when the revision is the same.
 */
export function GenUiItem(props: GenUiItemProps): JSX.Element {
  const { renderer } = props;
  const controller = renderer.item(props.botId, props.itemKey);
  props.controller?.(controller);
  const tick = signal(0);
  const stop = controller.subscribe(() => tick.update((n) => n + 1));
  cleanup(() => {
    stop();
    controller.unmount();
  });
  effect(() => controller.setProjection(props.projection()));

  const mounted = () => {
    tick();
    return controller.mounted;
  };
  const upgrade = () => {
    tick();
    return controller.upgradeRequired;
  };

  return (
    <View testID={`surface-${props.itemKey}`}>
      <If when={upgrade()}>{(read) => props.appearance?.upgradeRequired?.(read()) ?? <View />}</If>
      <If when={!upgrade() && mounted() !== null}>
        <SurfaceView
          runtime={renderer.runtime}
          registry={renderer.registry}
          readerState={renderer.readerState}
          diagnostics={renderer.diagnostics}
          botId={props.botId}
          itemKey={props.itemKey}
          surfaceId={() => mounted()?.surfaceId ?? null}
          acceptedActions={() => {
            tick();
            return controller.acceptedActions;
          }}
          retryBlock={(componentId) => controller.retryBlock(componentId)}
          appearance={props.appearance}
          inspect={props.inspect}
        />
      </If>
    </View>
  );
}
