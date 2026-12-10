import { Text, untracked, View, type JSX } from "nsh";
import { Button } from "nsh/base";
import type { BlockAppearance, BlockStatus, UpgradeRequiredRead } from "../../../src/index.ts";
import { valueAt } from "../pointer.ts";

/** Text gen-ui shows on its own behalf. The app supplies it from its i18n; gen-ui has no default. */
export interface StandardStrings {
  /** What screen readers hear for a missing value. */
  readonly noValue: string;
  /** The label above model-written prose. */
  readonly aiInterpretation: string;
  /** The line naming the date of a block's data, from the value at its declared `asOf` pointer. */
  readonly dataAsOf: (asOf: string) => string;
  /** The word for each block status; `Status` shows it when the model gave no label. */
  readonly status: Readonly<Record<BlockStatus, string>>;
  readonly blockFailed: string;
  readonly blockDegraded: string;
  readonly retry: string;
  /** The cancel button of `Confirm` when the model gave no `cancelLabel`. */
  readonly cancel: string;
  readonly upgradeRequired: string;
}

/** Model-written text: always the `ai-narrative` tokens, never the verified-data foreground. */
export const MODEL_TEXT = "text-ai-narrative-foreground";
/** gen-ui's own secondary text, and every failed or degraded state. */
export const MUTED_TEXT = "text-muted-foreground";

const STATUS_SYMBOL: Readonly<Record<BlockStatus, string>> = {
  ready: "●",
  partial: "◔",
  empty: "○",
  degraded: "◑",
  failed: "⚠",
};

/** A status as a symbol and words, in muted-foreground, so colour is never the only signal. */
export function StatusLine(props: { status: () => BlockStatus; text: () => string; testID?: string }): JSX.Element {
  return (
    <Text testID={props.testID} class={`text-xs ${MUTED_TEXT}`}>
      {`${STATUS_SYMBOL[props.status()]} ${props.text()}`}
    </Text>
  );
}

/**
 * A value that may be missing. A missing value draws blank, with no dash or zero, and screen readers hear
 * `noValue`. Domain components draw their own values with this too.
 */
export function ValueText(props: {
  value: () => string | undefined;
  label: () => string;
  noValue: string;
  class?: string;
  testID?: string;
}): JSX.Element {
  return (
    <View
      testID={props.testID}
      class="min-h-4 min-w-4"
      accessibilityLabel={props.label()}
      accessibilityValue={{ text: props.value() ?? props.noValue }}
    >
      <If when={props.value() !== undefined}>
        <Text class={props.class ?? `text-sm ${MODEL_TEXT}`}>{props.value() ?? ""}</Text>
      </If>
    </View>
  );
}

/** "Data as of" for a Host-bound block: the string at the block's declared `asOf` pointer in its snapshot. */
export function DataAsOf(props: { snapshot: () => unknown; asOf: string; strings: StandardStrings; testID?: string }): JSX.Element {
  const value = () => {
    const at = valueAt(props.snapshot(), props.asOf);
    return typeof at === "string" ? at : undefined;
  };
  return (
    <If when={value() !== undefined}>
      <Text testID={props.testID} class={`text-xs ${MUTED_TEXT}`}>{props.strings.dataAsOf(value() ?? "")}</Text>
    </If>
  );
}

/** The standard appearance of Host block states, for `GenUiItem`'s `appearance`. */
export function standardBlockAppearance(strings: StandardStrings): Required<Pick<BlockAppearance, "block">> {
  return {
    block: (state, content) => {
      // The renderer calls this for every node, inside a tracked scope: read untracked, or every change would
      // render the node again. Only Host-bound blocks carry a status, and the Host writes one in every
      // revision, so a node without one at mount is not a block and stays unwrapped.
      if (untracked(state.status) === undefined) return content;
      const status = () => state.status();
      return (
        <View class="gap-1">
          <If when={status() === "failed"}>
            <View testID={`block-failed-${state.componentId}`} class="flex-row items-center gap-2 rounded bg-muted p-2">
              <StatusLine status={() => "failed"} text={() => strings.blockFailed} />
              <Button onPress={state.retry} class="rounded border border-border px-2 py-1">
                <Text class={`text-xs ${MUTED_TEXT}`}>{strings.retry}</Text>
              </Button>
            </View>
          </If>
          <If when={status() !== "failed"}>{content}</If>
          <If when={status() === "degraded"}>
            <StatusLine status={() => "degraded"} text={() => strings.blockDegraded} />
          </If>
        </View>
      );
    },
  };
}

/** What a reader sees in place of content whose catalog this renderer does not support. */
export function UpgradeNotice(props: { strings: StandardStrings; detail?: () => string | undefined; testID?: string }): JSX.Element {
  return (
    <View testID={props.testID} class="gap-1 rounded border border-border bg-muted p-2">
      <Text class={`text-sm ${MUTED_TEXT}`}>{props.strings.upgradeRequired}</Text>
      <If when={Boolean(props.detail?.())}>
        <Text class={`text-xs ${MUTED_TEXT}`}>{props.detail?.() ?? ""}</Text>
      </If>
    </View>
  );
}

/** The standard item-level `upgradeRequired` appearance for `GenUiItem`. */
export function standardUpgradeAppearance(strings: StandardStrings): (read: UpgradeRequiredRead) => JSX.Element {
  return (read) => <UpgradeNotice strings={strings} detail={() => read.missingCatalogIds.join(", ")} />;
}
