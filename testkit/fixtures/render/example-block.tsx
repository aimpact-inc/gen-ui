// Implementations of `ExampleBlock` (testkit/fixtures/valid.catalog.json), a Host-bound block: one that
// passes every render check and one broken variant per check, which that check must fail.
import { Text, untracked, View, type JSX } from "nsh";
import type { BlockAppearance, CatalogDefinition, CatalogImplementation, ComponentContext, ComponentImplementation } from "../../../src/index.ts";
import { DataAsOf, MODEL_TEXT, ValueText, type StandardStrings } from "../../../catalogs/standard/nsh/index.ts";
import definition from "../valid.catalog.json";

const ASOF = (definition.components.ExampleBlock.metadata.extensions.com_aimpact_genui as { asOf: string }).asOf;

interface Snapshot {
  readonly asOf?: string;
  readonly label?: string;
  readonly value?: string;
}

const snapshotOf = (ctx: ComponentContext): Snapshot => (ctx.props().snapshot ?? {}) as Snapshot;

function Frame(props: { ctx: ComponentContext; children: JSX.Element }): JSX.Element {
  return (
    <View testID={props.ctx.testID} ref={props.ctx.ref} class="gap-1 rounded border border-border p-2">
      <If when={typeof props.ctx.props().title === "string"}>
        <Text class={`text-sm ${MODEL_TEXT}`}>{String(props.ctx.props().title ?? "")}</Text>
      </If>
      {props.children}
    </View>
  );
}

/** Verified data in the foreground, a missing value blank, and "Data as of" from the declared pointer. */
export function exampleBlock(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => (
      <Frame ctx={ctx}>
        <ValueText
          testID={`${ctx.testID}-value`}
          value={() => snapshotOf(ctx).value}
          label={() => snapshotOf(ctx).label ?? ""}
          noValue={strings.noValue}
          class="text-lg font-semibold text-foreground"
        />
        <DataAsOf snapshot={() => snapshotOf(ctx)} asOf={ASOF} strings={strings} />
      </Frame>
    ),
  };
}

/** Broken for `checkMissingValue`: draws a dash and announces it. */
export function exampleBlockDashForMissing(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => (
      <Frame ctx={ctx}>
        <View testID={`${ctx.testID}-value`} accessibilityLabel={snapshotOf(ctx).label ?? ""} accessibilityValue={{ text: snapshotOf(ctx).value ?? "—" }}>
          <Text class="text-lg font-semibold text-foreground">{snapshotOf(ctx).value ?? "—"}</Text>
        </View>
        <DataAsOf snapshot={() => snapshotOf(ctx)} asOf={ASOF} strings={strings} />
      </Frame>
    ),
  };
}

/** Broken for `checkDataAsOf`: a fixed date instead of the value at the declared pointer. */
export function exampleBlockFixedDate(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => (
      <Frame ctx={ctx}>
        <ValueText value={() => snapshotOf(ctx).value} label={() => snapshotOf(ctx).label ?? ""} noValue={strings.noValue} testID={`${ctx.testID}-value`} />
        <Text class="text-xs text-muted-foreground">{strings.dataAsOf("2026-01-01")}</Text>
      </Frame>
    ),
  };
}

/** Broken for `checkBlockAppearance`: a failed block in the destructive colour over its content. */
export function destructiveBlockAppearance(strings: StandardStrings): Required<Pick<BlockAppearance, "block">> {
  return {
    block: (state, content) => {
      if (untracked(state.status) === undefined) return content;
      return (
        <View class="gap-1">
          {content}
          <If when={state.status() === "failed" || state.status() === "degraded"}>
            <Text class="text-xs text-destructive">
              {state.status() === "failed" ? strings.blockFailed : strings.blockDegraded}
            </Text>
          </If>
        </View>
      );
    },
  };
}

/** Broken for `checkBlockAppearance`: the standard failed state, but on the destructive background. */
export function destructiveBackgroundAppearance(strings: StandardStrings): Required<Pick<BlockAppearance, "block">> {
  return {
    block: (state, content) => {
      if (untracked(state.status) === undefined) return content;
      return (
        <View class="gap-1">
          <If when={state.status() === "failed"}>
            <View testID={`block-failed-${state.componentId}`} class="rounded bg-destructive p-2">
              <Text class="text-xs text-muted-foreground">{`⚠ ${strings.blockFailed}`}</Text>
            </View>
          </If>
          <If when={state.status() !== "failed"}>{content}</If>
        </View>
      );
    },
  };
}

export function exampleCatalog(block: ComponentImplementation): CatalogImplementation {
  return { definition: definition as unknown as CatalogDefinition, components: { ExampleBlock: block } };
}
