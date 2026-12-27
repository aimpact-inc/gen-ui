import type { JSX } from "nsh";
import {
  GenUiSurface as NativeGenUiSurface,
  type ReaderStateStore,
} from "nsh-gen-ui/native";
import type { HybridCatalogRegistry } from "./catalog.tsx";
import {
  normalizeStandardStrings,
  type BlockStatusInfo,
  type ComponentFallbackProps,
  type CreateSurfaceMessage,
  type DesignRecipe,
  type ItemProjection,
  type LeafRenderProps,
  type NarrativeLabel,
  type StandardStringsInput,
  type SurfaceActionEvent,
  type SurfaceDiagnosticEvent,
  type SurfaceDismissEvent,
  type SurfaceOpenLinkEvent,
  type SurfaceRetryEvent,
  type UpgradeRequiredInfo,
} from "./types.ts";

export interface GenUiSurfaceProps {
  readonly botId?: string;
  readonly itemKey?: string;
  /** Committed A2UI v1.0 `createSurface` snapshot (pure data-in). */
  readonly surface?: CreateSurfaceMessage | Readonly<Record<string, unknown>> | null;
  /**
   * Header of each addressed `Narrative` or `Callout`. The app derives it from facts it owns, such
   * as what the passage cites; the others keep `strings.aiInterpretation`.
   */
  readonly narrativeLabels?: readonly NarrativeLabel[];
  /** Independent item projection (`rev` + `acceptedActions`). */
  readonly projection?: ItemProjection | null;
  /**
   * When `false`, actions are refused and the `Form` submit and `Confirm` confirm buttons are
   * disabled. Inputs and `Confirm` cancel stay enabled; drafts survive the toggle. Default `true`.
   */
  readonly actionsEnabled?: boolean;
  /** External `ReaderStateStore` instance (survives unmount/remount across `List` virtualization). */
  readonly readerState?: ReaderStateStore | null;
  /** Raw opaque store ID override (used when caller already holds `store.id()`). */
  readonly readerStateId?: string;
  /** Hybrid catalog registry (standard Rust catalog + optional TSX leaf catalogs). */
  readonly catalogRegistry?: HybridCatalogRegistry | null;
  /** Raw opaque catalog registry ID override. */
  readonly catalogRegistryId?: string;
  /** When `true` (default), `/bindings` and `/status` are read-only for reader writes. */
  readonly profile?: boolean;
  /** Localized strings displayed by gen-ui on its own behalf. */
  readonly strings?: StandardStringsInput;
  /** Optional host-owned Tailwind classes for `Card` surfaces (`gen-ui#58`). */
  readonly cardClass?: string;
  /** Optional host-owned inline `Style` override for `Card` surfaces. */
  readonly cardStyle?: Record<string, unknown>;
  /** Optional design-recipe overrides (`nsh-design#11` D0–D2 convergence hook). */
  readonly designRecipe?: DesignRecipe;
  /** Optional root surface style override. */
  readonly surfaceStyle?: Record<string, unknown>;
  /** Optional item-level `UpgradeRequired` info rendered in place of `surface`. */
  readonly upgradeRequired?: UpgradeRequiredInfo | null;
  /** Explicit TSX leaf renderer override (defaults to `catalogRegistry.renderLeaf`). */
  readonly renderLeaf?: (payload: LeafRenderProps) => JSX.Element;
  /** Component-level error fallback slot (for example `byok-sdk`'s `DataView` fallback). */
  readonly renderFallback?: (payload: ComponentFallbackProps) => JSX.Element;
  /** Optional custom item-level `UpgradeRequired` slot. */
  readonly renderUpgradeRequired?: (info: UpgradeRequiredInfo) => JSX.Element;
  /** Optional custom Host-bound block status chrome override. */
  readonly renderBlockStatus?: (info: BlockStatusInfo) => JSX.Element;
  /** Pure output event: user action from `Form`, `Confirm`, or TSX leaf. */
  readonly onAction?: (event: SurfaceActionEvent) => void;
  /** Pure output event: retry request for a failed Host-bound block. */
  readonly onRetry?: (event: SurfaceRetryEvent) => void;
  /** Pure output event: renderer diagnostic (never sent to the model). */
  readonly onDiagnostic?: (event: SurfaceDiagnosticEvent) => void;
  /** Pure output event: external link activation (host enforces its URL allow-list). */
  readonly onOpenLink?: (event: SurfaceOpenLinkEvent) => void;
  /** Pure output event: the reader cancelled a `Confirm` (nothing is sent as an action). */
  readonly onDismiss?: (event: SurfaceDismissEvent) => void;
}

/**
 * Ergonomic thin TSX wrapper over native Rust `<GenUiSurface>` (`nsh-gen-ui/native`).
 *
 * Bridges `ReaderStateStore` (`readerState` -> opaque `readerStateId`) and
 * `HybridCatalogRegistry` (`catalogRegistry` -> `catalogRegistryId` + `renderLeaf`)
 * while keeping the Rust boundary strictly pure data-in / events-out.
 */
export function GenUiSurface(props: GenUiSurfaceProps): JSX.Element {
  const readerStateId = () => props.readerStateId ?? props.readerState?.id();
  const catalogRegistryId = () => props.catalogRegistryId ?? props.catalogRegistry?.id();
  const renderLeaf = props.renderLeaf ?? (props.catalogRegistry ? (payload: LeafRenderProps) => props.catalogRegistry!.renderLeaf(payload) : undefined);

  return (
    <NativeGenUiSurface
      botId={props.botId ?? "default"}
      itemKey={props.itemKey ?? "item"}
      surface={props.surface ?? undefined}
      narrativeLabels={[...(props.narrativeLabels ?? [])]}
      projection={
        props.projection
          ? {
              rev: props.projection.rev,
              acceptedActions: [...props.projection.acceptedActions],
            }
          : undefined
      }
      actionsEnabled={props.actionsEnabled ?? true}
      readerStateId={readerStateId()}
      catalogRegistryId={catalogRegistryId()}
      profile={props.profile ?? true}
      strings={normalizeStandardStrings(props.strings) as never}
      cardClass={props.cardClass}
      cardStyle={props.cardStyle as never}
      designRecipe={props.designRecipe as never}
      surfaceStyle={props.surfaceStyle as never}
      upgradeRequired={props.upgradeRequired ?? undefined}
      renderLeaf={renderLeaf as never}
      renderFallback={props.renderFallback as never}
      renderUpgradeRequired={props.renderUpgradeRequired as never}
      renderBlockStatus={props.renderBlockStatus as never}
      onAction={props.onAction ? (ev) => props.onAction?.(ev.value as SurfaceActionEvent) : undefined}
      onRetry={props.onRetry ? (ev) => props.onRetry?.(ev.value) : undefined}
      onDiagnostic={
        props.onDiagnostic ? (ev) => props.onDiagnostic?.(ev.value as SurfaceDiagnosticEvent) : undefined
      }
      onOpenLink={props.onOpenLink ? (ev) => props.onOpenLink?.(ev.value) : undefined}
      onDismiss={props.onDismiss ? (ev) => props.onDismiss?.(ev.value) : undefined}
    />
  );
}
