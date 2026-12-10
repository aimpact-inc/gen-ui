import {
  admitModelSubmission,
  joinPointer,
  snapshotDigest,
  type AdmittedBindingRecord as CoreAdmittedBindingRecord,
  type AdmissionError as CoreAdmissionError,
  type ComponentInstance,
  type RegisteredCatalog,
} from "../../src/host/index.ts";
import { checkFilterEmptyContainers } from "./select.ts";
import type {
  A2uiCreateSurfaceMessage,
  AdmissionError,
  AdmittedBindingRecord,
  BindingResolver,
  BindingSourceRef,
  BlockStatus,
  CatalogPolicy,
  DomainComponentAdapter,
  EvidenceNumber,
  Presentation,
  RendererReadEnvelope,
  ResolvedBindingPayload,
  TextCheckHook,
} from "./types.ts";

export interface ModelSubmission {
  readonly components: readonly unknown[];
  readonly bindings?: Readonly<Record<string, BindingSourceRef>>;
  readonly [extraKey: string]: unknown;
}

export interface PriorSurfaceState {
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, AdmittedBindingRecord>;
  readonly hostBoundIdentities: ReadonlyMap<
    string,
    { readonly component: string; readonly catalogId: string; readonly bindingName: string }
  >;
  readonly retiredHostBoundIds: ReadonlySet<string>;
}

export interface AdmitOptions {
  readonly defaultCatalogId: string;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly adapters: ReadonlyMap<string, DomainComponentAdapter>;
  readonly presentation: Presentation;
  readonly profileEnabled?: boolean;
  readonly policy?: CatalogPolicy;
  readonly resolver: BindingResolver;
  readonly trustedSources: ReadonlySet<string>;
  readonly checkText: TextCheckHook;
  readonly prior?: PriorSurfaceState;
  readonly initialStatusOverrides?: ReadonlyMap<string, BlockStatus>;
}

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
  | {
      readonly ok: false;
      readonly code: AdmissionError["code"];
      readonly currentRev: number;
      readonly errors: readonly AdmissionError[];
    };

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
      readonly code:
        | "unknown_block"
        | "attempt_limit"
        | "binding_unavailable"
        | "block_replaced"
        | "source_untrusted"
        | "snapshot_invalid";
      readonly currentRev: number;
      readonly message: string;
    };

const LAYOUT_COMPONENTS = new Set(["Column", "Row", "Card", "Tabs", "List"]);
const REPORT_STANDARD_COMPONENTS = new Set([
  "Column",
  "Row",
  "Card",
  "Tabs",
  "List",
  "Narrative",
  "Callout",
  "FilterBar",
  "UpgradeRequired",
]);

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function adapterKey(catalogId: string, componentName: string): string {
  return `${catalogId}#${componentName}`;
}

function collectMountedIds(components: readonly ComponentInstance[]): Set<string> {
  const byId = new Map<string, ComponentInstance>();
  for (const c of components) {
    if (typeof c.id === "string") byId.set(c.id, c);
  }
  const mounted = new Set<string>();
  const stack = byId.has("root") ? ["root"] : [];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (mounted.has(id)) continue;
    mounted.add(id);
    const comp = byId.get(id);
    if (!comp) continue;
    if (typeof comp.child === "string") stack.push(comp.child);
    if (Array.isArray(comp.children)) {
      for (const childId of comp.children) {
        if (typeof childId === "string") stack.push(childId);
      }
    } else if (comp.children && typeof comp.children === "object" && typeof (comp.children as { componentId?: unknown }).componentId === "string") {
      stack.push((comp.children as { componentId: string }).componentId);
    }
    if (Array.isArray(comp.tabs)) {
      for (const tab of comp.tabs) {
        if (tab && typeof tab === "object" && typeof (tab as { child?: unknown }).child === "string") {
          stack.push((tab as { child: string }).child);
        }
      }
    }
  }
  return mounted;
}

/**
 * S0 report-layer adapter over the public `src/host/` admission entry (`admitModelSubmission`).
 * TODO(#6): delete once #6 replaces this spike report layer.
 */
export function admitReportSubmission(
  submission: unknown,
  options: AdmitOptions,
):
  | {
      readonly ok: true;
      readonly components: readonly ComponentInstance[];
      readonly bindings: Map<string, AdmittedBindingRecord>;
      readonly hostBoundByComponentId: Map<
        string,
        { readonly component: string; readonly catalogId: string; readonly bindingName: string }
      >;
      readonly statusByComponentId: Record<string, BlockStatus>;
    }
  | { readonly ok: false; readonly errors: AdmissionError[] } {
  const snapshotValidators = new Map<string, (raw: unknown) => { ok: true } | { ok: false; error?: string }>();
  for (const [k, adapter] of options.adapters.entries()) {
    snapshotValidators.set(k, (raw) => {
      const r = adapter.validateSnapshot(raw);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    });
  }

  const corePrior = options.prior
    ? {
        components: options.prior.components,
        bindings: new Map<string, CoreAdmittedBindingRecord>(
          Array.from(options.prior.bindings.entries()).map(([k, v]) => [
            k,
            {
              bindingName: v.bindingName,
              componentType: v.componentType,
              catalogId: v.catalogId,
              sourceId: v.sourceId,
              snapshotRoot: v.snapshotRoot,
              digest: v.digest,
            },
          ]),
        ),
        hostBoundIdentities: options.prior.hostBoundIdentities,
        retiredHostBoundIds: options.prior.retiredHostBoundIds,
      }
    : undefined;

  const admitted = admitModelSubmission(submission, {
    defaultCatalogId: options.defaultCatalogId,
    catalogs: options.catalogs,
    snapshotValidators,
    presentation: options.presentation,
    profileEnabled: options.profileEnabled,
    policy: options.policy,
    resolver: (entry, bindingName) => {
      const r = options.resolver(bindingName, entry);
      return r === null ? { ok: false } : { ok: true, snapshotRoot: r.snapshotRoot, sourceId: r.sourceId };
    },
    trustedSources: options.trustedSources,
    // Report-level checkText runs below once citations and block status are computed.
    checkText: () => ({ ok: true }),
    prior: corePrior,
    // Report S0 gate tests explicitly exercise unmounted orphan blocks (`report_cite_unmounted_block`)
    // and NSH Scene 5 keeps an unmounted `banner` component before rev 2 inserts it.
    validationConfig: { allowOrphanComponents: true },
  });

  if (!admitted.ok) {
    return {
      ok: false,
      errors: admitted.errors.map((e: CoreAdmissionError) => ({
        code: e.code,
        pointer: e.pointer,
        message: e.message,
      })),
    };
  }

  const reportErrors: AdmissionError[] = [];

  // D3.6 presentation allow-list.
  if (options.presentation === "report") {
    for (let i = 0; i < admitted.components.length; i += 1) {
      const comp = admitted.components[i]!;
      const catId = comp["@catalogId"] ?? options.defaultCatalogId;
      const def = options.catalogs.get(catId)?.components.get(comp.component);
      if (!def?.hostBound && !REPORT_STANDARD_COMPONENTS.has(comp.component)) {
        reportErrors.push({
          code: "presentation_disallowed",
          pointer: `/components/${i}/component`,
          message: `Model-filled component "${comp.component}" is not allowed in "report" presentation`,
        });
      }
    }
  }
  if (reportErrors.length > 0) return { ok: false, errors: reportErrors };

  // D6 filter_empty_container.
  reportErrors.push(...checkFilterEmptyContainers(admitted.components));
  if (reportErrors.length > 0) return { ok: false, errors: reportErrors };

  // Build report binding records with block status & attempt history.
  const bindings = new Map<string, AdmittedBindingRecord>();
  const statusByComponentId: Record<string, BlockStatus> = {};
  for (const [compId, ident] of admitted.hostBoundByComponentId.entries()) {
    const coreRec = admitted.bindings.get(ident.bindingName)!;
    const prevRec = options.prior?.bindings.get(ident.bindingName);
    if (prevRec) {
      bindings.set(ident.bindingName, prevRec);
      statusByComponentId[compId] = prevRec.status;
    } else {
      const adapter = options.adapters.get(adapterKey(ident.catalogId, ident.component))!;
      const status =
        options.initialStatusOverrides?.get(compId) ?? adapter.deriveStatus(coreRec.snapshotRoot);
      const rec: AdmittedBindingRecord = {
        ...coreRec,
        status,
        attempts: [{ attemptId: "a1", status, digest: coreRec.digest }],
      };
      bindings.set(ident.bindingName, rec);
      statusByComponentId[compId] = status;
    }
  }

  // D3.6 citations & report-aware checkText.
  const mountedIds = collectMountedIds(admitted.components);
  const compById = new Map(admitted.components.map((c) => [c.id, c]));

  for (let i = 0; i < admitted.components.length; i += 1) {
    const comp = admitted.components[i]!;
    const ptr = `/components/${i}`;
    const catId = comp["@catalogId"] ?? options.defaultCatalogId;
    const def = options.catalogs.get(catId)?.components.get(comp.component);

    let ownBinding:
      | {
          readonly bindingName: string;
          readonly snapshotRoot: unknown;
          readonly evidence: readonly EvidenceNumber[];
          readonly subjectCodes: readonly string[];
        }
      | undefined;

    if (def?.hostBound) {
      const ident = admitted.hostBoundByComponentId.get(comp.id)!;
      const bRec = bindings.get(ident.bindingName)!;
      const adapter = options.adapters.get(adapterKey(ident.catalogId, ident.component))!;
      ownBinding = {
        bindingName: ident.bindingName,
        snapshotRoot: bRec.snapshotRoot,
        evidence: bRec.status === "ready" ? adapter.extractEvidence(bRec.snapshotRoot) : [],
        subjectCodes: adapter.extractSubjectCodes?.(bRec.snapshotRoot) ?? [],
      };
    }

    let citedEvidence: EvidenceNumber[] | undefined;
    let citedSubjectCodes: string[] | undefined;

    if (options.presentation === "report" && (comp.component === "Narrative" || comp.component === "Callout")) {
      citedEvidence = [];
      citedSubjectCodes = [];
      if (Array.isArray(comp.citations)) {
        for (let cIdx = 0; cIdx < comp.citations.length; cIdx += 1) {
          const citedId = comp.citations[cIdx];
          const citePtr = `${ptr}/citations/${cIdx}`;
          if (typeof citedId !== "string" || !mountedIds.has(citedId)) {
            reportErrors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Citation "${String(citedId)}" does not refer to a mounted component`,
            });
            continue;
          }
          const citedComp = compById.get(citedId);
          const citedCatId = citedComp?.["@catalogId"] ?? options.defaultCatalogId;
          const citedDef = citedComp
            ? options.catalogs.get(citedCatId)?.components.get(citedComp.component)
            : undefined;
          if (!citedComp || !citedDef?.hostBound || !citedDef.hostBound.citable) {
            reportErrors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Component "${citedId}" is not a citable Host-bound block`,
            });
            continue;
          }
          const ident = admitted.hostBoundByComponentId.get(citedId);
          const bRec = ident ? bindings.get(ident.bindingName) : undefined;
          if (!bRec || bRec.status !== "ready") {
            reportErrors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Cited block "${citedId}" is not ready (status: ${bRec?.status ?? "missing"})`,
            });
            continue;
          }
          const adapter = options.adapters.get(adapterKey(citedCatId, citedComp.component))!;
          citedEvidence.push(...adapter.extractEvidence(bRec.snapshotRoot));
          citedSubjectCodes.push(...(adapter.extractSubjectCodes?.(bRec.snapshotRoot) ?? []));
        }
      }
    }

    if ((options.profileEnabled ?? true) && def) {
      for (const propKey of ["title", "text", "label", "placeholder", "message"] as const) {
        const val = comp[propKey];
        if (typeof val !== "string") continue;
        const textResult = options.checkText({
          text: val,
          pointer: joinPointer(ptr, propKey),
          componentId: comp.id,
          componentType: comp.component,
          presentation: options.presentation,
          ...(ownBinding ? { ownBinding } : {}),
          ...(citedEvidence ? { citedEvidence, citedSubjectCodes } : {}),
        });
        if (!textResult.ok) {
          reportErrors.push({
            code: textResult.code ?? "text_rejected",
            pointer: joinPointer(ptr, propKey),
            message: textResult.reason,
          });
        }
      }
    }
  }

  if (reportErrors.length > 0) return { ok: false, errors: reportErrors };

  return {
    ok: true,
    components: admitted.components,
    bindings,
    hostBoundByComponentId: admitted.hostBoundByComponentId,
    statusByComponentId,
  };
}

/**
 * In-memory S0 Host item state machine; admission and profile checks delegate to `src/host/`.
 * TODO(#6): delete once #6 implements the public report Host state machine.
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
  #hostBoundByComponentId = new Map<
    string,
    { component: string; catalogId: string; bindingName: string }
  >();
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
    const admitted = admitReportSubmission(submission, config);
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

    const admitted = admitReportSubmission(params.submission, {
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

  retryBlock(componentId: string, rerun: RerunHandler): Promise<RetryResult> {
    const inFlight = this.#inFlightRetries.get(componentId);
    if (inFlight) return inFlight;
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
      const isRootOrLayout =
        comp.id === "root" ||
        LAYOUT_COMPONENTS.has(comp.component) ||
        !this.#hostBoundByComponentId.has(comp.id);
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
