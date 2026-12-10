import { signal, Text, View, type JSX } from "nsh";
import { Button, Checkbox, Input, Slider, Tab, Tabs } from "nsh/base";
import {
  isComponentNode,
  peekValue,
  type ComponentApi,
  type ComponentNode,
} from "@a2ui/web_core";
import { isVisibleForSelection, type FilterSelection } from "../host/select.ts";
import type { ComponentInstance, RendererReadEnvelope, VisibleWhenRule } from "../host/types.ts";
import {
  unwrapResolved,
  type ReaderStateStore,
} from "./core.ts";

export type DomainComponentRenderer = (ctx: {
  readonly itemKey: string;
  readonly componentId: string;
  readonly getProps: () => Record<string, unknown>;
}) => JSX.Element;

export interface NshSurfaceProvider {
  readonly rootNode: ComponentNode<ComponentApi> | undefined;
  readonly components?: readonly ComponentInstance[];
  readonly upgradeRequired?: Extract<RendererReadEnvelope, { kind: "upgrade_required" }> | null;
  writeBinding(binding: unknown, value: unknown): { ok: true } | { ok: false; reason: string };
}

export interface MountedAdapterNodeInfo {
  readonly path: string;
  /** Identity of the render instance: the chain of sibling render keys from the root. */
  readonly renderKey: string;
  readonly componentId: string;
  readonly type: string;
  readonly state: ComponentNode<ComponentApi>["state"];
  readonly testID: string;
  readonly viewId: number | null;
}

export interface NshAdapterDiagnostics {
  readonly viewIdentities: Record<string, number>;
  readonly mountedNodes: Record<string, MountedAdapterNodeInfo>;
}

interface NativeA11yProps {
  readonly accessibilityLabel?: string;
  readonly accessibilityDescription?: string;
  readonly accessibilityLiveRegion?: "none" | "polite" | "assertive";
  readonly accessibilityElementsHidden?: boolean;
}

/**
 * Extracts canonical A2UI v1.0 `@accessibility` attributes ONLY (no bare `accessibility` or bare `path` dual-reads).
 * `@a2ui/web_core` `NodeResolver` already resolves `@path` expressions inside `@accessibility` to bindings.
 */
function extractCanonicalA11y(props: Record<string, unknown>): NativeA11yProps {
  const raw = props["@accessibility"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const labelVal = unwrapResolved(rec.label);
  const descVal = unwrapResolved(rec.description);
  const liveVal = unwrapResolved(rec.live);
  const hiddenVal = unwrapResolved(rec.hidden);
  const out: {
    accessibilityLabel?: string;
    accessibilityDescription?: string;
    accessibilityLiveRegion?: "none" | "polite" | "assertive";
    accessibilityElementsHidden?: boolean;
  } = {};
  if (typeof labelVal === "string") out.accessibilityLabel = labelVal;
  if (typeof descVal === "string") out.accessibilityDescription = descVal;
  if (liveVal === "none" || liveVal === "polite" || liveVal === "assertive") {
    out.accessibilityLiveRegion = liveVal;
  }
  if (typeof hiddenVal === "boolean") out.accessibilityElementsHidden = hiddenVal;
  return out;
}

export function extractInfoHints(props: Record<string, unknown>): string[] {
  const results = (unwrapResolved(props.validationResults) ?? []) as Array<{
    severity?: string;
    message?: string;
  }>;
  if (!Array.isArray(results)) return [];
  return results
    .filter((r) => r && r.severity === "info" && typeof r.message === "string")
    .map((r) => r.message!);
}

export function getDirectAdapterChildren(
  node: ComponentNode<ComponentApi>,
  getTabIndex: (componentId: string) => number,
  isModalOpen: (componentId: string) => boolean,
): ComponentNode<ComponentApi>[] {
  const props = peekValue(node.props);
  if (Array.isArray(props.children)) {
    return props.children.filter(isComponentNode);
  }
  if (isComponentNode(props.child)) {
    return [props.child];
  }
  if (Array.isArray(props.tabs)) {
    const tabs = props.tabs as Array<{ child?: unknown }>;
    const idx = getTabIndex(node.componentId);
    const active = tabs[idx < tabs.length ? idx : 0];
    return active && isComponentNode(active.child) ? [active.child] : [];
  }
  if (isComponentNode(props.trigger)) {
    const out: ComponentNode<ComponentApi>[] = [props.trigger];
    if (isModalOpen(node.componentId) && isComponentNode(props.content)) {
      out.push(props.content);
    }
    return out;
  }
  return [];
}

function resolveNodeAtPath(
  root: ComponentNode<ComponentApi> | undefined,
  nodePath: string,
  getTabIndex: (componentId: string) => number,
  isModalOpen: (componentId: string) => boolean,
): ComponentNode<ComponentApi> | undefined {
  if (!root) return undefined;
  if (nodePath === "root") return root;
  if (!nodePath.startsWith("root/")) return undefined;
  const parts = nodePath.slice("root/".length).split("/");
  let current: ComponentNode<ComponentApi> = root;
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i] !== "children") return undefined;
    const idx = Number(parts[i + 1]);
    if (!Number.isInteger(idx) || idx < 0) return undefined;
    const kids = getDirectAdapterChildren(current, getTabIndex, isModalOpen);
    const next = kids[idx];
    if (!next) return undefined;
    current = next;
  }
  return current;
}

/**
 * Render keys for one parent's resolved children: component id and type, plus an occurrence index among
 * siblings with the same id and type so repeated references stay distinct. Static siblings are therefore
 * keyed by identity; the positional path is used only for lookup and diagnostics.
 * TODO(#9): template instances share one component id, so their occurrence index is the row index and they
 * keep the spec's positional identity until A2UI gives template rows a data identity (a2ui#1745).
 */
export function siblingRenderKeys(kids: readonly ComponentNode<ComponentApi>[]): string[] {
  const seen = new Map<string, number>();
  return kids.map((kid) => {
    const base = `${kid.componentId}:${kid.state === "pending" ? "pending" : kid.type}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `${base}#${occurrence}`;
  });
}

/** One rendered child: `key` identifies it among its siblings, `path` locates its node for this revision. */
interface NodeSlot {
  readonly key: string;
  readonly identity: string;
  readonly path: string;
}

const ROOT_SLOT: NodeSlot = { key: "root", identity: "root", path: "root" };

export function makeNodeTestID(itemKey: string, node: ComponentNode<ComponentApi>): string {
  if (node.dataPath && node.dataPath !== "/") {
    const suffix = node.dataPath.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
    return `a2ui-${itemKey}-${node.componentId}-${suffix}`;
  }
  return `a2ui-${itemKey}-${node.componentId}`;
}

export interface NshAdapterContext {
  readonly botId: string;
  readonly itemKey: string;
  readonly controller: NshSurfaceProvider;
  readonly readerState: ReaderStateStore;
  readonly domainRenderers: ReadonlyMap<string, DomainComponentRenderer>;
  readonly getNode: (nodePath: string) => ComponentNode<ComponentApi> | undefined;
  readonly getTabIndex: (componentId: string) => number;
  readonly setTabIndex: (componentId: string, index: number) => void;
  readonly isModalOpen: (componentId: string) => boolean;
  readonly setModalOpen: (componentId: string, open: boolean) => void;
  readonly getFilters: () => FilterSelection;
  readonly bumpUi: () => void;
  readonly uiTick: () => number;
  readonly useTextFieldDrafts: boolean;
  readonly onInputBlur?: (componentId: string) => void;
  readonly trackViewRef: (identity: string) => (ref: unknown) => void;
}

function nodePropsAt(ctx: NshAdapterContext, nodePath: string): Record<string, unknown> {
  const node = ctx.getNode(nodePath);
  if (!node) return {};
  return peekValue(node.props);
}

function isNodeVisibleAt(ctx: NshAdapterContext, nodePath: string): boolean {
  const props = nodePropsAt(ctx, nodePath);
  const vw = unwrapResolved(props.visibleWhen) as VisibleWhenRule | undefined;
  return isVisibleForSelection(vw, ctx.getFilters());
}

function childSlotsOf(ctx: NshAdapterContext, parent: NodeSlot): NodeSlot[] {
  const node = ctx.getNode(parent.path);
  if (!node) return [];
  const kids = getDirectAdapterChildren(node, ctx.getTabIndex, ctx.isModalOpen);
  const keys = siblingRenderKeys(kids);
  return kids.map((_, idx) => ({
    key: keys[idx]!,
    identity: `${parent.identity}/${keys[idx]!}`,
    path: `${parent.path}/children/${idx}`,
  }));
}

function invokeNodeAction(
  props: Record<string, unknown>,
  bumpUi: () => void,
  userActivation = true,
): void {
  const actionFn = props.action as
    | ((opts?: { userActivation?: boolean }) => void | Promise<void>)
    | undefined;
  if (typeof actionFn === "function") {
    const maybePromise = actionFn({ userActivation });
    if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
      (maybePromise as Promise<void>).then(
        () => bumpUi(),
        () => bumpUi(),
      );
    } else {
      bumpUi();
    }
  }
}

function NshNodeBody(props: {
  ctx: NshAdapterContext;
  slot: () => NodeSlot;
  initialNode: ComponentNode<ComponentApi>;
  onTriggerActivate?: () => void;
}): JSX.Element {
  const { ctx, slot, initialNode, onTriggerActivate } = props;
  const id = initialNode.componentId;
  const tid = makeNodeTestID(ctx.itemKey, initialNode);

  // A kept render instance can move to another position; always look its node up at the current path.
  const visible = () => {
    ctx.uiTick();
    return isNodeVisibleAt(ctx, slot().path);
  };
  const resolvedProps = () => {
    ctx.uiTick();
    return nodePropsAt(ctx, slot().path);
  };
  const a11y = () => extractCanonicalA11y(resolvedProps());

  const refCb = ctx.trackViewRef(slot().identity);

  // Pending placeholder mounts a lightweight non-crashing View until component definition arrives.
  if (initialNode.state === "pending") {
    return <View testID={tid} ref={refCb} />;
  }

  const initialType = initialNode.type;

  const domainRenderer = ctx.domainRenderers.get(initialType);
  if (domainRenderer) {
    return (
      <If when={visible()}>
        <View
          testID={tid}
          ref={refCb}
          accessibilityLabel={a11y().accessibilityLabel}
          accessibilityDescription={a11y().accessibilityDescription}
          accessibilityLiveRegion={a11y().accessibilityLiveRegion}
          accessibilityElementsHidden={a11y().accessibilityElementsHidden}
        >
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
          <View
            testID={tid}
            ref={refCb}
            class="gap-2"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <Each of={childSlotsOf(ctx, slot())} key={(cs) => cs.key}>
              {(cs) => <NshNode ctx={ctx} slot={cs} />}
            </Each>
          </View>
        </If>
      );

    case "Row":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            class="flex-row gap-2"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <Each of={childSlotsOf(ctx, slot())} key={(cs) => cs.key}>
              {(cs) => <NshNode ctx={ctx} slot={cs} />}
            </Each>
          </View>
        </If>
      );

    case "List":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            class="gap-1"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <Each of={childSlotsOf(ctx, slot())} key={(cs) => cs.key}>
              {(cs) => <NshNode ctx={ctx} slot={cs} />}
            </Each>
          </View>
        </If>
      );

    case "Card":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            class="rounded-lg border border-border bg-background p-3 gap-2"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <If when={Boolean(unwrapResolved(resolvedProps().title))}>
              <Text class="text-sm font-semibold text-foreground">
                {String(unwrapResolved(resolvedProps().title) ?? "")}
              </Text>
            </If>
            <Each of={childSlotsOf(ctx, slot())} key={(cs) => cs.key}>
              {(cs) => <NshNode ctx={ctx} slot={cs} />}
            </Each>
          </View>
        </If>
      );

    case "Tabs": {
      const tabEntries = () =>
        ((resolvedProps().tabs ?? []) as Array<{ id?: string; title?: unknown; child?: ComponentNode<ComponentApi> }>);
      const activeIdx = () => {
        ctx.uiTick();
        const stored = ctx.getTabIndex(id);
        const list = tabEntries();
        return stored < list.length ? stored : 0;
      };
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            class="gap-2"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <Tabs orientation="horizontal" class="flex-row gap-2" accessibilityLabel="Tabs">
              <Each of={tabEntries()} key={(t, idx) => `${ctx.itemKey}:${id}:tab:${t.id ?? String(idx)}`}>
                {(tab, index) => (
                  <Tab
                    testID={`tab-${ctx.itemKey}-${id}-${index()}`}
                    selected={activeIdx() === index()}
                    onPress={() => {
                      ctx.setTabIndex(id, index());
                      ctx.bumpUi();
                    }}
                    class="rounded px-2 py-1 bg-muted"
                  >
                    <Text class="text-xs text-foreground">{String(unwrapResolved(tab().title) ?? "")}</Text>
                  </Tab>
                )}
              </Each>
            </Tabs>
            <Each of={childSlotsOf(ctx, slot())} key={(cs) => cs.key}>
              {(cs) => <NshNode ctx={ctx} slot={cs} />}
            </Each>
          </View>
        </If>
      );
    }

    case "Modal":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            class="gap-2"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <NshNode
              ctx={ctx}
              slot={() => childSlotsOf(ctx, slot())[0]}
              onTriggerActivate={() => {
                ctx.setModalOpen(id, true);
                ctx.bumpUi();
              }}
            />
            <If when={ctx.isModalOpen(id) && childSlotsOf(ctx, slot()).length > 1}>
              <NshNode ctx={ctx} slot={() => childSlotsOf(ctx, slot())[1]} />
            </If>
          </View>
        </If>
      );

    case "Button":
      return (
        <If when={visible()}>
          <Button
            testID={tid}
            ref={refCb}
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
            onPress={() => {
              onTriggerActivate?.();
              invokeNodeAction(resolvedProps(), ctx.bumpUi, true);
            }}
            class="rounded bg-muted px-2 py-1"
          >
            <Each of={childSlotsOf(ctx, slot())} key={(cs) => cs.key}>
              {(cs) => <NshNode ctx={ctx} slot={cs} />}
            </Each>
          </Button>
        </If>
      );

    case "Text":
      return (
        <If when={visible()}>
          <Text
            testID={tid}
            ref={refCb}
            class="text-sm text-foreground"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            {String(unwrapResolved(resolvedProps().text) ?? "")}
          </Text>
        </If>
      );

    case "Narrative":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            class="rounded bg-muted p-2 gap-1"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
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
          <View
            testID={tid}
            ref={refCb}
            class="rounded border border-border p-2 gap-1"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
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
        <View testID={tid} ref={refCb} class="flex-row items-center gap-2">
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
                  {String(unwrapResolved(opt().label) ?? "")}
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
      const rawVal = () => unwrapResolved(resolvedProps().value);
      const isSelected = (optVal: string) => {
        const v = rawVal();
        return Array.isArray(v) ? v.includes(optVal) : String(v ?? "") === optVal;
      };
      const displayVal = () => {
        const v = rawVal();
        return Array.isArray(v) ? v.join(",") : String(v ?? "");
      };
      const roleVal = () => (unwrapResolved(resolvedProps().variant) === "mutuallyExclusive" ? "radiogroup" : "listbox");
      const labelStr = () => {
        const explicit = a11y().accessibilityLabel;
        if (explicit !== undefined) return explicit;
        const propLbl = unwrapResolved(resolvedProps().label);
        return typeof propLbl === "string" ? propLbl : undefined;
      };
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            role={roleVal()}
            accessibilityLabel={labelStr()}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityLiveRegion={a11y().accessibilityLiveRegion}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
            class="flex-row items-center gap-2"
          >
            <If when={Boolean(unwrapResolved(resolvedProps().label))}>
              <Text class="text-xs text-muted-foreground">{String(unwrapResolved(resolvedProps().label) ?? "")}</Text>
            </If>
            <Each of={options()} key={(opt) => `${ctx.itemKey}:${id}:choice:${opt.value}`}>
              {(opt) => (
                <Button
                  testID={`choice-${ctx.itemKey}-${id}-${opt().value}`}
                  onPress={() => {
                    const current = unwrapResolved(resolvedProps().value);
                    const nextVal = Array.isArray(current) ? [opt().value] : opt().value;
                    ctx.controller.writeBinding(resolvedProps().value, nextVal);
                    ctx.bumpUi();
                  }}
                  class={isSelected(opt().value) ? "rounded bg-primary px-2 py-1" : "rounded bg-muted px-2 py-1"}
                >
                  <Text class={isSelected(opt().value) ? "text-xs text-primary-foreground" : "text-xs text-foreground"}>
                    {String(unwrapResolved(opt().label) ?? "")}
                  </Text>
                </Button>
              )}
            </Each>
            <Text testID={`choice-val-${ctx.itemKey}-${id}`} class="text-xs text-foreground">
              {`mode=${displayVal()}`}
            </Text>
          </View>
        </If>
      );
    }

    case "CheckBox": {
      const checkedVal = () => Boolean(unwrapResolved(resolvedProps().value));
      const labelText = () => String(unwrapResolved(resolvedProps().label) ?? "");
      const a11yLabel = () => a11y().accessibilityLabel ?? (labelText().length > 0 ? labelText() : undefined);
      return (
        <If when={visible()}>
          <Checkbox
            testID={tid}
            ref={refCb}
            checked={checkedVal()}
            accessibilityLabel={a11yLabel()}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
            onChange={({ checked }) => {
              ctx.controller.writeBinding(resolvedProps().value, checked);
              ctx.bumpUi();
            }}
            class="flex-row items-center gap-2"
          >
            <Text class="text-xs text-foreground">{labelText()}</Text>
          </Checkbox>
        </If>
      );
    }

    case "Slider": {
      const minVal = () => Number(unwrapResolved(resolvedProps().min) ?? 0);
      const maxVal = () => Number(unwrapResolved(resolvedProps().max) ?? 100);
      const numVal = () => Number(unwrapResolved(resolvedProps().value) ?? minVal());
      const labelText = () => String(unwrapResolved(resolvedProps().label) ?? "");
      return (
        <If when={visible()}>
          <View testID={`${tid}-box`} class="gap-1">
            <If when={labelText().length > 0}>
              <Text class="text-xs text-foreground">{labelText()}</Text>
            </If>
            <Slider
              testID={tid}
              ref={refCb}
              min={minVal()}
              max={maxVal()}
              step={1}
              value={numVal()}
              accessibilityLabel={a11y().accessibilityLabel ?? (labelText().length > 0 ? labelText() : undefined)}
              accessibilityDescription={a11y().accessibilityDescription}
              accessibilityElementsHidden={a11y().accessibilityElementsHidden}
              trackStyle={{ width: 200, height: 24 }}
              indicatorStyle={{ height: 6 }}
              thumbStyle={{ width: 12, height: 12 }}
              onChange={({ value }) => {
                const next = Array.isArray(value) ? value[0] : value;
                ctx.controller.writeBinding(resolvedProps().value, next);
                ctx.bumpUi();
              }}
            />
          </View>
        </If>
      );
    }

    case "DateTimeInput": {
      const strVal = () => String(unwrapResolved(resolvedProps().value) ?? "");
      const labelText = () => String(unwrapResolved(resolvedProps().label) ?? "");
      return (
        <If when={visible()}>
          <View testID={`${tid}-box`} class="gap-1">
            <If when={labelText().length > 0}>
              <Text class="text-xs text-foreground">{labelText()}</Text>
            </If>
            <Input
              testID={tid}
              ref={refCb}
              role="textbox"
              value={strVal()}
              accessibilityLabel={a11y().accessibilityLabel ?? (labelText().length > 0 ? labelText() : undefined)}
              accessibilityDescription={a11y().accessibilityDescription}
              accessibilityElementsHidden={a11y().accessibilityElementsHidden}
              onChange={({ value }) => {
                ctx.controller.writeBinding(resolvedProps().value, value);
                ctx.bumpUi();
              }}
              class="rounded border border-border px-2 py-1 text-sm text-foreground"
            />
          </View>
        </If>
      );
    }

    case "TextField": {
      const labelText = () => String(unwrapResolved(resolvedProps().label) ?? "");
      const draftVal = () => {
        ctx.uiTick();
        if (ctx.useTextFieldDrafts) {
          const stored = ctx.readerState.getDraft(ctx.botId, ctx.itemKey, id);
          if (stored.length > 0) return stored;
        }
        return String(unwrapResolved(resolvedProps().value) ?? "");
      };
      const errors = () =>
        ((unwrapResolved(resolvedProps().validationErrors) ?? []) as string[]);
      const hints = () => extractInfoHints(resolvedProps());
      return (
        <If when={visible()}>
          <View testID={`${tid}-box`} class="gap-1">
            <If when={labelText().length > 0}>
              <Text testID={`note-rev-text-${ctx.itemKey}`} class="text-xs text-foreground">
                {labelText()}
              </Text>
            </If>
            <Input
              testID={tid}
              ref={refCb}
              role="textbox"
              value={draftVal()}
              accessibilityLabel={a11y().accessibilityLabel ?? (labelText().length > 0 ? labelText() : undefined)}
              accessibilityDescription={a11y().accessibilityDescription}
              accessibilityElementsHidden={a11y().accessibilityElementsHidden}
              onChange={({ value }) => {
                if (ctx.useTextFieldDrafts) {
                  ctx.readerState.setDraft(ctx.botId, ctx.itemKey, id, value);
                }
                ctx.controller.writeBinding(resolvedProps().value, value);
                ctx.bumpUi();
              }}
              onBlur={() => ctx.onInputBlur?.(id)}
              placeholder={String(unwrapResolved(resolvedProps().placeholder) ?? "Type note")}
              class="rounded border border-border px-2 py-1 text-sm text-foreground"
            />
            <Each of={errors()} key={(e, idx) => `${tid}:err:${idx}:${e}`}>
              {(e) => <Text class="text-xs text-foreground">{e()}</Text>}
            </Each>
            <Each of={hints()} key={(h, idx) => `${tid}:hint:${idx}:${h}`}>
              {(h) => <Text class="text-xs text-muted-foreground">{h()}</Text>}
            </Each>
          </View>
        </If>
      );
    }

    case "Image":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            role="image"
            accessibilityLabel={
              a11y().accessibilityLabel ??
              (typeof unwrapResolved(resolvedProps().description) === "string"
                ? String(unwrapResolved(resolvedProps().description))
                : undefined)
            }
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <Text class="text-xs text-foreground">{String(unwrapResolved(resolvedProps().url) ?? "")}</Text>
          </View>
        </If>
      );

    case "Video":
    case "AudioPlayer":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <Text class="text-xs text-foreground">{String(unwrapResolved(resolvedProps().url) ?? "")}</Text>
          </View>
        </If>
      );

    case "Icon":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            role="image"
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
          >
            <Text class="text-xs text-foreground">{String(unwrapResolved(resolvedProps().name) ?? "")}</Text>
          </View>
        </If>
      );

    case "Divider":
      return (
        <If when={visible()}>
          <View
            testID={tid}
            ref={refCb}
            accessibilityLabel={a11y().accessibilityLabel}
            accessibilityDescription={a11y().accessibilityDescription}
            accessibilityElementsHidden={a11y().accessibilityElementsHidden}
            class={unwrapResolved(resolvedProps().axis) === "vertical" ? "w-px h-6 bg-border" : "h-px w-full bg-border"}
          />
        </If>
      );

    case "UpgradeRequired":
      return (
        <If when={visible()}>
          <View testID={tid} ref={refCb} class="rounded border border-border bg-muted p-2">
            <Text class="text-xs font-semibold text-foreground">
              {String(unwrapResolved(resolvedProps().message) ?? "Update required to view this component")}
            </Text>
          </View>
        </If>
      );

    default:
      // Unknown child component takes no layout (ADR-068 D4).
      return <If when={false}><View /></If>;
  }
}

function NshNode(props: {
  ctx: NshAdapterContext;
  slot: () => NodeSlot | undefined;
  onTriggerActivate?: () => void;
}): JSX.Element {
  const { ctx, slot, onTriggerActivate } = props;
  const active = () => {
    ctx.uiTick();
    const current = slot();
    if (!current) return [];
    const node = ctx.getNode(current.path);
    if (!node) return [];
    // Unknown-type and cyclic nodes render nothing in NSH (occupiesLayout: false).
    if (node.state === "unknown-type" || node.state === "cyclic") return [];
    const typeTag = node.state === "pending" ? "pending" : node.type;
    return [{ key: `${node.componentId}:${typeTag}`, slot: current, node }];
  };

  return (
    <Each of={active()} key={(entry) => entry.key}>
      {(entry) => (
        <NshNodeBody
          ctx={ctx}
          slot={() => entry().slot}
          initialNode={entry().node}
          onTriggerActivate={onTriggerActivate}
        />
      )}
    </Each>
  );
}

export function A2uiNshSurface(props: {
  botId: string;
  itemKey: string;
  controller: NshSurfaceProvider;
  readerState: ReaderStateStore;
  domainRenderers: ReadonlyMap<string, DomainComponentRenderer>;
  revTick: () => number;
  useTextFieldDrafts?: boolean;
  onInputBlur?: (componentId: string) => void;
  diagnosticsRef?: { current: (() => NshAdapterDiagnostics) | null };
}): JSX.Element {
  const uiTick = signal(0);
  const bumpUi = () => uiTick.update((n) => n + 1);

  const openModals = new Set<string>();
  const refToId = new WeakMap<object, number>();
  let nextViewId = 1;
  const viewIdByIdentity = new Map<string, number>();

  const getTabIndex = (componentId: string) =>
    props.readerState.getTab(props.botId, props.itemKey, componentId);
  const setTabIndex = (componentId: string, index: number) => {
    props.readerState.setTab(props.botId, props.itemKey, componentId, index);
  };
  const isModalOpen = (componentId: string) => {
    uiTick();
    return openModals.has(componentId);
  };
  const setModalOpen = (componentId: string, open: boolean) => {
    if (open) openModals.add(componentId);
    else openModals.delete(componentId);
  };

  const readDiagnostics = (): NshAdapterDiagnostics => {
    const viewIdentities: Record<string, number> = {};
    const mountedNodes: Record<string, MountedAdapterNodeInfo> = {};
    const root = props.controller.rootNode;
    if (!root) return { viewIdentities, mountedNodes };
    const visit = (node: ComponentNode<ComponentApi>, nodePath: string, identity: string) => {
      if (node.state === "unknown-type" || node.state === "cyclic") return;
      const vid = viewIdByIdentity.get(identity) ?? null;
      if (vid !== null) {
        viewIdentities[nodePath] = vid;
        viewIdentities[node.componentId] = vid;
      }
      mountedNodes[nodePath] = {
        path: nodePath,
        renderKey: identity,
        componentId: node.componentId,
        type: node.type,
        state: node.state,
        testID: makeNodeTestID(props.itemKey, node),
        viewId: vid,
      };
      const kids = getDirectAdapterChildren(node, getTabIndex, (cid) => openModals.has(cid));
      const keys = siblingRenderKeys(kids);
      kids.forEach((child, idx) => visit(child, `${nodePath}/children/${idx}`, `${identity}/${keys[idx]!}`));
    };
    visit(root, ROOT_SLOT.path, ROOT_SLOT.identity);
    return { viewIdentities, mountedNodes };
  };

  if (props.diagnosticsRef) {
    props.diagnosticsRef.current = readDiagnostics;
  }

  const getNode = (nodePath: string) => {
    props.revTick();
    uiTick();
    return resolveNodeAtPath(props.controller.rootNode, nodePath, getTabIndex, isModalOpen);
  };

  const getFilters = () => {
    props.revTick();
    uiTick();
    return props.readerState.getFilterSelection(
      props.botId,
      props.itemKey,
      props.controller.components ?? [],
    );
  };

  const trackViewRef = (identity: string) => {
    return (ref: unknown) => {
      if (ref && typeof ref === "object") {
        let vid = refToId.get(ref);
        if (vid === undefined) {
          vid = nextViewId++;
          refToId.set(ref, vid);
        }
        viewIdByIdentity.set(identity, vid);
      }
    };
  };

  const ctx: NshAdapterContext = {
    botId: props.botId,
    itemKey: props.itemKey,
    controller: props.controller,
    readerState: props.readerState,
    domainRenderers: props.domainRenderers,
    getNode,
    getTabIndex,
    setTabIndex,
    isModalOpen,
    setModalOpen,
    getFilters,
    bumpUi,
    uiTick: () => {
      props.revTick();
      return uiTick();
    },
    useTextFieldDrafts: props.useTextFieldDrafts ?? true,
    onInputBlur: props.onInputBlur,
    trackViewRef,
  };

  const hasRoot = () => Boolean(getNode("root"));
  const upgradeMsg = () => {
    props.revTick();
    return props.controller.upgradeRequired ?? null;
  };

  return (
    <View testID={`surface-${props.itemKey}`}>
      <If when={Boolean(upgradeMsg())}>
        <Text testID={`upgrade-envelope-${props.itemKey}`} class="text-xs text-foreground">
          {`upgrade_required:${upgradeMsg()?.reason ?? ""}`}
        </Text>
      </If>
      <If when={!upgradeMsg() && hasRoot()}>
        <NshNode ctx={ctx} slot={() => ROOT_SLOT} />
      </If>
    </View>
  );
}
