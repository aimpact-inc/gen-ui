import type { JSX } from "nsh";
import type { TextFormat } from "../core/text/index.ts";
import type { ComponentNode } from "./core/types.ts";
import type { AcceptedAction, BlockStatus, ComponentInstance, RendererDiagnostic, WriteResult } from "./types.ts";

/** Canonical A2UI v1.0 `@accessibility` attributes as native NSH accessibility props. */
export interface NativeAccessibility {
  readonly accessibilityLabel?: string;
  readonly accessibilityDescription?: string;
  readonly accessibilityLiveRegion?: "none" | "polite" | "assertive";
  readonly accessibilityElementsHidden?: boolean;
}

/**
 * What the renderer hands a catalog's component implementation for one resolved node.
 * Every accessor is reactive: it re-reads the node of the current revision.
 */
export interface ComponentContext {
  readonly botId: string;
  readonly itemKey: string;
  readonly surfaceId: () => string;
  readonly componentId: string;
  readonly type: string;
  /** Test and automation id of this node (`a2ui-<itemKey>-<componentId>[-<dataPath>]`). */
  readonly testID: string;
  /** The resolved node of the current revision. */
  node(): ComponentNode;
  /**
   * Resolved props with binding values unwrapped. Child props hold `ComponentNode`s,
   * action props hold the bound action closure.
   */
  props(): Readonly<Record<string, unknown>>;
  /** Props as received in `createSurface`, before resolution. */
  instance(): ComponentInstance | undefined;
  /** Writes `value` through the two-way binding in `prop`; Host-owned paths are read-only with the profile on. */
  write(prop: string, value: unknown): WriteResult;
  /** Runs the action bound in `prop` (default `action`) as a user-activated dispatch. */
  dispatch(prop?: string): void;
  /** Renders `nodes` as this node's children, each kept by its identity among its siblings across revisions. */
  children(nodes: () => readonly ComponentNode[]): JSX.Element;
  /** This component's reader state, kept outside the surface under `(botId, itemKey, componentId)`. */
  readerValue(): unknown;
  setReaderValue(value: unknown): void;
  accessibility(): NativeAccessibility;
  /** Ref callback that records the native view for diagnostics; pass it to the outer view. */
  ref(view: unknown): void;
  /** The text format the catalog declares for `prop`. */
  textFormat(prop: string): TextFormat;
  /** The Host-written status of this block, if the Host wrote one. */
  blockStatus(): BlockStatus | undefined;
  /** Asks the Host to retry this block. */
  retry(): void;
  /** Actions the Host has accepted from this component. */
  acceptedActions(): readonly AcceptedAction[];
  /** Reports to the renderer's diagnostics sink. */
  diagnostic(diagnostic: RendererDiagnostic): void;
}

export interface ComponentImplementation {
  readonly render: (ctx: ComponentContext) => JSX.Element;
  /**
   * Revalidates this component's reader state against the component of a newly mounted revision:
   * return the value to keep, or `undefined` to reset it.
   */
  readonly revalidateReaderState?: (value: unknown, component: ComponentInstance) => unknown;
}
