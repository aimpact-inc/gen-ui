// Implementations of `ExampleBlock` (testkit/fixtures/valid.catalog.json), a Host-bound block: one that
// passes every render check and one broken variant per check, which that check must fail.
import { Text, View, type JSX } from "nsh";
import type {
  BlockStatusInfo,
  CatalogDefinition,
  TsxLeafCatalogImplementation,
  TsxLeafComponentContext,
  TsxLeafRenderer,
} from "nsh-gen-ui";
import { DataAsOf, MODEL_TEXT, ValueText, type StandardStringsInput } from "nsh-gen-ui/standard";
import definition from "../valid.catalog.json";

const ASOF = (definition.components.ExampleBlock.metadata.extensions.com_aimpact_genui as { asOf: string }).asOf;

interface Snapshot {
  readonly asOf?: string;
  readonly label?: string;
  readonly value?: string;
}

const snapshotOf = (ctx: TsxLeafComponentContext): Snapshot => (ctx.props.snapshot ?? {}) as Snapshot;

function formatAsOf(strings: StandardStringsInput, date: string): string {
  if (typeof strings.dataAsOf === "function") return strings.dataAsOf(date);
  return (strings.dataAsOfTemplate ?? "Data as of {asOf}").replace("{asOf}", date);
}

function Frame(props: { ctx: TsxLeafComponentContext; children: JSX.Element }): JSX.Element {
  return (
    <View testID={props.ctx.testID} class="gap-1 rounded border border-border p-2">
      <If when={typeof props.ctx.props.title === "string"}>
        <Text class={`text-sm ${MODEL_TEXT}`}>{String(props.ctx.props.title ?? "")}</Text>
      </If>
      {props.children}
    </View>
  );
}

/** Verified data in the foreground, a missing value blank, and "Data as of" from the declared pointer. */
export function exampleBlock(strings: StandardStringsInput): TsxLeafRenderer {
  return (ctx) => {
    const snap = snapshotOf(ctx);
    return (
      <Frame ctx={ctx}>
        <ValueText
          testID={`${ctx.testID}-value`}
          value={snap.value}
          label={snap.label ?? ""}
          noValue={strings.noValue}
          class="text-lg font-semibold text-foreground"
        />
        <DataAsOf snapshot={snap} asOf={ASOF} strings={strings} />
      </Frame>
    );
  };
}

/** Broken for `checkMissingValue`: draws a dash and announces it. */
export function exampleBlockDashForMissing(strings: StandardStringsInput): TsxLeafRenderer {
  return (ctx) => {
    const snap = snapshotOf(ctx);
    return (
      <Frame ctx={ctx}>
        <View
          testID={`${ctx.testID}-value`}
          accessibilityLabel={snap.label ?? ""}
          accessibilityValue={{ text: snap.value ?? "—" }}
        >
          <Text class="text-lg font-semibold text-foreground">{snap.value ?? "—"}</Text>
        </View>
        <DataAsOf snapshot={snap} asOf={ASOF} strings={strings} />
      </Frame>
    );
  };
}

/** Broken for `checkDataAsOf`: a fixed date instead of the value at the declared pointer. */
export function exampleBlockFixedDate(strings: StandardStringsInput): TsxLeafRenderer {
  return (ctx) => {
    const snap = snapshotOf(ctx);
    return (
      <Frame ctx={ctx}>
        <ValueText
          value={snap.value}
          label={snap.label ?? ""}
          noValue={strings.noValue}
          testID={`${ctx.testID}-value`}
        />
        <Text class="text-xs text-muted-foreground">{formatAsOf(strings, "2026-01-01")}</Text>
      </Frame>
    );
  };
}

/** Broken for `checkBlockAppearance`: a failed block in the destructive colour over its content. */
export function destructiveBlockAppearance(
  strings: StandardStringsInput,
  itemKey: string,
): (info: BlockStatusInfo) => JSX.Element {
  return (info) => {
    if (info.status === "failed") {
      return (
        <View class="gap-1">
          <View testID={`a2ui-${itemKey}-${info.componentId}`} class="rounded border border-border p-2">
            <Text class="text-sm text-foreground">7</Text>
          </View>
          <Text class="text-xs text-destructive">
            {strings.blockFailed ?? "This block could not be loaded"}
          </Text>
        </View>
      );
    }
    if (info.status === "degraded") {
      return (
        <Text class="text-xs text-destructive">
          {strings.blockDegraded ?? "Part of this data is missing"}
        </Text>
      );
    }
    return <View />;
  };
}

/** Broken for `checkBlockAppearance`: the standard failed state, but on the destructive background. */
export function destructiveBackgroundAppearance(
  strings: StandardStringsInput,
): (info: BlockStatusInfo) => JSX.Element {
  return (info) => {
    if (info.status === "failed") {
      return (
        <View testID={`block-failed-${info.componentId}`} class="rounded bg-destructive p-2">
          <Text class="text-xs text-muted-foreground">
            {`⚠ ${strings.blockFailed ?? "This block could not be loaded"}`}
          </Text>
        </View>
      );
    }
    return <View />;
  };
}

export function exampleCatalog(block: TsxLeafRenderer): TsxLeafCatalogImplementation {
  return { definition: definition as unknown as CatalogDefinition, components: { ExampleBlock: block } };
}
