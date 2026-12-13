import { AudioPlayer as NativeAudioPlayer, context, Image as NativeImage, Text, Video as NativeVideo, View, type JSX } from "nsh";
import { Button, Input, Link as NativeLink, Progress as NativeProgress, Tab, Tabs as NativeTabs } from "nsh/base";
import {
  isComponentNode,
  ModelText,
  type BlockStatus,
  type CatalogDefinition,
  type CatalogImplementation,
  type ComponentContext,
  type ComponentImplementation,
  type ComponentNode,
  type VisibilityRule,
} from "../../../src/index.ts";
import { filterValueOf, isVisible, selectionOf, type SelectComponent, type VisibleWhen } from "../../../src/core/select/index.ts";
import definition from "../catalog.json";
import { MODEL_TEXT, MUTED_TEXT, StatusLine, UpgradeNotice, ValueText, type StandardStrings } from "./primitives.tsx";

export interface StandardCatalogOptions {
  readonly strings: StandardStrings;
  /** Host-owned NSH classes for the card surface. Never read from the model or the wire catalog. */
  readonly cardClass?: string;
  /**
   * Opens `url` when the reader presses a `Link`, or refuses it. Called synchronously inside the press, so the
   * app's NSH `openUrl` call keeps the user activation. The catalog opens nothing itself: the app owns its
   * external-link allow-list and the one module that reaches `openUrl`.
   */
  readonly openLink: (url: string) => void;
}

type Tone = "neutral" | "positive" | "warning" | "negative";

/** Tone as a symbol beside the text: never as the destructive or a verified-data colour. */
const TONE_SYMBOL: Readonly<Record<Tone, string>> = { neutral: "•", positive: "✓", warning: "!", negative: "✕" };

const JUSTIFY: Readonly<Record<string, string>> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  spaceBetween: "justify-between",
  spaceAround: "justify-around",
  spaceEvenly: "justify-evenly",
  stretch: "justify-start",
};
const ALIGN: Readonly<Record<string, string>> = { start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch" };

function nodesIn(value: unknown): ComponentNode[] {
  if (isComponentNode(value)) return [value];
  return Array.isArray(value) ? value.filter(isComponentNode) : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function tone(value: unknown): Tone {
  return value === "positive" || value === "warning" || value === "negative" ? value : "neutral";
}

/** The outer view of a component: its test id, view identity and canonical accessibility. */
function Box(props: { ctx: ComponentContext; class?: string; role?: string; label?: string; children?: JSX.Element }): JSX.Element {
  const a11y = () => props.ctx.accessibility();
  return (
    <View
      testID={props.ctx.testID}
      ref={props.ctx.ref}
      class={props.class}
      role={props.role as never}
      accessibilityLabel={a11y().accessibilityLabel ?? props.label}
      accessibilityDescription={a11y().accessibilityDescription}
      accessibilityLiveRegion={a11y().accessibilityLiveRegion}
      accessibilityElementsHidden={a11y().accessibilityElementsHidden}
    >
      {props.children}
    </View>
  );
}

/** A plain model-written heading or label (titles, labels and captions are never markdown). */
function ModelLine(props: { value: () => string | undefined; class: string; testID?: string }): JSX.Element {
  return (
    <If when={props.value() !== undefined}>
      <Text testID={props.testID} class={`${props.class} ${MODEL_TEXT}`}>{props.value() ?? ""}</Text>
    </If>
  );
}

function stack(direction: "flex-col" | "flex-row"): ComponentImplementation {
  return {
    render: (ctx) => {
      const p = () => ctx.props();
      const cls = () => `${direction} gap-2 ${JUSTIFY[text(p().justify) ?? "start"] ?? ""} ${ALIGN[text(p().align) ?? "stretch"] ?? ""}`;
      return <Box ctx={ctx} class={cls()}>{ctx.children(() => nodesIn(p().children))}</Box>;
    },
  };
}

const list: ComponentImplementation = {
  render: (ctx) => {
    const p = () => ctx.props();
    const cls = () => `${p().direction === "horizontal" ? "flex-row" : "flex-col"} gap-1 ${ALIGN[text(p().align) ?? "stretch"] ?? ""}`;
    return <Box ctx={ctx} role="list" class={cls()}>{ctx.children(() => nodesIn(p().children))}</Box>;
  },
};

function card(cardClass = "gap-2 rounded-lg border border-border bg-background p-3"): ComponentImplementation {
  return {
    render: (ctx) => (
      <Box ctx={ctx} class={cardClass}>
        <ModelLine value={() => text(ctx.props().title)} class="text-sm font-semibold" />
        {ctx.children(() => nodesIn(ctx.props().child))}
      </Box>
    ),
  };
}

/** The active tab index is reader state; it is kept while the new revision still has that tab. */
const tabs: ComponentImplementation = {
  revalidateReaderState: (value, component) =>
    typeof value === "number" && Array.isArray(component.tabs) && value < component.tabs.length ? value : undefined,
  render: (ctx) => {
    const entries = () => (ctx.props().tabs ?? []) as Array<{ title?: unknown; child?: unknown }>;
    const active = () => {
      const stored = ctx.readerValue();
      return typeof stored === "number" && stored < entries().length ? stored : 0;
    };
    return (
      <Box ctx={ctx} class="gap-2">
        <NativeTabs orientation="horizontal" class="flex-row gap-2">
          <Each of={entries()} key="index">
            {(tab, index) => (
              <Tab
                testID={`${ctx.testID}-tab-${index()}`}
                selected={active() === index()}
                onPress={() => ctx.setReaderValue(index())}
                class={active() === index() ? "rounded bg-muted px-2 py-1" : "rounded px-2 py-1"}
              >
                <Text class={`text-xs ${MODEL_TEXT}`}>{text(tab().title) ?? ""}</Text>
              </Tab>
            )}
          </Each>
        </NativeTabs>
        {ctx.children(() => nodesIn(entries()[active()]?.child))}
      </Box>
    );
  },
};

function textComponent(): ComponentImplementation {
  return {
    render: (ctx) => (
      <Box ctx={ctx}>
        <ModelText ctx={ctx} prop="text" class={ctx.props().variant === "caption" ? `text-xs ${MODEL_TEXT}` : `text-sm ${MODEL_TEXT}`} />
      </Box>
    ),
  };
}

/** Model-written prose apart from verified data: the ai-narrative surface, rule and label, and its citations. */
function narrative(strings: StandardStrings, withTone: boolean): ComponentImplementation {
  return {
    render: (ctx) => {
      const p = () => ctx.props();
      const citations = () => (Array.isArray(p().citations) ? (p().citations as unknown[]).filter((c): c is string => typeof c === "string") : []);
      return (
        <Box ctx={ctx} class="gap-1 rounded border-l-2 border-ai-narrative-rule bg-ai-narrative p-3">
          <Text class={`text-xs ${MUTED_TEXT}`}>
            {withTone ? `${TONE_SYMBOL[tone(p().tone)]} ${strings.aiInterpretation}` : strings.aiInterpretation}
          </Text>
          <ModelLine value={() => text(p().title)} class="text-sm font-semibold" />
          <ModelText ctx={ctx} prop="text" citations={citations} class={`text-sm ${MODEL_TEXT}`} />
        </Box>
      );
    },
  };
}

function table(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => {
      const p = () => ctx.props();
      const columns = () => (p().columns ?? []) as Array<{ label?: unknown; align?: unknown }>;
      const rows = () => (p().rows ?? []) as Array<Array<{ valueText?: unknown }>>;
      const cellClass = (index: number) => `flex-1 ${columns()[index]?.align === "end" ? "items-end" : "items-start"}`;
      return (
        <Box ctx={ctx} role="table" class="gap-1">
          <ModelLine value={() => text(p().title)} class="text-sm font-semibold" />
          <View class="flex-row gap-2 border-b border-border pb-1">
            <Each of={columns()} key="index">
              {(column, index) => (
                <View class={cellClass(index())}>
                  <Text class={`text-xs font-semibold ${MODEL_TEXT}`}>{text(column().label) ?? ""}</Text>
                </View>
              )}
            </Each>
          </View>
          <Each of={rows()} key="index">
            {(row, rowIndex) => (
              <View class="flex-row gap-2">
                <Each of={columns()} key="index">
                  {(column, index) => (
                    <View class={cellClass(index())}>
                      <ValueText
                        testID={`${ctx.testID}-cell-${rowIndex()}-${index()}`}
                        value={() => text(row()[index()]?.valueText)}
                        label={() => text(column().label) ?? ""}
                        noValue={strings.noValue}
                      />
                    </View>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </Box>
      );
    },
  };
}

function keyValue(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => {
      const entries = () => (ctx.props().entries ?? []) as Array<{ label?: unknown; valueText?: unknown }>;
      return (
        <Box ctx={ctx} class="gap-1">
          <ModelLine value={() => text(ctx.props().title)} class="text-sm font-semibold" />
          <Each of={entries()} key="index">
            {(entry, index) => (
              <View class="flex-row justify-between gap-2">
                <Text class={`text-xs ${MODEL_TEXT}`}>{text(entry().label) ?? ""}</Text>
                <ValueText
                  testID={`${ctx.testID}-value-${index()}`}
                  value={() => text(entry().valueText)}
                  label={() => text(entry().label) ?? ""}
                  noValue={strings.noValue}
                />
              </View>
            )}
          </Each>
        </Box>
      );
    },
  };
}

function metricTile(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => {
      const p = () => ctx.props();
      return (
        <Box ctx={ctx} class="gap-1 rounded border border-border p-2">
          <Text class={`text-xs ${MODEL_TEXT}`}>{`${TONE_SYMBOL[tone(p().tone)]} ${text(p().label) ?? ""}`}</Text>
          <ValueText
            testID={`${ctx.testID}-value`}
            value={() => text(p().valueText)}
            label={() => text(p().label) ?? ""}
            noValue={strings.noValue}
            class={`text-lg font-semibold ${MODEL_TEXT}`}
          />
          <ModelLine value={() => text(p().caption)} class="text-xs" />
        </Box>
      );
    },
  };
}

const badge: ComponentImplementation = {
  render: (ctx) => (
    <Box ctx={ctx} class="flex-row self-start rounded border border-border px-2 py-0.5">
      <Text class={`text-xs ${MODEL_TEXT}`}>{`${TONE_SYMBOL[tone(ctx.props().tone)]} ${text(ctx.props().label) ?? ""}`}</Text>
    </Box>
  ),
};

const BLOCK_STATUSES: readonly BlockStatus[] = ["ready", "partial", "empty", "degraded", "failed"];

function status(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => {
      const state = (): BlockStatus => {
        const value = ctx.props().state;
        return BLOCK_STATUSES.find((s) => s === value) ?? "empty";
      };
      return (
        <Box ctx={ctx} class="flex-row">
          <StatusLine testID={`${ctx.testID}-text`} status={state} text={() => text(ctx.props().label) ?? strings.status[state()]} />
        </Box>
      );
    },
  };
}

const progress: ComponentImplementation = {
  render: (ctx) => {
    const p = () => ctx.props();
    const fraction = () => (typeof p().fraction === "number" ? Math.min(1, Math.max(0, p().fraction as number)) : 0);
    return (
      <Box ctx={ctx} class="gap-1">
        <NativeProgress
          value={fraction() * 100}
          accessibilityLabel={text(p().label)}
          trackClass="h-2 rounded bg-muted"
          indicatorClass="h-2 rounded bg-ai-narrative-rule"
        />
        <ModelLine value={() => text(p().label)} class="text-xs" />
      </Box>
    );
  },
};

function link(openLink: (url: string) => void): ComponentImplementation {
  return {
    render: (ctx) => {
      const url = () => text(ctx.props().url) ?? "";
      return (
        <Box ctx={ctx} class="flex-row">
          <NativeLink
            testID={`${ctx.testID}-link`}
            href={url()}
            openWith="app"
            onOpen={({ href }) => openLink(href)}
          >
            <Text class="text-sm text-primary underline">{text(ctx.props().label) ?? ""}</Text>
          </NativeLink>
        </Box>
      );
    },
  };
}

// The Host can accept a form without changing the revision or remounting its inputs.
const FormSubmitted = context<() => boolean>(() => false);

const choicePicker: ComponentImplementation = {
  render: (ctx) => {
    const submitted = FormSubmitted();
    const p = () => ctx.props();
    const options = () => (p().options ?? []) as Array<{ label?: unknown; value: string }>;
    const multiple = () => p().selectionMode === "multiple";
    const chosen = (): string[] => {
      const value = p().value;
      if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
      return typeof value === "string" ? [value] : [];
    };
    const pick = (value: string) => {
      if (!multiple()) {
        ctx.write("value", value);
        return;
      }
      const current = chosen();
      ctx.write("value", current.includes(value) ? current.filter((v) => v !== value) : [...current, value]);
    };
    return (
      <Box ctx={ctx} role={multiple() ? "listbox" : "radiogroup"} label={text(p().label)} class="gap-1">
        <Text class={`text-xs ${MUTED_TEXT}`}>{text(p().label) ?? ""}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Each of={options()} key={(option) => option.value}>
            {(option) => (
              <Button
                testID={`${ctx.testID}-option-${option().value}`}
                disabled={submitted()}
                selected={chosen().includes(option().value)}
                onPress={() => pick(option().value)}
                class={`rounded px-2 py-1 disabled:opacity-70 ${chosen().includes(option().value) ? "bg-primary" : "bg-muted"}`}
              >
                <Text class={chosen().includes(option().value) ? "text-xs text-primary-foreground" : `text-xs ${MODEL_TEXT}`}>
                  {text(option().label) ?? ""}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </Box>
    );
  },
};

const form: ComponentImplementation = {
  render: (ctx) => {
    const submitted = () => ctx.acceptedActions().length > 0;
    return (
      <Box ctx={ctx} class="gap-2 rounded border border-border p-3">
        <ModelLine value={() => text(ctx.props().title)} class="text-sm font-semibold" />
        <FormSubmitted.Provider value={submitted}>
          {ctx.children(() => nodesIn(ctx.props().children))}
        </FormSubmitted.Provider>
        <Button testID={`${ctx.testID}-submit`} disabled={submitted()} onPress={() => ctx.dispatch("action")} class="self-start rounded bg-primary px-3 py-1 disabled:opacity-70">
          <Text class="text-sm text-primary-foreground">{text(ctx.props().submitLabel) ?? ""}</Text>
        </Button>
      </Box>
    );
  },
};

/** Cancelling is reader state: the action is not sent and the question folds away for this reader. */
function confirm(strings: StandardStrings): ComponentImplementation {
  return {
    revalidateReaderState: (value) => value,
    render: (ctx) => {
      const p = () => ctx.props();
      const sent = () => ctx.acceptedActions().length > 0;
      return (
        <If when={ctx.readerValue() !== "cancelled"}>
          <Box ctx={ctx} class="gap-2 rounded border border-border p-3">
            <ModelLine value={() => text(p().title)} class="text-sm font-semibold" />
            <Text class={`text-sm ${MODEL_TEXT}`}>{text(p().message) ?? ""}</Text>
            <View class="flex-row gap-2">
              <Button testID={`${ctx.testID}-confirm`} disabled={sent()} onPress={() => ctx.dispatch("action")} class="rounded bg-primary px-3 py-1">
                <Text class="text-sm text-primary-foreground">{text(p().confirmLabel) ?? ""}</Text>
              </Button>
              <Button testID={`${ctx.testID}-cancel`} disabled={sent()} onPress={() => ctx.setReaderValue("cancelled")} class="rounded bg-muted px-3 py-1">
                <Text class={`text-sm ${MODEL_TEXT}`}>{text(p().cancelLabel) ?? strings.cancel}</Text>
              </Button>
            </View>
          </Box>
        </If>
      );
    },
  };
}

/** The filter value is reader state; it is kept while the new revision still offers it. */
const filterBar: ComponentImplementation = {
  revalidateReaderState: (value, component) => (filterValueOf(component, value) === value ? value : undefined),
  render: (ctx) => {
    const options = () => (ctx.props().options ?? []) as Array<{ label?: unknown; value: string }>;
    const selected = () => {
      const instance = ctx.instance();
      return instance ? filterValueOf(instance, ctx.readerValue()) : undefined;
    };
    return (
      <Box ctx={ctx} role="radiogroup" label={text(ctx.props().label)} class="flex-row items-center gap-2">
        <Text class={`text-xs ${MUTED_TEXT}`}>{text(ctx.props().label) ?? ""}</Text>
        <Each of={options()} key={(option) => option.value}>
          {(option) => (
            <Button
              testID={`${ctx.testID}-option-${option().value}`}
              accessibilityState={{ selected: selected() === option().value }}
              onPress={() => ctx.setReaderValue(option().value)}
              class={selected() === option().value ? "rounded bg-primary px-2 py-1" : "rounded bg-muted px-2 py-1"}
            >
              <Text class={selected() === option().value ? "text-xs text-primary-foreground" : `text-xs ${MODEL_TEXT}`}>
                {text(option().label) ?? ""}
              </Text>
            </Button>
          )}
        </Each>
      </Box>
    );
  },
};

function upgradeRequired(strings: StandardStrings): ComponentImplementation {
  return {
    render: (ctx) => (
      <Box ctx={ctx}>
        <UpgradeNotice strings={strings} detail={() => text(ctx.props().missingCatalogId)} />
      </Box>
    ),
  };
}

const image: ComponentImplementation = {
  render: (ctx) => (
    <Box ctx={ctx}>
      <NativeImage
        src={text(ctx.props().url) ?? ""}
        accessibilityLabel={text(ctx.props().altText)}
        class={ctx.props().fit === "cover" ? "h-48 w-full object-cover" : "h-48 w-full object-contain"}
      />
    </Box>
  ),
};

const video: ComponentImplementation = {
  render: (ctx) => (
    <Box ctx={ctx} class="gap-1" label={text(ctx.props().title)}>
      <ModelLine value={() => text(ctx.props().title)} class="text-xs" />
      <NativeVideo src={text(ctx.props().url) ?? ""} class="h-48 w-full" />
    </Box>
  ),
};

/**
 * The player is made on the first press, so an app without the `audio` capability only fails when played. A new
 * revision keeps this render instance, so a press with a changed `url` replaces the player.
 */
const audioPlayer: ComponentImplementation = {
  render: (ctx) => {
    let player: NativeAudioPlayer | undefined;
    let source: string | undefined;
    return (
      <Box ctx={ctx} class="flex-row items-center gap-2">
        <Button
          testID={`${ctx.testID}-play`}
          accessibilityLabel={text(ctx.props().title)}
          onPress={() => {
            const url = text(ctx.props().url) ?? "";
            if (player === undefined || source !== url) {
              player?.dispose();
              player = new NativeAudioPlayer(url);
              source = url;
            }
            void player.play();
          }}
          class="rounded bg-muted px-2 py-1"
        >
          <Text class="text-xs text-foreground">▶</Text>
        </Button>
        <ModelLine value={() => text(ctx.props().title)} class="text-xs" />
      </Box>
    );
  },
};

const textField: ComponentImplementation = {
  render: (ctx) => {
    const submitted = FormSubmitted();
    const p = () => ctx.props();
    return (
      <Box ctx={ctx} class="gap-1">
        <Text class={`text-xs ${MUTED_TEXT}`}>{text(p().label) ?? ""}</Text>
        <Input
          testID={`${ctx.testID}-input`}
          readonly={submitted()}
          value={text(p().value) ?? ""}
          multiline={p().multiline === true}
          placeholder={text(p().placeholder)}
          accessibilityLabel={text(p().label)}
          onChange={({ value }) => ctx.write("value", value)}
          class={`rounded border border-border px-2 py-1 text-sm text-foreground ${submitted() ? "bg-muted" : ""}`}
        />
      </Box>
    );
  },
};

/** `visibleWhen` against the surface's current filter selection; the renderer hides the children of a hidden node. */
export const visibleWhenRule: VisibilityRule = (component, scope) => {
  const rule = component.visibleWhen as VisibleWhen | undefined;
  return rule === undefined || isVisible(rule, selectionOf(scope.components() as readonly SelectComponent[], scope.readerValue));
};

/** The standard catalog as an app registers it: `registry.register(standardCatalog(options))`. */
export function standardCatalog(options: StandardCatalogOptions): CatalogImplementation {
  const { strings } = options;
  return {
    definition: definition as unknown as CatalogDefinition,
    visibility: visibleWhenRule,
    components: {
      Column: stack("flex-col"),
      Row: stack("flex-row"),
      Card: card(options.cardClass),
      Tabs: tabs,
      List: list,
      Text: textComponent(),
      Narrative: narrative(strings, false),
      Callout: narrative(strings, true),
      Table: table(strings),
      KeyValue: keyValue(strings),
      MetricTile: metricTile(strings),
      Badge: badge,
      Status: status(strings),
      Progress: progress,
      Link: link(options.openLink),
      ChoicePicker: choicePicker,
      Form: form,
      Confirm: confirm(strings),
      FilterBar: filterBar,
      UpgradeRequired: upgradeRequired(strings),
      Image: image,
      Video: video,
      AudioPlayer: audioPlayer,
      TextField: textField,
    },
  };
}
