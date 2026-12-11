import { isPlainObject, type AdmissionError, type ComponentInstance } from "../admission/index.ts";
import {
  checkPayloadBytesLimit,
  checkPresentationComponents,
  checkSurfaceStructuralLimits,
  isNarrativeOrCalloutComponent,
  resolveReportRoleSets,
} from "../presentation/index.ts";
import {
  admitModelSubmission,
  checkModelChannelMembers,
  parseHostBindingPath,
  snapshotValidatorKey,
  type AdmittedBindingRecord,
  type PriorSurfaceState,
  type SnapshotValidator,
} from "../profile/index.ts";
import {
  collectMountedComponentIds,
  validateCitationsAndEvidenceNumbers,
} from "./citations.ts";
import {
  checkFilterEmptyContainers,
  validateFilterDeclarations,
} from "./filter-select.ts";
import type {
  BlockStatus,
  EvidenceNumber,
  EvidenceProjectionResult,
  ReportAdmitOptions,
  ReportAdmitResult,
  ReportBindingRecord,
  ReportError,
} from "./types.ts";

function preflightCountCandidateBlocksAndNewBindings(
  submission: unknown,
  options: ReportAdmitOptions,
): { readonly hostBoundCount: number; readonly newBindingCount: number } | null {
  if (!isPlainObject(submission) || !Array.isArray(submission.components)) return null;
  let hostBoundCount = 0;
  const newBindings = new Set<string>();

  for (const raw of submission.components) {
    if (!isPlainObject(raw) || typeof raw.component !== "string") continue;
    const catId = typeof raw["@catalogId"] === "string" ? raw["@catalogId"] : options.defaultCatalogId;
    const def = options.catalogs.get(catId)?.components.get(raw.component);
    if (!def?.hostBound?.hostBound) continue;
    hostBoundCount += 1;

    const dataVal = raw[def.hostBound.dataProp];
    if (isPlainObject(dataVal) && typeof dataVal["@path"] === "string") {
      const parsed = parseHostBindingPath(dataVal["@path"]);
      if (parsed.ok && !options.prior?.bindings.has(parsed.name)) {
        newBindings.add(parsed.name);
      }
    }
  }

  return { hostBoundCount, newBindingCount: newBindings.size };
}

function reclassifyCitationTopologyErrors(
  errors: readonly AdmissionError[],
  submission: unknown,
  options: ReportAdmitOptions,
): ReportError[] {
  if (
    options.policy.presentation !== "report" ||
    !isPlainObject(submission) ||
    !Array.isArray(submission.components)
  ) {
    return errors.map((e) => ({ code: e.code, pointer: e.pointer, message: e.message }));
  }

  const roles = resolveReportRoleSets(options.policy.reportRoles);
  const rawComponents = submission.components;

  return errors.map((e) => {
    if (e.code === "schema_invalid") {
      const m = /^\/components\/(\d+)\/citations\/(\d+)$/.exec(e.pointer);
      if (m) {
        const comp = rawComponents[Number(m[1])];
        const cIdx = Number(m[2]);
        if (isPlainObject(comp) && typeof comp.component === "string") {
          const catId =
            typeof comp["@catalogId"] === "string" ? comp["@catalogId"] : options.defaultCatalogId;
          if (
            isNarrativeOrCalloutComponent(catId, comp.component, roles) &&
            Array.isArray(comp.citations) &&
            typeof comp.citations[cIdx] === "string" &&
            (comp.citations[cIdx] as string).length > 0
          ) {
            return { code: "citation_invalid", pointer: e.pointer, message: e.message };
          }
        }
      }
    }
    return { code: e.code, pointer: e.pointer, message: e.message };
  });
}

/**
 * Full report/card Host admission pipeline:
 * 1. Channel member, payload byte size, presentation allow-list, and pre-resolution quota checks.
 * 2. Strict A2UI v1.0 + D3 Host-binding profile admission (`admitModelSubmission` from `#5`).
 * 3. Presentation structural limits (`maxComponents`, `maxHostBoundBlocks`, `maxDepth`, filters).
 * 4. Filter declaration & D6 `filter_empty_container` checks (`src/core/select/` call site).
 * 5. Binding record materialization (untouched prior bindings preserved verbatim without re-resolving).
 * 6. Citation validity, strict orphan enforcement, and evidence number checks (including hidden text).
 * 7. Optional `requireReadyBlock` and materialized payload byte limits.
 */
export function admitReportSubmission(
  submission: unknown,
  options: ReportAdmitOptions,
): ReportAdmitResult {
  const profileEnabled = options.profileEnabled ?? true;
  const { policy } = options;

  // 1. Model channel allow-list first so forbidden top-level members fail before size/quota checks.
  const channelErrors = checkModelChannelMembers(submission, options.catalogPolicy);
  if (channelErrors.length > 0) {
    return {
      ok: false,
      errors: channelErrors.map((e) => ({ code: e.code, pointer: e.pointer, message: e.message })),
    };
  }

  const sizeErr = checkPayloadBytesLimit(submission, policy, "");
  if (sizeErr) return { ok: false, errors: [sizeErr] };

  if (isPlainObject(submission) && Array.isArray(submission.components)) {
    const rawComponents = submission.components;
    if (
      policy.limits.maxComponents !== undefined &&
      rawComponents.length > policy.limits.maxComponents
    ) {
      return {
        ok: false,
        errors: [
          {
            code: "limit_exceeded",
            pointer: "/components",
            message: `Component count ${rawComponents.length} exceeds ${policy.presentation} limit (${policy.limits.maxComponents})`,
          },
        ],
      };
    }

    // Reject disallowed registered components before invoking any app binding resolver,
    // preserving exact original array indices for JSON Pointers.
    if (rawComponents.every(isPlainObject)) {
      const prePresentationErrors = checkPresentationComponents(
        rawComponents as ComponentInstance[],
        options.catalogs,
        options.defaultCatalogId,
        policy,
      );
      if (prePresentationErrors.length > 0) {
        return { ok: false, errors: prePresentationErrors };
      }
    }

    const preCounts = profileEnabled
      ? preflightCountCandidateBlocksAndNewBindings(submission, options)
      : null;
    if (preCounts) {
      if (
        policy.limits.maxHostBoundBlocks !== undefined &&
        preCounts.hostBoundCount > policy.limits.maxHostBoundBlocks
      ) {
        return {
          ok: false,
          errors: [
            {
              code: "limit_exceeded",
              pointer: "/components",
              message: `Host-bound block count ${preCounts.hostBoundCount} exceeds ${policy.presentation} limit (${policy.limits.maxHostBoundBlocks})`,
            },
          ],
        };
      }

      if (options.turnQuota) {
        const quotaErr =
          options.quotaMode === "edit"
            ? options.turnQuota.checkEdit(policy, preCounts.newBindingCount)
            : options.turnQuota.checkCreate(policy, preCounts.newBindingCount);
        if (quotaErr) return { ok: false, errors: [quotaErr] };
      } else if (
        policy.limits.maxNewBindingsPerTurn !== undefined &&
        preCounts.newBindingCount > policy.limits.maxNewBindingsPerTurn
      ) {
        return {
          ok: false,
          errors: [
            {
              code: "quota_exceeded",
              pointer: "/bindings",
              message: `New bindings count ${preCounts.newBindingCount} exceeds ${policy.presentation} maxNewBindingsPerTurn (${policy.limits.maxNewBindingsPerTurn})`,
            },
          ],
        };
      }
    }
  }

  // 2. Delegate strict A2UI v1.0 & D3 profile checks to `#5` (`admitModelSubmission`).
  const snapshotValidators = new Map<string, SnapshotValidator>();
  for (const [key, adapter] of options.adapters.entries()) {
    snapshotValidators.set(key, (snapshot) => adapter.validateSnapshot(snapshot));
  }

  const corePrior: PriorSurfaceState | undefined = options.prior
    ? {
        components: options.prior.components,
        bindings: new Map<string, AdmittedBindingRecord>(
          Array.from(options.prior.bindings.entries()).map(([name, rec]) => [
            name,
            {
              bindingName: rec.bindingName,
              componentType: rec.componentType,
              catalogId: rec.catalogId,
              sourceId: rec.sourceId,
              snapshotRoot: rec.snapshotRoot,
              digest: rec.digest,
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
    presentation: policy.presentation,
    profileEnabled,
    policy: options.catalogPolicy,
    resolver: options.resolver,
    trustedSources: options.trustedSources,
    projectSnapshot: options.projectSnapshot,
    checkText: options.checkText,
    prior: corePrior,
    // Defer strict orphan rejection until after citation validation so citing an unmounted
    // block reports `citation_invalid`; stray orphans are still rejected below unless allowed.
    validationConfig: {
      ...options.validationConfig,
      allowOrphanComponents: true,
    },
  });

  if (!admitted.ok) {
    return {
      ok: false,
      errors: reclassifyCitationTopologyErrors(admitted.errors, submission, options),
    };
  }

  // 3. Presentation allow-list & structural limits on the validated components.
  const presentationErrors: ReportError[] = [
    ...checkPresentationComponents(
      admitted.components,
      options.catalogs,
      options.defaultCatalogId,
      policy,
    ),
    ...checkSurfaceStructuralLimits({
      components: admitted.components,
      catalogs: options.catalogs,
      defaultCatalogId: options.defaultCatalogId,
      policy,
    }),
  ];
  if (presentationErrors.length > 0) return { ok: false, errors: presentationErrors };

  // 4. Filter declarations & D6 `filter_empty_container`.
  const mountedIds = collectMountedComponentIds(
    admitted.components,
    options.catalogs,
    options.defaultCatalogId,
  );
  const filterErrors = validateFilterDeclarations({
    components: admitted.components,
    mountedIds,
    catalogs: options.catalogs,
    defaultCatalogId: options.defaultCatalogId,
    policy,
  });
  if (filterErrors.length > 0) return { ok: false, errors: filterErrors };

  const emptyContainerErrors = checkFilterEmptyContainers({
    components: admitted.components,
    catalogs: options.catalogs,
    defaultCatalogId: options.defaultCatalogId,
    policy,
  });
  if (emptyContainerErrors.length > 0) return { ok: false, errors: emptyContainerErrors };

  // 5. Materialize binding records (keyed by bindingName), preserving untouched prior bindings
  //    and their digests, attempts, statuses, and pinned evidence verbatim.
  const bindings = new Map<string, ReportBindingRecord>();
  const statusByComponentId: Record<string, BlockStatus> = Object.create(null);
  let newBindingCount = 0;

  for (const [compId, ident] of admitted.hostBoundByComponentId.entries()) {
    const coreRec = admitted.bindings.get(ident.bindingName)!;
    const prevRec = options.prior?.bindings.get(ident.bindingName);
    if (prevRec) {
      bindings.set(ident.bindingName, prevRec);
      statusByComponentId[compId] = prevRec.status;
    } else {
      newBindingCount += 1;
      const key = snapshotValidatorKey(ident.catalogId, ident.component);
      const adapter = options.adapters.get(key);
      if (!adapter) {
        return {
          ok: false,
          errors: [
            {
              code: "snapshot_invalid",
              pointer: `/bindings/${ident.bindingName}`,
              message: `No domain adapter registered for ${key}`,
            },
          ],
        };
      }
      const status = adapter.deriveStatus(coreRec.snapshotRoot, {
        componentId: compId,
        bindingName: ident.bindingName,
      });
      let evidence: readonly EvidenceNumber[] = [];
      if (status === "ready") {
        const rows = adapter.extractEvidence(coreRec.snapshotRoot);
        const projected: EvidenceProjectionResult = options.projectEvidence
          ? options.projectEvidence(rows)
          : { ok: true, value: [...rows] };
        if (!projected.ok) {
          return {
            ok: false,
            errors: [
              {
                code: "snapshot_invalid",
                pointer: `/bindings/${ident.bindingName}`,
                message: `Binding "${ident.bindingName}" evidence ${projected.error}`,
              },
            ],
          };
        }
        evidence = projected.value;
      }
      const record: ReportBindingRecord = {
        ...coreRec,
        status,
        attempts: [{ attemptId: "a1", status, digest: coreRec.digest }],
        evidence,
      };
      bindings.set(ident.bindingName, record);
      statusByComponentId[compId] = status;
    }
  }

  // Re-verify exact new binding count against quota (handles edge cases with non-standard paths).
  if (options.turnQuota) {
    const quotaErr =
      options.quotaMode === "edit"
        ? options.turnQuota.checkEdit(policy, newBindingCount)
        : options.turnQuota.checkCreate(policy, newBindingCount);
    if (quotaErr) return { ok: false, errors: [quotaErr] };
  } else if (
    policy.limits.maxNewBindingsPerTurn !== undefined &&
    newBindingCount > policy.limits.maxNewBindingsPerTurn
  ) {
    return {
      ok: false,
      errors: [
        {
          code: "quota_exceeded",
          pointer: "/bindings",
          message: `New bindings count ${newBindingCount} exceeds ${policy.presentation} maxNewBindingsPerTurn (${policy.limits.maxNewBindingsPerTurn})`,
        },
      ],
    };
  }

  // 6. Citations, strict orphan check, and evidence number comparator checks.
  const citationAndNumberErrors = validateCitationsAndEvidenceNumbers({
    components: admitted.components,
    mountedIds,
    catalogs: options.catalogs,
    defaultCatalogId: options.defaultCatalogId,
    policy,
    profileEnabled,
    bindings,
    hostBoundByComponentId: admitted.hostBoundByComponentId,
    numberComparator: options.numberComparator,
    allowOrphanComponents: options.validationConfig?.allowOrphanComponents ?? false,
  });
  if (citationAndNumberErrors.length > 0) {
    return { ok: false, errors: citationAndNumberErrors };
  }

  // 7. Optional requireReadyBlock & materialized payload byte check.
  if (policy.presentation === "report" && policy.limits.requireReadyBlock === true) {
    let hasReadyMountedBlock = false;
    for (const [compId, ident] of admitted.hostBoundByComponentId.entries()) {
      if (!mountedIds.has(compId)) continue;
      if (bindings.get(ident.bindingName)?.status === "ready") {
        hasReadyMountedBlock = true;
        break;
      }
    }
    if (!hasReadyMountedBlock) {
      return {
        ok: false,
        errors: [
          {
            code: "no_ready_block",
            pointer: "/components",
            message: "Report requires at least one mounted ready Host-bound block",
          },
        ],
      };
    }
  }

  const materializedBindings: Record<string, unknown> = Object.create(null);
  for (const [name, rec] of bindings.entries()) {
    materializedBindings[name] = rec.snapshotRoot;
  }
  const materializedErr = checkPayloadBytesLimit(
    {
      components: admitted.components,
      bindings: materializedBindings,
    },
    policy,
    "",
  );
  if (materializedErr) return { ok: false, errors: [materializedErr] };

  return {
    ok: true,
    components: admitted.components,
    bindings,
    hostBoundByComponentId: admitted.hostBoundByComponentId,
    statusByComponentId,
    newBindingCount,
  };
}
