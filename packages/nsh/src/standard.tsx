import { Text, type JSX } from "nsh";
import {
  DataAsOf as NativeDataAsOf,
  UpgradeNotice as NativeUpgradeNotice,
  ValueText as NativeValueText,
} from "nsh-gen-ui/native";
import { valueAt } from "../../../catalogs/standard/pointer.ts";
import {
  normalizeStandardStrings,
  type BlockStatus,
  type StandardStrings,
  type StandardStringsInput,
} from "./types.ts";

export { valueAt };
export {
  normalizeStandardStrings,
  type BlockStatus,
  type StandardStrings,
  type StandardStringsInput,
};

/** Model-written text: always the `ai-narrative` tokens, never the verified-data foreground. */
export const MODEL_TEXT = "text-ai-narrative-foreground";
/** gen-ui's own secondary text, and every failed or degraded state. */
export const MUTED_TEXT = "text-muted-foreground";

const AS_OF_PLACEHOLDER = "{asOf}";

const STATUS_SYMBOL: Readonly<Record<BlockStatus, string>> = {
  ready: "●",
  partial: "◔",
  empty: "○",
  degraded: "◑",
  failed: "⚠",
};

function readMaybeGetter<T>(value: T | (() => T)): T {
  return typeof value === "function" ? (value as () => T)() : value;
}

export interface DataAsOfProps {
  /** Host-bound snapshot object (direct value or reactive getter). */
  readonly snapshot: unknown | (() => unknown);
  /** RFC 6901 pointer into `snapshot` (for example `"/asOf"`). */
  readonly asOf: string;
  /** Optional localized strings (`dataAsOfTemplate` or `dataAsOf(asOf)` callback). */
  readonly strings?: StandardStringsInput;
  /** Optional test ID on the rendered caption text. */
  readonly testID?: string;
}

/**
 * Displays `"Data as of <date>"` for a Host-bound block from the value at its declared `asOf`
 * pointer in `snapshot`.
 *
 * Delegates to native Rust `DataAsOf` whenever `strings.dataAsOf` is omitted or behaves as a
 * `{asOf}` template formatter; falls back to TSX `valueAt` + `<Text>` only for custom
 * non-template formatters whose `dataAsOf("{asOf}")` omits `"{asOf}"`.
 */
export function DataAsOf(props: DataAsOfProps): JSX.Element {
  const nonTemplateFormatter = (): ((asOf: string) => string) | undefined => {
    const strings = props.strings;
    if (!strings || strings.dataAsOfTemplate !== undefined || typeof strings.dataAsOf !== "function") {
      return undefined;
    }
    const probe = strings.dataAsOf(AS_OF_PLACEHOLDER);
    return probe.includes(AS_OF_PLACEHOLDER) ? undefined : strings.dataAsOf;
  };

  const resolvedSnapshot = () => readMaybeGetter(props.snapshot);

  const formattedNonTemplate = (): string | undefined => {
    const fmt = nonTemplateFormatter();
    if (!fmt) return undefined;
    const at = valueAt(resolvedSnapshot(), props.asOf);
    return typeof at === "string" && at.length > 0 ? fmt(at) : undefined;
  };

  return (
    <>
      <If when={nonTemplateFormatter() === undefined}>
        <NativeDataAsOf
          snapshot={resolvedSnapshot() as never}
          asOf={props.asOf}
          strings={normalizeStandardStrings(props.strings) as never}
          testID={props.testID}
        />
      </If>
      <If when={formattedNonTemplate() !== undefined}>
        <Text testID={props.testID} class={`text-xs ${MUTED_TEXT}`}>
          {formattedNonTemplate() ?? ""}
        </Text>
      </If>
    </>
  );
}

export interface ValueTextProps {
  /** Value text to display, or `undefined` when missing (direct value or reactive getter). */
  readonly value: string | undefined | (() => string | undefined);
  /** Accessible label describing the value (direct string or reactive getter). */
  readonly label: string | (() => string);
  /** What screen readers hear when `value` is `undefined` (default `"no value"`). */
  readonly noValue?: string;
  /** Optional Tailwind classes applied to the inner value `<Text>`. */
  readonly class?: string;
  /** Optional test ID on the outer accessibility view. */
  readonly testID?: string;
}

/**
 * A value that may be missing. Draws blank (zero text child) when `value` is `undefined`, while
 * screen readers hear `noValue` via `accessibilityValue.text`. Domain components render their
 * own missing values with this primitive too.
 */
export function ValueText(props: ValueTextProps): JSX.Element {
  return (
    <NativeValueText
      value={readMaybeGetter(props.value)}
      label={readMaybeGetter(props.label)}
      noValue={props.noValue ?? "no value"}
      class={props.class}
      testID={props.testID}
    />
  );
}

export interface StatusLineProps {
  /** Block status (`ready`, `partial`, `empty`, `degraded`, `failed`) or reactive getter. */
  readonly status: BlockStatus | (() => BlockStatus);
  /** Status label text or reactive getter. */
  readonly text: string | (() => string);
  /** Optional test ID on the status `<Text>`. */
  readonly testID?: string;
}

/** A status as a symbol and words, in `muted-foreground`, so colour is never the only signal. */
export function StatusLine(props: StatusLineProps): JSX.Element {
  return (
    <Text testID={props.testID} class={`text-xs ${MUTED_TEXT}`}>
      {`${STATUS_SYMBOL[readMaybeGetter(props.status)]} ${readMaybeGetter(props.text)}`}
    </Text>
  );
}

export interface UpgradeNoticeProps {
  /** Optional localized strings (`upgradeRequired` caption). */
  readonly strings?: StandardStringsInput;
  /** Optional secondary detail line (direct string or reactive getter). */
  readonly detail?: string | undefined | (() => string | undefined);
  /** Optional test ID on the notice box. */
  readonly testID?: string;
}

/** What a reader sees in place of content whose catalog this renderer does not support. */
export function UpgradeNotice(props: UpgradeNoticeProps): JSX.Element {
  return (
    <NativeUpgradeNotice
      strings={normalizeStandardStrings(props.strings) as never}
      detail={readMaybeGetter(props.detail)}
      testID={props.testID}
    />
  );
}
