import { signal, Text, View, type JSX } from "nsh";
import { Button, Input, Tab, Tabs } from "nsh/base";
import {
  isComponentNode,
  peekValue,
  type ComponentApi,
  type ComponentNode,
} from "@a2ui/web_core";
import { isVisibleForSelection, type FilterSelection } from "../host/select.ts";
import type { VisibleWhenRule } from "../host/types.ts";
import {
  unwrapResolved,
  type ReaderStateStore,
  type SurfaceLifecycleController,
} from "./core.ts";

export type DomainComponentRenderer = (ctx: {
  readonly itemKey: string;
  readonly componentId: string;
  readonly getProps: () => Record<string, unknown>;
}) => JSX.Element;

export interface NshAdapterContext {
  readonly botId: string;
  readonly itemKey: string;
  readonly controller: SurfaceLifecycleController;
  readonly readerState: ReaderStateStore;
  readonly domainRenderers: ReadonlyMap<string, DomainComponentRenderer>;
  readonly getNode: (componentId: string) => ComponentNode<ComponentApi> | undefined;
  readonly getFilters: () => FilterSelection;
  readonly bumpUi: () => void;
  readonly uiTick: () => number;
  readonly onInputBlur?: (componentId: string) => void;
}

export function indexResolvedNodes(
  root: ComponentNode<ComponentApi> | undefined,
): Map<string, ComponentNode<ComponentApi>> {
  const map = new Map<string, ComponentNode<ComponentApi>>();
  if (!root) return map;
  const visit = (node: ComponentNode<ComponentApi>) => {
    map.set(node.componentId, node);
    const props = peekValue(node.props);
    if (isComponentNode(props.child)) visit(props.child);
    if (Array.isArray(props.children)) {
      for (const c of props.children) {
        if (isComponentNode(c)) visit(c);
      }
    }
    if (Array.isArray(props.tabs)) {
      for (const tab of props.tabs as Array<{ child?: unknown }>) {
        if (isComponentNode(tab?.child)) visit(tab.child);
      }
    }
  };
  visit(root);
  return map;
}

function nodePropsOf(ctx: NshAdapterContext, componentId: string): Record<string, unknown> {
  const node = ctx.getNode(componentId);
  if (!node) return {};
  return peekValue(node.props);
}

function isNodeVisible(ctx: NshAdapterContext, componentId: string): boolean {
  const props = nodePropsOf(ctx, componentId);
  const vw = unwrapResolved(props.visibleWhen) as VisibleWhenRule | undefined;
  return isVisibleForSelection(vw, ctx.getFilters());
}

function childIdsOf(ctx: NshAdapterContext, componentId: string): string[] {
  const props = nodePropsOf(ctx, componentId);
  if (Array.isArray(props.children)) {
    return props.children.filter(isComponentNode).map((c) => c.componentId);
  }
  return [];
}

function NshNode(props: { ctx: NshAdapterContext; componentId: string }): JSX.Element {
  const ctx = props.ctx;
  const id = props.componentId;
  const node = () => ctx.getNode(id);
  const type = () => node()?.type ?? "Placeholder";
  const visible = () => {
    ctx.uiTick();
    return isNodeVisible(ctx, id);
  };
  const resolvedProps = () => {
    ctx.uiTick();
    return nodePropsOf(ctx, id);
  };

  // Component type is fixed per (itemKey, componentId) for D2 in-place updates; read initial type once.
  const initialNode = node();
  const initialType = initialNode?.type ?? "Placeholder";

  const domainRenderer = ctx.domainRenderers.get(initialType);
  if (domainRenderer) {
    return (
      <If when={visible()}>
        <View testID={`a2ui-${ctx.itemKey}-${id}`}>
          {domainRenderer({
            itemKey: ctx.itemKey,
            componentId: id,
            getProps: resolvedProps,
          })}
        </View>
      </If>
    );
  }

  switch (initialType) {
    case "Column":
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="gap-2">
            <Each of={childIdsOf(ctx, id)} key={(cid) => `${ctx.itemKey}:${cid}`}>
              {(cid) => <NshNode ctx={ctx} componentId={cid()} />}
            </Each>
          </View>
        </If>
      );

    case "Row":
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="flex-row gap-2">
            <Each of={childIdsOf(ctx, id)} key={(cid) => `${ctx.itemKey}:${cid}`}>
              {(cid) => <NshNode ctx={ctx} componentId={cid()} />}
            </Each>
          </View>
        </If>
      );

    case "Card":
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="rounded-lg border border-border bg-background p-3 gap-2">
            <If when={Boolean(unwrapResolved(resolvedProps().title))}>
              <Text class="text-sm font-semibold text-foreground">
                {String(unwrapResolved(resolvedProps().title) ?? "")}
              </Text>
            </If>
            <If when={isComponentNode(resolvedProps().child)}>
              {() => {
                const c = resolvedProps().child as ComponentNode<ComponentApi>;
                return <NshNode ctx={ctx} componentId={c.componentId} />;
              }}
            </If>
          </View>
        </If>
      );

    case "Tabs": {
      const tabEntries = () =>
        ((resolvedProps().tabs ?? []) as Array<{ id: string; title: string; child?: ComponentNode<ComponentApi> }>);
      const activeIdx = () => {
        ctx.uiTick();
        const stored = ctx.readerState.getTab(ctx.botId, ctx.itemKey, id);
        const list = tabEntries();
        return stored < list.length ? stored : 0;
      };
      // Render all tab panels keyed by stable tab id so switching tabs and swapping rev keeps inner state/focus intact.
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="gap-2">
            <Tabs orientation="horizontal" class="flex-row gap-2" accessibilityLabel="Tabs">
              <Each of={tabEntries()} key={(t) => `${ctx.itemKey}:${id}:tab:${t.id}`}>
                {(tab, index) => (
                  <Tab
                    selected={activeIdx() === index()}
                    onPress={() => {
                      ctx.readerState.setTab(ctx.botId, ctx.itemKey, id, index());
                      ctx.bumpUi();
                    }}
                    class="rounded px-2 py-1 bg-muted"
                  >
                    <Text class="text-xs text-foreground">{String(unwrapResolved(tab().title) ?? "")}</Text>
                  </Tab>
                )}
              </Each>
            </Tabs>
            <Each of={tabEntries()} key={(t) => `${ctx.itemKey}:${id}:panel:${t.id}`}>
              {(tab, index) => (
                <If when={activeIdx() === index() && isComponentNode(tab().child)}>
                  <NshNode ctx={ctx} componentId={(tab().child as ComponentNode<ComponentApi>).componentId} />
                </If>
              )}
            </Each>
          </View>
        </If>
      );
    }

    case "Text":
      return (
        <If when={visible()}>
          <Text testID={`a2ui-${ctx.itemKey}-${id}`} class="text-sm text-foreground">
            {String(unwrapResolved(resolvedProps().text) ?? "")}
          </Text>
        </If>
      );

    case "Narrative":
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="rounded bg-muted p-2 gap-1">
            <If when={Boolean(unwrapResolved(resolvedProps().title))}>
              <Text class="text-xs font-semibold text-foreground">
                {String(unwrapResolved(resolvedProps().title) ?? "")}
              </Text>
            </If>
            <Text class="text-sm text-foreground">{String(unwrapResolved(resolvedProps().text) ?? "")}</Text>
          </View>
        </If>
      );

    case "Callout":
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="rounded border border-border p-2 gap-1">
            <Text class="text-sm text-foreground">{String(unwrapResolved(resolvedProps().text) ?? "")}</Text>
          </View>
        </If>
      );

    case "FilterBar": {
      const filterId = () => String(unwrapResolved(resolvedProps().filterId) ?? "");
      const options = () =>
        ((unwrapResolved(resolvedProps().options) ?? []) as Array<{ value: string; label: string }>);
      const selectedVal = () => {
        ctx.uiTick();
        return ctx.getFilters()[filterId()] ?? String(unwrapResolved(resolvedProps().defaultValue) ?? "");
      };
      return (
        <View testID={`a2ui-${ctx.itemKey}-${id}`} class="flex-row items-center gap-2">
          <Text class="text-xs text-muted-foreground">{String(unwrapResolved(resolvedProps().label) ?? "")}</Text>
          <Each of={options()} key={(opt) => `${ctx.itemKey}:${id}:opt:${opt.value}`}>
            {(opt) => (
              <Button
                testID={`filter-${ctx.itemKey}-${filterId()}-${opt().value}`}
                onPress={() => {
                  ctx.readerState.setFilter(ctx.botId, ctx.itemKey, filterId(), opt().value);
                  ctx.bumpUi();
                }}
                class={selectedVal() === opt().value ? "rounded bg-primary px-2 py-1" : "rounded bg-muted px-2 py-1"}
              >
                <Text class={selectedVal() === opt().value ? "text-xs text-primary-foreground" : "text-xs text-foreground"}>
                  {opt().label}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      );
    }

    case "ChoicePicker": {
      const options = () =>
        ((unwrapResolved(resolvedProps().options) ?? []) as Array<{ value: string; label: string }>);
      const currentVal = () => String(unwrapResolved(resolvedProps().value) ?? "");
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="flex-row items-center gap-2">
            <Text class="text-xs text-muted-foreground">{String(unwrapResolved(resolvedProps().label) ?? "")}</Text>
            <Each of={options()} key={(opt) => `${ctx.itemKey}:${id}:choice:${opt.value}`}>
              {(opt) => (
                <Button
                  testID={`choice-${ctx.itemKey}-${id}-${opt().value}`}
                  onPress={() => {
                    ctx.controller.writeBinding(resolvedProps().value, opt().value);
                    ctx.bumpUi();
                  }}
                  class={currentVal() === opt().value ? "rounded bg-primary px-2 py-1" : "rounded bg-muted px-2 py-1"}
                >
                  <Text class={currentVal() === opt().value ? "text-xs text-primary-foreground" : "text-xs text-foreground"}>
                    {opt().label}
                  </Text>
                </Button>
              )}
            </Each>
            <Text testID={`choice-val-${ctx.itemKey}-${id}`} class="text-xs text-foreground">
              {`mode=${currentVal()}`}
            </Text>
          </View>
        </If>
      );
    }

    case "UpgradeRequired":
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="rounded border border-border bg-muted p-2">
            <Text class="text-xs font-semibold text-foreground">
              {String(unwrapResolved(resolvedProps().message) ?? "Update required to view this component")}
            </Text>
          </View>
        </If>
      );

    case "TextField": {
      const draftVal = () => {
        ctx.uiTick();
        const stored = ctx.readerState.getDraft(ctx.botId, ctx.itemKey, id);
        if (stored.length > 0) return stored;
        return String(unwrapResolved(resolvedProps().value) ?? "");
      };
      return (
        <If when={visible()}>
          <View testID={`a2ui-${ctx.itemKey}-${id}`} class="gap-1">
            <Text testID={`note-rev-text-${ctx.itemKey}`} class="text-xs text-foreground">
              {String(unwrapResolved(resolvedProps().label) ?? "")}
            </Text>
            <Input
              testID="tab-note-input"
              value={draftVal()}
              onChange={({ value }) => {
                ctx.readerState.setDraft(ctx.botId, ctx.itemKey, id, value);
                ctx.controller.writeBinding(resolvedProps().value, value);
                ctx.bumpUi();
              }}
              onBlur={() => ctx.onInputBlur?.(id)}
              placeholder={String(unwrapResolved(resolvedProps().placeholder) ?? "Type note")}
              class="rounded border border-border px-2 py-1 text-sm text-foreground"
            />
          </View>
        </If>
      );
    }

    default:
      // Unknown child component takes no layout (ADR-068 D4).
      return <If when={false}><View /></If>;
  }
}

export function A2uiNshSurface(props: {
  botId: string;
  itemKey: string;
  controller: SurfaceLifecycleController;
  readerState: ReaderStateStore;
  domainRenderers: ReadonlyMap<string, DomainComponentRenderer>;
  revTick: () => number;
  onInputBlur?: (componentId: string) => void;
}): JSX.Element {
  const uiTick = signal(0);
  const bumpUi = () => uiTick.update((n) => n + 1);

  const nodeIndex = () => {
    props.revTick();
    return indexResolvedNodes(props.controller.rootNode);
  };
  const getNode = (componentId: string) => nodeIndex().get(componentId);
  const getFilters = () => {
    props.revTick();
    uiTick();
    return props.readerState.getFilterSelection(props.botId, props.itemKey, props.controller.components);
  };

  const ctx: NshAdapterContext = {
    botId: props.botId,
    itemKey: props.itemKey,
    controller: props.controller,
    readerState: props.readerState,
    domainRenderers: props.domainRenderers,
    getNode,
    getFilters,
    bumpUi,
    uiTick: () => uiTick(),
    onInputBlur: props.onInputBlur,
  };

  const hasRoot = () => Boolean(getNode("root"));
  const upgradeMsg = () => {
    props.revTick();
    return props.controller.upgradeRequired;
  };

  return (
    <View testID={`surface-${props.itemKey}`}>
      <If when={Boolean(upgradeMsg())}>
        <Text testID={`upgrade-envelope-${props.itemKey}`} class="text-xs text-foreground">
          {`upgrade_required:${upgradeMsg()?.reason ?? ""}`}
        </Text>
      </If>
      <If when={!upgradeMsg() && hasRoot()}>
        <NshNode ctx={ctx} componentId="root" />
      </If>
    </View>
  );
}
