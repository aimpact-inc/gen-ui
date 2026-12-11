import type { FilterSelection, FilterSpec } from "../../core/select/index.ts";
import {
  ADMISSION_ERROR_CODES,
  type AdmissionErrorCode,
  type ComponentInstance,
  type RegisteredCatalog,
  type ValidationConfig,
} from "../admission/index.ts";
import {
  PRESENTATION_ERROR_CODES,
  type Presentation,
  type PresentationErrorCode,
  type PresentationPolicy,
  type TurnQuotaTracker,
} from "../presentation/index.ts";
import type {
  AdmittedBindingRecord,
  BindingResolver,
  CatalogPolicy,
  CheckTextHook,
  HostBoundIdentity,
  SnapshotProjectionResult,
  SnapshotValidator,
} from "../profile/index.ts";
import type { BlockStatus } from "../upgrade/index.ts";

export type { BlockStatus, FilterSelection, FilterSpec, Presentation };

export const REPORT_SPECIFIC_ERROR_CODES = [
  "citation_invalid",
  "evidence_unsupported",
  "stale_base_rev",
  "filter_invalid",
  "filter_empty_container",
  "no_ready_block",
] as const;

export const REPORT_ERROR_CODES = [
  ...ADMISSION_ERROR_CODES,
  ...PRESENTATION_ERROR_CODES,
  ...REPORT_SPECIFIC_ERROR_CODES,
] as const;

export type ReportErrorCode =
  | AdmissionErrorCode
  | PresentationErrorCode
  | (typeof REPORT_SPECIFIC_ERROR_CODES)[number];

export interface ReportError {
  readonly code: ReportErrorCode;
  readonly pointer: string;
  readonly message: string;
}

export const RETRY_ERROR_CODES = [
  "unknown_block",
  "attempt_limit",
  "block_ready",
  "binding_unavailable",
  "block_replaced",
  "source_untrusted",
  "snapshot_invalid",
  "limit_exceeded",
] as const;

export type RetryErrorCode = (typeof RETRY_ERROR_CODES)[number];

/** How an evidence number is expressed (percent `12.3` vs ratio `0.123` vs plain magnitude). */
export type EvidenceUnit = "plain" | "percent" | "ratio";

export interface EvidenceNumber {
  readonly value: number;
  readonly unit: EvidenceUnit;
}

/**
 * Domain-supplied Host-bound component adapter (ADR-068 D5): closed snapshot validator,
 * block status derivation, and pinned evidence extractor.
 */
export interface DomainComponentAdapter {
  readonly validateSnapshot: SnapshotValidator;
  readonly deriveStatus: (
    snapshot: unknown,
    context: { readonly componentId: string; readonly bindingName: string },
  ) => BlockStatus;
  readonly extractEvidence: (snapshot: unknown) => readonly EvidenceNumber[];
}

export interface BlockAttemptRecord {
  readonly attemptId: string;
  readonly status: BlockStatus;
  readonly digest?: string;
  readonly failureCode?: string;
}

/**
 * Committed Host-bound binding record, keyed by `bindingName` (ADR-068 D3.7).
 * Holds pinned `snapshotRoot`, canonical `digest`, attempt history, derived `status`,
 * and pinned `evidence`.
 */
export interface ReportBindingRecord extends AdmittedBindingRecord {
  readonly status: BlockStatus;
  readonly attempts: readonly BlockAttemptRecord[];
  readonly evidence: readonly EvidenceNumber[];
}

/** One mounted, citable, ready block contributing pinned evidence to a text check scope. */
export interface PinnedEvidenceBlock {
  readonly componentId: string;
  readonly bindingName: string;
  readonly componentType: string;
  readonly catalogId: string;
  readonly sourceId: string;
  readonly snapshotRoot: unknown;
  readonly digest: string;
  readonly evidence: readonly EvidenceNumber[];
}

/** Scope passed to the configured narrative/text number comparator hook. */
export interface NumberCheckScope {
  readonly text: string;
  readonly pointer: string;
  readonly componentId: string;
  readonly componentType: string;
  readonly presentation: Presentation;
  /**
   * - `"own_binding"`: model-written text on a Host-bound component (both `card` and `report`).
   * - `"cited"`: model-written text on a `Narrative` or `Callout` in `report` presentation.
   * - `"uncited"`: model-written text on any other non-Host-bound component in `report` presentation.
   */
  readonly scope: "own_binding" | "cited" | "uncited";
  /** True for cited prose and own-binding text; false for uncited titles, headings, and labels. */
  readonly cited: boolean;
  /** Flattened pinned evidence numbers from `sourceBlocks`. */
  readonly evidence: readonly EvidenceNumber[];
  /** Mounted, ready pinned blocks contributing to this scope. */
  readonly sourceBlocks: readonly PinnedEvidenceBlock[];
}

export type NumberCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly token: string; readonly reason: string };

/** App-configurable hook checking numeric tokens in model-written text against pinned evidence. */
export type NumberCheckHook = (scope: NumberCheckScope) => NumberCheckResult;

export interface PriorReportSurfaceState {
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, ReportBindingRecord>;
  readonly hostBoundIdentities: ReadonlyMap<string, HostBoundIdentity>;
  readonly retiredHostBoundIds: ReadonlySet<string>;
}

/** Result of `ReportAdmitOptions.projectEvidence`. */
export type EvidenceProjectionResult =
  | { readonly ok: true; readonly value: readonly EvidenceNumber[] }
  | { readonly ok: false; readonly error: string };

export interface ReportAdmitOptions {
  readonly defaultCatalogId: string;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly adapters: ReadonlyMap<string, DomainComponentAdapter>;
  readonly policy: PresentationPolicy;
  readonly profileEnabled?: boolean;
  readonly catalogPolicy?: CatalogPolicy;
  readonly resolver?: BindingResolver;
  readonly trustedSources?: ReadonlySet<string>;
  /** Forwarded to profile admission; see `AdmitOptions.projectSnapshot`. */
  readonly projectSnapshot?: (snapshotRoot: unknown) => SnapshotProjectionResult;
  /**
   * Maps the evidence extracted for a new ready binding to the rows admission checks numbers
   * against and stores, or rejects the binding (`snapshot_invalid`). Omitted: a copy of the rows.
   */
  readonly projectEvidence?: (evidence: readonly EvidenceNumber[]) => EvidenceProjectionResult;
  readonly checkText?: CheckTextHook;
  /** Optional custom number comparator hook; defaults to the generic comparator. */
  readonly numberComparator?: NumberCheckHook;
  readonly prior?: PriorReportSurfaceState;
  readonly validationConfig?: ValidationConfig;
  readonly turnQuota?: TurnQuotaTracker;
  readonly quotaMode?: "create" | "edit";
}

export interface ReportAdmitSuccess {
  readonly ok: true;
  readonly components: readonly ComponentInstance[];
  readonly bindings: Map<string, ReportBindingRecord>;
  readonly hostBoundByComponentId: Map<string, HostBoundIdentity>;
  readonly statusByComponentId: Record<string, BlockStatus>;
  readonly newBindingCount: number;
}

export type ReportAdmitResult =
  | ReportAdmitSuccess
  | { readonly ok: false; readonly errors: ReportError[] };

export interface HostItemConfig
  extends Omit<
    ReportAdmitOptions,
    "prior" | "turnQuota" | "quotaMode" | "projectSnapshot" | "projectEvidence"
  > {
  readonly itemId: string;
  readonly standardCatalogId?: string;
}

/**
 * JSON-serializable committed state of a `HostSurfaceItem` (ADR-068 D7): the app persists it and
 * rebuilds the item with `HostSurfaceItem.restore`. In-flight edit and retry state is not recorded.
 */
export interface HostItemRecord {
  readonly recordVersion: 1;
  readonly itemId: string;
  readonly presentation: Presentation;
  readonly defaultCatalogId: string;
  readonly rev: number;
  readonly editsUsed: number;
  readonly turnsOpened: number;
  readonly modelCalls: number;
  readonly components: readonly ComponentInstance[];
  readonly bindings: Readonly<Record<string, ReportBindingRecord>>;
  readonly hostBoundByComponentId: Readonly<Record<string, HostBoundIdentity>>;
  /** Sorted ascending by UTF-16 code units. */
  readonly retiredHostBoundIds: readonly string[];
  readonly statusByComponentId: Readonly<Record<string, BlockStatus>>;
  readonly uiInitial: Readonly<Record<string, unknown>>;
}

export type EditResult =
  | { readonly ok: true; readonly rev: number; readonly editsUsed: number }
  | {
      readonly ok: false;
      readonly code: ReportErrorCode;
      readonly currentRev: number;
      readonly errors: readonly ReportError[];
    };

export interface RerunBlockContext {
  readonly componentId: string;
  readonly component: string;
  readonly catalogId: string;
  readonly bindingName: string;
}

/** Result returned by an application's single-block `rerun` handler. */
export type RerunResult =
  | { readonly kind: "snapshot"; readonly snapshotRoot: unknown; readonly sourceId: string }
  | { readonly kind: "failed"; readonly failureCode: string }
  | { readonly kind: "unavailable"; readonly reason?: string };

export type RerunHandler = (
  block: RerunBlockContext,
  attemptId: string,
) => Promise<RerunResult> | RerunResult;

export type RetryResult =
  | {
      readonly ok: true;
      readonly rev: number;
      readonly attemptId: string;
      readonly status: BlockStatus;
    }
  | {
      readonly ok: false;
      /** A `ReportErrorCode` when the candidate revision fails the committed-state re-admission. */
      readonly code: RetryErrorCode | ReportErrorCode;
      readonly currentRev: number;
      readonly message: string;
    };

/** Compact summary envelope (`<= 2 KiB`) for transcript/list projections (ADR-068 D2). */
export interface SurfaceSummaryEnvelope {
  readonly itemId: string;
  readonly presentation: Presentation;
  readonly rev: number;
  readonly digest: string;
  readonly blockCount: number;
  readonly readyBlockCount: number;
  readonly degradedBlockCount: number;
  readonly asOf: string | null;
}
