import type { Presentation } from "../profile/index.ts";

export type { Presentation };

/**
 * Host-bound classification derived strictly from the catalog's D3.1
 * `metadata.extensions.com_aimpact_genui.hostBound` declaration (ADR-068 D5).
 * Replaces hand-written component kind tables.
 */
export type ComponentKindClass = "host_bound" | "model_filled";

/**
 * Non-Host-bound component roles permitted in `report` presentation (ADR-068 D3.6).
 * Entries may be unqualified component names (e.g. `"Narrative"`) or qualified
 * `${catalogId}#${componentName}` keys.
 */
export interface ReportRoleSets {
  readonly layout: ReadonlySet<string>;
  readonly narrative: ReadonlySet<string>;
  readonly callout: ReadonlySet<string>;
  readonly filter: ReadonlySet<string>;
}

/**
 * Per-presentation limits and quotas configured by the application (ADR-068 D2, D3.6, D6).
 * Every numeric bound is optional; omitted fields impose no extra limit beyond A2UI v1.0.
 */
export interface PresentationLimits {
  /** Maximum total components per surface. */
  readonly maxComponents?: number;
  /** Maximum Host-bound components (blocks) per surface. */
  readonly maxHostBoundBlocks?: number;
  /** Maximum newly resolved bindings per Turn for this presentation. */
  readonly maxNewBindingsPerTurn?: number;
  /** Maximum serialized UTF-8 payload size in bytes. */
  readonly maxPayloadBytes?: number;
  /** Maximum component tree depth from `root` (bounded above by A2UI's global depth limit). */
  readonly maxDepth?: number;
  /** Maximum `FilterBar` components per surface. */
  readonly maxFilters?: number;
  /** Maximum options per `FilterBar`. */
  readonly maxFilterOptions?: number;
  /** Maximum committed items of this presentation per Turn. */
  readonly maxItemsPerTurn?: number;
  /** Maximum committed edits per Turn for this presentation. */
  readonly maxEditsPerTurn?: number;
  /** Maximum committed edits across an item's lifetime. */
  readonly maxEditsPerItem?: number;
  /**
   * Maximum revision number for model edits on one item.
   * Never blocks Host-driven single-block retry (ADR-062 D5).
   */
  readonly maxRevsPerItem?: number;
  /** Maximum attempts per Host-bound block (initial attempt plus retries). */
  readonly maxAttemptsPerBlock?: number;
  /** When true in `report` presentation, at least one mounted Host-bound block must be `ready`. */
  readonly requireReadyBlock?: boolean;
}

/**
 * Application-configured policy for one presentation (`card` or `report`).
 */
export interface PresentationPolicy {
  readonly presentation: Presentation;
  readonly limits: PresentationLimits;
  /**
   * Optional app-configured component allow-list (`ComponentName` or `${catalogId}#${ComponentName}`).
   * - For `card`: when omitted, all registered components are allowed; when provided, only listed
   *   components are allowed.
   * - For `report`: D3.6 always restricts non-Host-bound components to layout, narrative, callout,
   *   and filter roles; `allowedComponents` can only narrow within that set (and/or restrict which
   *   Host-bound components may appear in reports).
   */
  readonly allowedComponents?: ReadonlySet<string>;
  /**
   * Optional overrides for the standard report role component names (layout, narrative, callout,
   * filter). Used when `presentation === "report"`.
   */
  readonly reportRoles?: Partial<ReportRoleSets>;
}

/** Separate configuration for `card` and `report` presentations (ADR-068 D2). */
export interface PresentationsConfig {
  readonly card: PresentationPolicy;
  readonly report: PresentationPolicy;
}

export const PRESENTATION_ERROR_CODES = [
  "presentation_disallowed",
  "limit_exceeded",
  "quota_exceeded",
] as const;

export type PresentationErrorCode = (typeof PRESENTATION_ERROR_CODES)[number];

export interface PresentationError {
  readonly code: PresentationErrorCode;
  readonly pointer: string;
  readonly message: string;
}

export interface PresentationTurnUsage {
  readonly itemsCreated: number;
  readonly editsCommitted: number;
  readonly newBindingsResolved: number;
}
