import {
  admitModelSubmission,
  snapshotDigest,
  type AdmitOptions,
  type ModelSubmission,
  type PriorSurfaceState,
} from "./admission.ts";
import type {
  A2uiCreateSurfaceMessage,
  AdmissionError,
  AdmittedBindingRecord,
  BlockStatus,
  ComponentInstance,
  Presentation,
  RendererReadEnvelope,
  ResolvedBindingPayload,
} from "./types.ts";

export interface HostItemConfig extends Omit<AdmitOptions, "prior"> {
  readonly itemId: string;
  readonly maxAttempts?: number;
  readonly maxEdits?: number;
  readonly standardCatalogId?: string;
}

export interface HostItemSnapshot {
  readonly itemId: string;
  readonly presentation: Presentation;
  readonly defaultCatalogId: string;
  readonly rev: number;
  readonly editsUsed: number;
  readonly turnsOpened: number;
  readonly modelCalls: number;
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, AdmittedBindingRecord>;
  readonly hostBoundByComponentId: ReadonlyMap<
    string,
    { readonly component: string; readonly catalogId: string; readonly bindingName: string }
  >;
  readonly retiredHostBoundIds: ReadonlySet<string>;
  readonly statusByComponentId: Readonly<Record<string, BlockStatus>>;
}

export type EditResult =
  | { readonly ok: true; readonly rev: number; readonly editsUsed: number }
  | { readonly ok: false; readonly code: AdmissionError["code"]; readonly currentRev: number; readonly errors: readonly AdmissionError[] };

export type RerunResult = ResolvedBindingPayload | null;

export type RerunHandler = (
  block: {
    readonly componentId: string;
    readonly component: string;
    readonly catalogId: string;
    readonly bindingName: string;
  },
  attemptId: string,
) => Promise<RerunResult> | RerunResult;

export type RetryResult =
  | { readonly ok: true; readonly rev: number; readonly attemptId: string; readonly status: BlockStatus }
  | {
      readonly ok: false;
      readonly code: "unknown_block" | "attempt_limit" | "binding_unavailable" | "block_replaced" | "source_untrusted" | "snapshot_invalid";
      readonly currentRev: number;
      readonly message: string;
    };

const LAYOUT_COMPONENTS = new Set(["Column", "Row", "Card", "Tabs", "List"]);

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * In-memory S0 Host item state machine proving ADR-068 D2, D3, D4, D6, and D8 report gates:
 * - all-or-nothing create & edit with `baseRev` concurrency and quota charged only on commit
 * - Host-owned single-block retry without opening a Turn, calling a model, or touching siblings
 * - `binding_unavailable`, attempt cap, stale `baseRev`, and block deleted/replaced during retry
 * - unknown item / unknown layout -> envelope `upgrade_required`; unknown single domain block -> in-place `UpgradeRequired`
 */
export class HostSurfaceItem {
  readonly #config: HostItemConfig;
  readonly #maxAttempts: number;
  readonly #maxEdits: number;
  readonly #standardCatalogId: string;

  #rev = 0;
  #editsUsed = 0;
  #turnsOpened = 0;
  #modelCalls = 0;
  #components: ComponentInstance[] = [];
  #bindings = new Map<string, AdmittedBindingRecord>();
  #hostBoundByComponentId = new Map<string, { component: string; catalogId: string; bindingName: string }>();
  #retiredHostBoundIds = new Set<string>();
  #statusByComponentId: Record<string, BlockStatus> = {};
  #uiInitial: Record<string, unknown> = {};
  readonly #inFlightRetries = new Map<string, Promise<RetryResult>>();

  private constructor(config: HostItemConfig) {
    this.#config = config;
    this.#maxAttempts = config.maxAttempts ?? 3;
    this.#maxEdits = config.maxEdits ?? 10;
    this.#standardCatalogId = config.standardCatalogId ?? "aimpact-inc/gen-ui/standard/v1";
  }

  static create(
    config: HostItemConfig,
    submission: unknown,
    uiInitial: Record<string, unknown> = {},
  ): { ok: true; item: HostSurfaceItem } | { ok: false; errors: AdmissionError[] } {
    const admitted = admitModelSubmission(submission, config);
    if (!admitted.ok) return admitted;

    const item = new HostSurfaceItem(config);
    item.#rev = 1;
    item.#turnsOpened = 1;
    item.#modelCalls = 1;
    item.#components = cloneJson([...admitted.components]);
    item.#bindings = new Map(admitted.bindings);
    item.#hostBoundByComponentId = new Map(admitted.hostBoundByComponentId);
    item.#statusByComponentId = { ...admitted.statusByComponentId };
    item.#uiInitial = cloneJson(uiInitial);
    return { ok: true, item };
  }

  snapshot(): HostItemSnapshot {
    return {
      itemId: this.#config.itemId,
      presentation: this.#config.presentation,
      defaultCatalogId: this.#config.defaultCatalogId,
      rev: this.#rev,
      editsUsed: this.#editsUsed,
      turnsOpened: this.#turnsOpened,
      modelCalls: this.#modelCalls,
      components: cloneJson(this.#components),
      bindings: new Map(this.#bindings),
      hostBoundByComponentId: new Map(this.#hostBoundByComponentId),
      retiredHostBoundIds: new Set(this.#retiredHostBoundIds),
      statusByComponentId: { ...this.#statusByComponentId },
    };
  }

  /**
   * Edits the surface against `baseRev`. All-or-nothing: any rejection changes no content,
   * bindings, rev, or edit quota (ADR-068 D8, ADR-062 D3–D5).
   */
  edit(params: { readonly baseRev: number; readonly submission: unknown }): EditResult {
    if (params.baseRev !== this.#rev) {
      return {
        ok: false,
        code: "stale_base_rev",
        currentRev: this.#rev,
        errors: [
          {
            code: "stale_base_rev",
            pointer: "/baseRev",
            message: `Stale baseRev ${params.baseRev}; current rev is ${this.#rev}`,
          },
        ],
      };
    }

    if (this.#editsUsed >= this.#maxEdits) {
      return {
        ok: false,
        code: "attempt_limit",
        currentRev: this.#rev,
        errors: [
          {
            code: "attempt_limit",
            pointer: "",
            message: `Edit quota (${this.#maxEdits}) exhausted`,
          },
        ],
      };
    }

    const prior: PriorSurfaceState = {
      components: this.#components,
      bindings: this.#bindings,
      hostBoundIdentities: this.#hostBoundByComponentId,
      retiredHostBoundIds: this.#retiredHostBoundIds,
    };

    const admitted = admitModelSubmission(params.submission, {
      ...this.#config,
      prior,
      initialStatusOverrides: undefined,
    });

    if (!admitted.ok) {
      return {
        ok: false,
        code: admitted.errors[0]!.code,
        currentRev: this.#rev,
        errors: admitted.errors,
      };
    }

    // Track deleted Host-bound component ids so they can never be reused (D3.7).
    const nextRetired = new Set(this.#retiredHostBoundIds);
    for (const prevId of this.#hostBoundByComponentId.keys()) {
      if (!admitted.hostBoundByComponentId.has(prevId)) {
        nextRetired.add(prevId);
      }
    }

    this.#components = cloneJson([...admitted.components]);
    this.#bindings = new Map(admitted.bindings);
    this.#hostBoundByComponentId = new Map(admitted.hostBoundByComponentId);
    this.#retiredHostBoundIds = nextRetired;
    this.#statusByComponentId = { ...admitted.statusByComponentId };
    this.#rev += 1;
    this.#editsUsed += 1;

    return { ok: true, rev: this.#rev, editsUsed: this.#editsUsed };
  }

  /**
   * Host-owned single-block retry (ADR-068 D2, D8):
   * - Never calls a model, never opens a Turn, never consumes edit quota, never touches siblings.
   * - Coalesces overlapping retries for the same `componentId` so concurrent calls share one attempt.
   * - Handles attempt cap, `binding_unavailable`, and block deleted/replaced during async rerun.
   */
  retryBlock(componentId: string, rerun: RerunHandler): Promise<RetryResult> {
    const inFlight = this.#inFlightRetries.get(componentId);
    if (inFlight) {
      return inFlight;
    }
    const task = this.#executeRetryBlock(componentId, rerun).finally(() => {
      if (this.#inFlightRetries.get(componentId) === task) {
        this.#inFlightRetries.delete(componentId);
      }
    });
    this.#inFlightRetries.set(componentId, task);
    return task;
  }

  async #executeRetryBlock(componentId: string, rerun: RerunHandler): Promise<RetryResult> {
    const identity = this.#hostBoundByComponentId.get(componentId);
    if (!identity) {
      return {
        ok: false,
        code: "unknown_block",
        currentRev: this.#rev,
        message: `No Host-bound block "${componentId}" exists on item "${this.#config.itemId}"`,
      };
    }
    const existingBinding = this.#bindings.get(identity.bindingName);
    if (!existingBinding) {
      return {
        ok: false,
        code: "unknown_block",
        currentRev: this.#rev,
        message: `Binding "${identity.bindingName}" missing for block "${componentId}"`,
      };
    }
    if (existingBinding.attempts.length >= this.#maxAttempts) {
      return {
        ok: false,
        code: "attempt_limit",
        currentRev: this.#rev,
        message: `Block "${componentId}" reached attempt limit (${this.#maxAttempts})`,
      };
    }

    const attemptId = `a${existingBinding.attempts.length + 1}`;
    const originalIdentity = { ...identity };
    const rerunResult = await rerun(
      {
        componentId,
        component: originalIdentity.component,
        catalogId: originalIdentity.catalogId,
        bindingName: originalIdentity.bindingName,
      },
      attemptId,
    );

    // Re-check live item state after async rerun: detect deletion or replacement while in flight.
    const liveIdentity = this.#hostBoundByComponentId.get(componentId);
    if (
      !liveIdentity ||
      liveIdentity.component !== originalIdentity.component ||
      liveIdentity.catalogId !== originalIdentity.catalogId ||
      liveIdentity.bindingName !== originalIdentity.bindingName
    ) {
      return {
        ok: false,
        code: "block_replaced",
        currentRev: this.#rev,
        message: `Block "${componentId}" was deleted or replaced while retry ${attemptId} was in flight; result discarded`,
      };
    }

    const liveBinding = this.#bindings.get(liveIdentity.bindingName);
    if (!liveBinding) {
      return {
        ok: false,
        code: "block_replaced",
        currentRev: this.#rev,
        message: `Binding "${liveIdentity.bindingName}" disappeared while retry ${attemptId} was in flight`,
      };
    }
    if (liveBinding.attempts.length >= this.#maxAttempts) {
      return {
        ok: false,
        code: "attempt_limit",
        currentRev: this.#rev,
        message: `Block "${componentId}" reached attempt limit (${this.#maxAttempts})`,
      };
    }

    if (rerunResult === null) {
      return {
        ok: false,
        code: "binding_unavailable",
        currentRev: this.#rev,
        message: `Block "${componentId}" binding "${liveIdentity.bindingName}" cannot be fetched again`,
      };
    }

    if (!this.#config.trustedSources.has(rerunResult.sourceId)) {
      return {
        ok: false,
        code: "source_untrusted",
        currentRev: this.#rev,
        message: `Retry source "${rerunResult.sourceId}" is not trusted`,
      };
    }

    const adapter = this.#config.adapters.get(`${liveIdentity.catalogId}#${liveIdentity.component}`);
    if (!adapter) {
      return {
        ok: false,
        code: "snapshot_invalid",
        currentRev: this.#rev,
        message: `No snapshot validator registered for ${liveIdentity.catalogId}#${liveIdentity.component}`,
      };
    }
    const valid = adapter.validateSnapshot(rerunResult.snapshotRoot);
    if (!valid.ok) {
      return {
        ok: false,
        code: "snapshot_invalid",
        currentRev: this.#rev,
        message: valid.error ?? "Retry snapshot failed closed validation",
      };
    }

    const nextStatus = adapter.deriveStatus(rerunResult.snapshotRoot);
    const nextDigest = snapshotDigest(rerunResult.snapshotRoot);
    const updatedBinding: AdmittedBindingRecord = {
      ...liveBinding,
      sourceId: rerunResult.sourceId,
      snapshotRoot: cloneJson(rerunResult.snapshotRoot),
      digest: nextDigest,
      status: nextStatus,
      attempts: [...liveBinding.attempts, { attemptId, status: nextStatus, digest: nextDigest }],
    };

    this.#bindings.set(liveIdentity.bindingName, updatedBinding);
    this.#statusByComponentId = { ...this.#statusByComponentId, [componentId]: nextStatus };
    this.#rev += 1;

    return { ok: true, rev: this.#rev, attemptId, status: nextStatus };
  }

  /**
   * Builds the current rev's A2UI v1.0 `createSurface` snapshot for a renderer declaring
   * `supportedCatalogIds` (ADR-068 D2, D4):
   * - Unknown item default catalog or unknown layout component catalog -> envelope `upgrade_required`
   * - Unknown single domain block catalog -> replaced in place with standard `UpgradeRequired`
   */
  readForRenderer(supportedCatalogIds: ReadonlySet<string>): RendererReadEnvelope {
    if (!supportedCatalogIds.has(this.#config.defaultCatalogId)) {
      return {
        kind: "upgrade_required",
        scope: "envelope",
        reason: "unknown_item_catalog",
        missingCatalogIds: [this.#config.defaultCatalogId],
      };
    }

    const unknownLayoutCatalogs = new Set<string>();
    for (const comp of this.#components) {
      const catId = comp["@catalogId"] ?? this.#config.defaultCatalogId;
      if (supportedCatalogIds.has(catId)) continue;
      const isRootOrLayout = comp.id === "root" || LAYOUT_COMPONENTS.has(comp.component) || !this.#hostBoundByComponentId.has(comp.id);
      if (isRootOrLayout) {
        unknownLayoutCatalogs.add(catId);
      }
    }

    if (unknownLayoutCatalogs.size > 0) {
      return {
        kind: "upgrade_required",
        scope: "envelope",
        reason: "unknown_layout_catalog",
        missingCatalogIds: Array.from(unknownLayoutCatalogs),
      };
    }

    const substitutedBlocks: string[] = [];
    const projectedComponents: ComponentInstance[] = this.#components.map((comp) => {
      const catId = comp["@catalogId"] ?? this.#config.defaultCatalogId;
      if (supportedCatalogIds.has(catId)) {
        return cloneJson(comp);
      }
      substitutedBlocks.push(comp.id);
      const fallback: ComponentInstance = {
        id: comp.id,
        component: "UpgradeRequired",
        "@catalogId": this.#standardCatalogId,
        missingCatalogId: catId,
        missingComponent: comp.component,
        message: `Update required to view ${comp.component}`,
        ...(comp.visibleWhen ? { visibleWhen: cloneJson(comp.visibleWhen) } : {}),
      };
      return fallback;
    });

    const bindingsObj: Record<string, unknown> = {};
    for (const [name, rec] of this.#bindings.entries()) {
      bindingsObj[name] = cloneJson(rec.snapshotRoot);
    }

    const createSurface: A2uiCreateSurfaceMessage = {
      version: "1.0",
      createSurface: {
        surfaceId: `${this.#config.itemId}.r${this.#rev}`,
        catalogId: this.#config.defaultCatalogId,
        sendDataModel: false,
        components: projectedComponents,
        dataModel: {
          bindings: bindingsObj,
          status: { ...this.#statusByComponentId },
          ui: cloneJson(this.#uiInitial),
        },
      },
    };

    return {
      kind: "surface",
      rev: this.#rev,
      substitutedBlocks,
      createSurface,
    };
  }
}

export type { ModelSubmission };
