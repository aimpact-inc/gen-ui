import type { JSX } from "nsh";

/** A component instance inside an A2UI v1.0 `createSurface.components` array. */
export interface ComponentInstance {
  readonly id: string;
  readonly component: string;
  readonly [prop: string]: unknown;
}

/** An A2UI v1.0 `createSurface` message carrying the full committed snapshot of one item. */
export interface CreateSurfaceMessage {
  readonly version: "1.0";
  readonly createSurface: {
    readonly surfaceId: string;
    readonly catalogId: string;
    readonly components: readonly ComponentInstance[];
    readonly dataModel?: Readonly<Record<string, unknown>>;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly sendDataModel?: boolean;
  };
}

/** Committed revision returned by an app's async Host reader. */
export interface SurfaceRead {
  readonly kind: "surface";
  readonly rev: number;
  readonly createSurface: CreateSurfaceMessage;
}

/** Upgrade-required result returned by an app's async Host reader. */
export interface UpgradeRequiredRead {
  readonly kind: "upgrade_required";
  readonly reason: string;
  readonly missingCatalogIds: readonly string[];
}

export type ReadResult = SurfaceRead | UpgradeRequiredRead;

/** An action accepted by the Host for an item (may change while `rev` stays unchanged). */
export interface AcceptedAction {
  readonly sourceComponentId: string;
  readonly name: string;
}

/** Independent projection of an item (`rev` + `acceptedActions`). */
export interface ItemProjection {
  readonly rev: number;
  readonly acceptedActions: readonly AcceptedAction[];
}

/** User action event emitted by `<GenUiSurface onAction={...} />`. */
export interface SurfaceActionEvent {
  readonly botId: string;
  readonly itemKey: string;
  readonly rev: number;
  readonly surfaceId: string;
  readonly name: string;
  readonly sourceComponentId: string;
  readonly context: Readonly<Record<string, unknown>>;
}

/** `Confirm` cancel emitted by `<GenUiSurface onDismiss={...} />`. */
export interface SurfaceDismissEvent {
  readonly botId: string;
  readonly itemKey: string;
  readonly rev: number;
  readonly surfaceId: string;
  readonly sourceComponentId: string;
}

/** Block retry request emitted by `<GenUiSurface onRetry={...} />`. */
export interface SurfaceRetryEvent {
  readonly botId: string;
  readonly itemKey: string;
  readonly surfaceId: string;
  readonly componentId: string;
}

/** External link press emitted by `<GenUiSurface onOpenLink={...} />`. */
export interface SurfaceOpenLinkEvent {
  readonly surfaceId: string;
  readonly componentId: string;
  readonly url: string;
}

export type DiagnosticKind =
  | "a2ui_error"
  | "unknown_component"
  | "cyclic_reference"
  | "write_blocked"
  | "text_markup";

/** Diagnostic emitted by `<GenUiSurface onDiagnostic={...} />`. */
export interface SurfaceDiagnosticEvent {
  readonly kind: DiagnosticKind;
  readonly surfaceId?: string;
  readonly componentId?: string;
  readonly code?: string;
  readonly message?: string;
  readonly path?: string;
  readonly prop?: string;
  readonly offset?: number;
  readonly componentType?: string;
}

/** The header of one `Narrative` or `Callout`, in place of the shared `aiInterpretation`. An empty label keeps the shared one. */
export interface NarrativeLabel {
  readonly componentId: string;
  readonly label: string;
}

/** Localized strings displayed by gen-ui on its own behalf. */
export interface StandardStrings {
  readonly noValue?: string;
  readonly aiInterpretation?: string;
  readonly dataAsOfTemplate?: string;
  readonly status?: {
    readonly ready?: string;
    readonly partial?: string;
    readonly empty?: string;
    readonly degraded?: string;
    readonly failed?: string;
  };
  readonly blockFailed?: string;
  readonly blockDegraded?: string;
  readonly retry?: string;
  readonly cancel?: string;
  readonly upgradeRequired?: string;
}

/** Host-bound block status values (`ready`, `partial`, `empty`, `degraded`, `failed`). */
export type BlockStatus = "ready" | "partial" | "empty" | "degraded" | "failed";

/**
 * Input shape accepted by `<GenUiSurface>`, `<DataAsOf>`, and `<UpgradeNotice>` for localized strings.
 *
 * Accepts both the native `dataAsOfTemplate` (`"Data as of {asOf}"`) and the callback form
 * `dataAsOf: (asOf: string) => string`.
 */
export interface StandardStringsInput extends StandardStrings {
  readonly dataAsOf?: (asOf: string) => string;
}

const AS_OF_PLACEHOLDER = "{asOf}";

/**
 * Normalizes `StandardStringsInput` into an FFI-safe `StandardStrings` object for Rust:
 * strips any `dataAsOf` callback and derives `dataAsOfTemplate` when `dataAsOf("{asOf}")`
 * preserves the `"{asOf}"` placeholder.
 */
export function normalizeStandardStrings(strings?: StandardStringsInput): StandardStrings | undefined {
  if (strings === undefined) return undefined;
  const { dataAsOf, ...rest } = strings;
  if (rest.dataAsOfTemplate !== undefined) {
    return rest;
  }
  if (typeof dataAsOf === "function") {
    const probe = dataAsOf(AS_OF_PLACEHOLDER);
    if (probe.includes(AS_OF_PLACEHOLDER)) {
      return { ...rest, dataAsOfTemplate: probe };
    }
  }
  return rest;
}

/** Optional design-recipe override hook (standalone-installable, aligns with nsh-design D0–D2). */
export interface DesignRecipe {
  readonly cardClass?: string;
  readonly cardStyle?: Record<string, unknown>;
  readonly badgeClass?: string;
  readonly badgeStyle?: Record<string, unknown>;
  readonly buttonPrimaryClass?: string;
  readonly buttonPrimaryStyle?: Record<string, unknown>;
  readonly buttonSecondaryClass?: string;
  readonly buttonSecondaryStyle?: Record<string, unknown>;
  readonly inputClass?: string;
  readonly inputStyle?: Record<string, unknown>;
  readonly calloutClass?: string;
  readonly calloutStyle?: Record<string, unknown>;
  readonly progressTrackClass?: string;
  readonly progressIndicatorClass?: string;
  readonly formClass?: string;
  readonly formStyle?: Record<string, unknown>;
  readonly radius?: number;
}

/** Resolved `@accessibility` attributes delivered to TSX leaf components. */
export interface LeafAccessibility {
  readonly label?: string;
  readonly description?: string;
  readonly liveRegion?: string;
  readonly hidden?: boolean;
}

/** Raw payload delivered across NSH `Renderer<LeafRenderProps>` from Rust `<GenUiSurface>`. */
export interface LeafRenderProps {
  readonly surfaceHandleId: string;
  readonly catalogId: string;
  readonly componentType: string;
  readonly componentId: string;
  readonly testId: string;
  readonly surfaceId: string;
  readonly itemKey: string;
  readonly dataPath: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly accessibility: LeafAccessibility;
}

/** Payload delivered across NSH `Renderer<ComponentFallbackProps>` when a component fails. */
export interface ComponentFallbackProps {
  readonly catalogId: string;
  readonly componentType: string;
  readonly componentId: string;
  readonly testId: string;
  readonly surfaceId: string;
  readonly error: string;
  readonly props: Readonly<Record<string, unknown>>;
}

/** Payload passed to `upgradeRequired` prop / `renderUpgradeRequired` slot. */
export interface UpgradeRequiredInfo {
  readonly missingCatalogId?: string;
  readonly missingComponent?: string;
  readonly reason?: string;
}

/** Payload passed to `renderBlockStatus` slot. */
export interface BlockStatusInfo {
  readonly surfaceHandleId: string;
  readonly componentId: string;
  readonly status: string;
}

/** Minimal catalog definition document (`catalog.json`). */
export interface CatalogDefinition {
  readonly catalogId: string;
  readonly protocolVersion?: string;
  readonly components?: Readonly<Record<string, unknown>>;
  readonly functions?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

/** Context passed to a TSX leaf component registered in `HybridCatalogRegistry`. */
export interface TsxLeafComponentContext {
  /** Resolved props snapshot evaluated by Rust `gen-ui-core::expressions`. */
  readonly props: Readonly<Record<string, unknown>>;
  readonly componentId: string;
  readonly componentType: string;
  readonly testID: string;
  readonly surfaceId: string;
  readonly itemKey: string;
  readonly catalogId: string;
  readonly dataPath: string;
  readonly accessibility: LeafAccessibility;
  /** Writes a `/ui` path on the surface Data Model (enforces `profile` and persists `/ui` draft). */
  write(path: string, value: unknown): void;
  /** Dispatches an action event through `<GenUiSurface onAction={...} />`. */
  dispatch(name: string, context?: Readonly<Record<string, unknown>>): void;
  /** Activates the component-level error fallback slot (`renderFallback`) for this component. */
  reportError(message: string): void;
}

/** A TSX leaf component renderer (v1 hybrid boundary: leaf components only). */
export type TsxLeafRenderer = (ctx: TsxLeafComponentContext) => JSX.Element;

/** Canonical `AdmissionPolicy` profile names accepted by `gen-ui-core`. */
export type PolicyProfileName = "default_a2ui" | "excelrs_strict" | "host_bound_genui";

/** A third-party TSX leaf catalog (for example `nsh-dev-ui`'s `CodeSample`). */
export interface TsxLeafCatalogImplementation {
  readonly definition: CatalogDefinition;
  readonly components: Readonly<Record<string, TsxLeafRenderer>>;
}
