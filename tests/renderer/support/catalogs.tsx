/**
 * Test catalog implementations, registered through the public registration API. They cover the A2UI basic
 * catalog for the conformance run and the S0 standard-catalog fixture until the real standard catalog lands.
 */
import { Text, View, type JSX } from "nsh";
import { Button, Checkbox, Input, Slider, Tab, Tabs } from "nsh/base";
import { isComponentNode, type ComponentNode } from "@a2ui/web_core";
import {
  ModelText,
  type ComponentContext,
  type ComponentImplementation,
  type ComponentInstance,
  type VisibilityRule,
} from "../../../src/index.ts";

export interface TestCatalogOptions {
  /** Keep TextField drafts in reader state (S0 apps) or show only the bound value (conformance). */
  readonly textFieldDrafts: boolean;
  readonly onInputBlur?: (componentId: string) => void;
}

type Impls = Record<string, ComponentImplementation>;

function nodesIn(value: unknown): ComponentNode[] {
  if (isComponentNode(value)) return [value];
  return Array.isArray(value) ? value.filter(isComponentNode) : [];
}

function str(value: unknown, fallback = ""): string {
  return value === undefined || value === null ? fallback : String(value);
}

/** Outer view of a component: test id, view identity and canonical accessibility. */
function Box(props: { ctx: ComponentContext; class?: string; role?: string; label?: () => string | undefined; children?: JSX.Element }): JSX.Element {
  const { ctx } = props;
  const a11y = () => ctx.accessibility();
  return (
    <View
      testID={ctx.testID}
      ref={ctx.ref}
      class={props.class}
      role={props.role as never}
      accessibilityLabel={props.label?.() ?? a11y().accessibilityLabel}
      accessibilityDescription={a11y().accessibilityDescription}
      accessibilityLiveRegion={a11y().accessibilityLiveRegion}
      accessibilityElementsHidden={a11y().accessibilityElementsHidden}
    >
      {props.children}
    </View>
  );
}

const container = (cls: string): ComponentImplementation => ({
  render: (ctx) => <Box ctx={ctx} class={cls}>{ctx.children(() => nodesIn(ctx.props().children))}</Box>,
});

/** Index of the active tab; kept while the tab still exists in a new revision. */
const tabs = (): ComponentImplementation => ({
  revalidateReaderState: (value, component) =>
    typeof value === "number" && Array.isArray(component.tabs) && value < component.tabs.length ? value : undefined,
  render: (ctx) => {
    const entries = () => (ctx.props().tabs ?? []) as Array<{ id?: string; title?: unknown; child?: unknown }>;
    const active = () => {
      const stored = ctx.readerValue();
      return typeof stored === "number" && stored < entries().length ? stored : 0;
    };
    return (
      <Box ctx={ctx} class="gap-2">
        <Tabs orientation="horizontal" class="flex-row gap-2" accessibilityLabel="Tabs">
          <Each of={entries()} key={(tab, index) => `${ctx.itemKey}:${ctx.componentId}:tab:${tab.id ?? String(index)}`}>
            {(tab, index) => (
              <Tab
                testID={`tab-${ctx.itemKey}-${ctx.componentId}-${index()}`}
                selected={active() === index()}
                onPress={() => ctx.setReaderValue(index())}
                class="rounded px-2 py-1 bg-muted"
              >
                <Text class="text-xs text-foreground">{str(tab().title)}</Text>
              </Tab>
            )}
          </Each>
        </Tabs>
        {ctx.children(() => nodesIn(entries()[active()]?.child))}
      </Box>
    );
  },
});

function card(): ComponentImplementation {
  return {
    render: (ctx) => (
      <Box ctx={ctx} class="rounded-lg border border-border bg-background p-3 gap-2">
        <If when={Boolean(ctx.props().title)}>
          <Text class="text-sm font-semibold text-foreground">{str(ctx.props().title)}</Text>
        </If>
        {ctx.children(() => [...nodesIn(ctx.props().child), ...nodesIn(ctx.props().children)])}
      </Box>
    ),
  };
}

/** Basic `Button` (a child) and standard `Button` (a label); a Modal trigger also opens its Modal. */
function button(modalTriggers: Map<string, () => void>): ComponentImplementation {
  return {
    render: (ctx) => {
      const a11y = () => ctx.accessibility();
      return (
        <Button
          testID={ctx.testID}
          ref={ctx.ref}
          accessibilityLabel={a11y().accessibilityLabel}
          accessibilityDescription={a11y().accessibilityDescription}
          accessibilityLiveRegion={a11y().accessibilityLiveRegion}
          accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          onPress={() => {
            modalTriggers.get(ctx.componentId)?.();
            ctx.dispatch();
          }}
          class="rounded bg-muted px-2 py-1"
        >
          <If when={typeof ctx.props().label === "string"}>
            <Text class="text-xs text-foreground">{str(ctx.props().label)}</Text>
          </If>
          {ctx.children(() => nodesIn(ctx.props().child))}
        </Button>
      );
    },
  };
}

function modal(modalTriggers: Map<string, () => void>): ComponentImplementation {
  return {
    render: (ctx) => {
      const trigger = () => nodesIn(ctx.props().trigger)[0];
      const open = () => ctx.readerValue() === true;
      const triggerId = trigger()?.componentId;
      if (triggerId) modalTriggers.set(triggerId, () => ctx.setReaderValue(true));
      return (
        <Box ctx={ctx} class="gap-2">
          {ctx.children(() => nodesIn(ctx.props().trigger))}
          {ctx.children(() => (open() ? nodesIn(ctx.props().content) : []))}
        </Box>
      );
    },
  };
}

const plainText: ComponentImplementation = {
  render: (ctx) => {
    const a11y = () => ctx.accessibility();
    return (
      <Text
        testID={ctx.testID}
        ref={ctx.ref}
        class="text-sm text-foreground"
        accessibilityLabel={a11y().accessibilityLabel}
        accessibilityDescription={a11y().accessibilityDescription}
        accessibilityLiveRegion={a11y().accessibilityLiveRegion}
        accessibilityElementsHidden={a11y().accessibilityElementsHidden}
      >
        {str(ctx.props().text)}
      </Text>
    );
  },
};

/** Model text through `ModelText` (NSH TextView), as the standard catalog renders it. */
const modelText = (cls: string): ComponentImplementation => ({
  render: (ctx) => (
    <Box ctx={ctx} class={cls}>
      <If when={Boolean(ctx.props().title)}>
        <Text class="text-xs font-semibold text-foreground">{str(ctx.props().title)}</Text>
      </If>
      <ModelText ctx={ctx} prop="text" />
    </Box>
  ),
});

function choicePicker(): ComponentImplementation {
  return {
    render: (ctx) => {
      const options = () => (ctx.props().options ?? []) as Array<{ value: string; label: unknown }>;
      const raw = () => ctx.props().value;
      const selected = (value: string) => {
        const v = raw();
        return Array.isArray(v) ? v.includes(value) : str(v) === value;
      };
      const shown = () => {
        const v = raw();
        return Array.isArray(v) ? v.join(",") : str(v);
      };
      const label = () => ctx.accessibility().accessibilityLabel ?? (typeof ctx.props().label === "string" ? (ctx.props().label as string) : undefined);
      return (
        <Box
          ctx={ctx}
          class="flex-row items-center gap-2"
          role={ctx.props().variant === "mutuallyExclusive" ? "radiogroup" : "listbox"}
          label={label}
        >
          <If when={Boolean(ctx.props().label)}>
            <Text class="text-xs text-muted-foreground">{str(ctx.props().label)}</Text>
          </If>
          <Each of={options()} key={(opt) => `${ctx.itemKey}:${ctx.componentId}:choice:${opt.value}`}>
            {(opt) => (
              <Button
                testID={`choice-${ctx.itemKey}-${ctx.componentId}-${opt().value}`}
                onPress={() => ctx.write("value", Array.isArray(raw()) ? [opt().value] : opt().value)}
                class={selected(opt().value) ? "rounded bg-primary px-2 py-1" : "rounded bg-muted px-2 py-1"}
              >
                <Text class={selected(opt().value) ? "text-xs text-primary-foreground" : "text-xs text-foreground"}>
                  {str(opt().label)}
                </Text>
              </Button>
            )}
          </Each>
          <Text testID={`choice-val-${ctx.itemKey}-${ctx.componentId}`} class="text-xs text-foreground">
            {`mode=${shown()}`}
          </Text>
        </Box>
      );
    },
  };
}

export function extractInfoHints(props: Readonly<Record<string, unknown>>): string[] {
  const results = props.validationResults;
  if (!Array.isArray(results)) return [];
  return results
    .filter((r): r is { severity: string; message: string } => r && r.severity === "info" && typeof r.message === "string")
    .map((r) => r.message);
}

function textField(options: TestCatalogOptions): ComponentImplementation {
  return {
    render: (ctx) => {
      const label = () => str(ctx.props().label);
      const value = () => {
        if (options.textFieldDrafts) {
          const draft = ctx.readerValue();
          if (typeof draft === "string" && draft.length > 0) return draft;
        }
        return str(ctx.props().value);
      };
      const errors = () => (ctx.props().validationErrors ?? []) as string[];
      const hints = () => extractInfoHints(ctx.props());
      const a11y = () => ctx.accessibility();
      return (
        <View testID={`${ctx.testID}-box`} class="gap-1">
          <If when={label().length > 0}>
            <Text class="text-xs text-foreground">{label()}</Text>
          </If>
          <Input
            testID={ctx.testID}
            ref={ctx.ref}
            role="textbox"
            value={value()}
            accessibilityLabel={a11y().accessibilityLabel ?? (label().length > 0 ? label() : undefined)}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
            onChange={({ value: next }) => {
              if (options.textFieldDrafts) ctx.setReaderValue(next);
              ctx.write("value", next);
            }}
            onBlur={() => options.onInputBlur?.(ctx.componentId)}
            placeholder={str(ctx.props().placeholder, "Type note")}
            class="rounded border border-border px-2 py-1 text-sm text-foreground"
          />
          <Each of={errors()} key={(e, i) => `${ctx.testID}:err:${i}:${e}`}>
            {(e) => <Text class="text-xs text-foreground">{e()}</Text>}
          </Each>
          <Each of={hints()} key={(h, i) => `${ctx.testID}:hint:${i}:${h}`}>
            {(h) => <Text class="text-xs text-muted-foreground">{h()}</Text>}
          </Each>
        </View>
      );
    },
  };
}

const checkBox: ComponentImplementation = {
  render: (ctx) => {
    const label = () => str(ctx.props().label);
    const a11y = () => ctx.accessibility();
    return (
      <Checkbox
        testID={ctx.testID}
        ref={ctx.ref}
        checked={Boolean(ctx.props().value)}
        accessibilityLabel={a11y().accessibilityLabel ?? (label().length > 0 ? label() : undefined)}
        accessibilityDescription={a11y().accessibilityDescription}
        accessibilityElementsHidden={a11y().accessibilityElementsHidden}
        onChange={({ checked }) => ctx.write("value", checked)}
        class="flex-row items-center gap-2"
      >
        <Text class="text-xs text-foreground">{label()}</Text>
      </Checkbox>
    );
  },
};

const slider: ComponentImplementation = {
  render: (ctx) => {
    const min = () => Number(ctx.props().min ?? 0);
    const max = () => Number(ctx.props().max ?? 100);
    const label = () => str(ctx.props().label);
    const a11y = () => ctx.accessibility();
    return (
      <View testID={`${ctx.testID}-box`} class="gap-1">
        <If when={label().length > 0}>
          <Text class="text-xs text-foreground">{label()}</Text>
        </If>
        <Slider
          testID={ctx.testID}
          ref={ctx.ref}
          min={min()}
          max={max()}
          step={1}
          value={Number(ctx.props().value ?? min())}
          accessibilityLabel={a11y().accessibilityLabel ?? (label().length > 0 ? label() : undefined)}
          accessibilityDescription={a11y().accessibilityDescription}
          accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          trackStyle={{ width: 200, height: 24 }}
          indicatorStyle={{ height: 6 }}
          thumbStyle={{ width: 12, height: 12 }}
          onChange={({ value }) => ctx.write("value", Array.isArray(value) ? value[0] : value)}
        />
      </View>
    );
  },
};

const dateTimeInput: ComponentImplementation = {
  render: (ctx) => {
    const label = () => str(ctx.props().label);
    const a11y = () => ctx.accessibility();
    return (
      <View testID={`${ctx.testID}-box`} class="gap-1">
        <If when={label().length > 0}>
          <Text class="text-xs text-foreground">{label()}</Text>
        </If>
        <Input
          testID={ctx.testID}
          ref={ctx.ref}
          role="textbox"
          value={str(ctx.props().value)}
          accessibilityLabel={a11y().accessibilityLabel ?? (label().length > 0 ? label() : undefined)}
          accessibilityDescription={a11y().accessibilityDescription}
          accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          onChange={({ value }) => ctx.write("value", value)}
          class="rounded border border-border px-2 py-1 text-sm text-foreground"
        />
      </View>
    );
  },
};

const media = (prop: string, role?: string): ComponentImplementation => ({
  render: (ctx) => (
    <Box
      ctx={ctx}
      role={role}
      label={() => ctx.accessibility().accessibilityLabel ?? (role === "image" && typeof ctx.props().description === "string" ? (ctx.props().description as string) : undefined)}
    >
      <Text class="text-xs text-foreground">{str(ctx.props()[prop])}</Text>
    </Box>
  ),
});

const divider: ComponentImplementation = {
  render: (ctx) => <Box ctx={ctx} class={ctx.props().axis === "vertical" ? "w-px h-6 bg-border" : "h-px w-full bg-border"} />,
};

/** Implementations for the pinned A2UI basic catalog (`catalogs/basic/v1`). */
export function basicCatalogComponents(options: TestCatalogOptions): Impls {
  const modalTriggers = new Map<string, () => void>();
  return {
    Column: container("gap-2"),
    Row: container("flex-row gap-2"),
    List: container("gap-1"),
    Card: card(),
    Tabs: tabs(),
    Modal: modal(modalTriggers),
    Button: button(modalTriggers),
    Text: plainText,
    ChoicePicker: choicePicker(),
    CheckBox: checkBox,
    Slider: slider,
    DateTimeInput: dateTimeInput,
    TextField: textField(options),
    Image: media("url", "image"),
    Video: media("url"),
    AudioPlayer: media("url"),
    Icon: media("name", "image"),
    Divider: divider,
  };
}

/** Filter value of a `FilterBar`: kept while its option still exists in a new revision. */
const filterBar: ComponentImplementation = {
  revalidateReaderState: (value, component) =>
    Array.isArray(component.options) && component.options.some((opt) => (opt as { value?: unknown }).value === value)
      ? value
      : undefined,
  render: (ctx) => {
    const options = () => (ctx.props().options ?? []) as Array<{ value: string; label: unknown }>;
    const selected = () => str(ctx.readerValue() ?? ctx.props().defaultValue);
    const filterId = () => str(ctx.props().filterId);
    return (
      <View testID={ctx.testID} ref={ctx.ref} class="flex-row items-center gap-2">
        <Text class="text-xs text-muted-foreground">{str(ctx.props().label)}</Text>
        <Each of={options()} key={(opt) => `${ctx.itemKey}:${ctx.componentId}:opt:${opt.value}`}>
          {(opt) => (
            <Button
              testID={`filter-${ctx.itemKey}-${filterId()}-${opt().value}`}
              onPress={() => ctx.setReaderValue(opt().value)}
              class={selected() === opt().value ? "rounded bg-primary px-2 py-1" : "rounded bg-muted px-2 py-1"}
            >
              <Text class={selected() === opt().value ? "text-xs text-primary-foreground" : "text-xs text-foreground"}>
                {str(opt().label)}
              </Text>
            </Button>
          )}
        </Each>
      </View>
    );
  },
};

/** The filter value a `FilterBar` holds for this item, or its default. */
export function filterValue(
  components: readonly ComponentInstance[],
  readerValue: (componentId: string) => unknown,
  filterId: string,
): string | undefined {
  const bar = components.find((c) => c.component === "FilterBar" && c.filterId === filterId);
  if (!bar) return undefined;
  const stored = readerValue(bar.id);
  return typeof stored === "string" ? stored : typeof bar.defaultValue === "string" ? bar.defaultValue : undefined;
}

/** `visibleWhen: { filter, in }` against the item's FilterBar values; a stand-in for the standard catalog's selector. */
export const visibleWhenRule: VisibilityRule = (component, scope) => {
  const rule = component.visibleWhen as { filter?: string; in?: readonly string[] } | undefined;
  if (!rule || typeof rule.filter !== "string" || !Array.isArray(rule.in)) return true;
  const value = filterValue(scope.components(), scope.readerValue, rule.filter);
  return value !== undefined && rule.in.includes(value);
};

const metricTiles: ComponentImplementation = {
  render: (ctx) => (
    <Box ctx={ctx} class="flex-row gap-2">
      <Each of={(ctx.props().items ?? []) as Array<{ label?: unknown; value?: unknown }>} key="index">
        {(item) => <Text class="text-xs text-foreground">{`${str(item().label)} ${str(item().value)}`}</Text>}
      </Each>
    </Box>
  ),
};

const upgradeRequired: ComponentImplementation = {
  render: (ctx) => (
    <Box ctx={ctx} class="rounded border border-border bg-muted p-2">
      <Text class="text-xs font-semibold text-foreground">{str(ctx.props().message, "Update required to view this component")}</Text>
    </Box>
  ),
};

/** Implementations for the S0 standard-catalog fixture (`fixtures/catalogs/standard`). */
export function standardFixtureComponents(options: TestCatalogOptions): Impls {
  const modalTriggers = new Map<string, () => void>();
  return {
    Column: container("gap-2"),
    Row: container("flex-row gap-2"),
    List: container("gap-1"),
    Card: card(),
    Tabs: tabs(),
    Text: modelText("gap-1"),
    Narrative: modelText("rounded bg-muted p-2 gap-1"),
    Callout: modelText("rounded border border-border p-2 gap-1"),
    FilterBar: filterBar,
    ChoicePicker: choicePicker(),
    TextField: textField(options),
    Button: button(modalTriggers),
    MetricTiles: metricTiles,
    UpgradeRequired: upgradeRequired,
  };
}

/** Wraps an NSH component that takes its data from the resolved props. */
export function propComponent(render: (props: () => Readonly<Record<string, unknown>>) => JSX.Element): ComponentImplementation {
  return propComponentWithContext((ctx) => render(ctx.props));
}

export function propComponentWithContext(render: (ctx: ComponentContext) => JSX.Element): ComponentImplementation {
  return { render: (ctx) => <Box ctx={ctx}>{render(ctx)}</Box> };
}
