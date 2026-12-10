import {
  extractComponentChildren,
  type ComponentInstance,
  type RegisteredCatalog,
} from "../admission/index.ts";
import {
  isNarrativeOrCalloutComponent,
  resolveReportRoleSets,
  type PresentationPolicy,
} from "../presentation/index.ts";
import { collectComponentTextFields, type HostBoundIdentity } from "../profile/index.ts";
import { createReportNumberCheckHook } from "./numbers.ts";
import type {
  EvidenceNumber,
  NumberCheckHook,
  NumberCheckScope,
  PinnedEvidenceBlock,
  ReportBindingRecord,
  ReportError,
} from "./types.ts";

/**
 * Schema-driven reachability walk from `"root"` across layout child references.
 * Excludes `citations` references so cited blocks must still be mounted in the layout tree.
 */
export function collectMountedComponentIds(
  components: readonly ComponentInstance[],
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  defaultCatalogId: string,
): Set<string> {
  const byId = new Map<string, ComponentInstance>();
  for (const comp of components) {
    byId.set(comp.id, comp);
  }

  const mounted = new Set<string>();
  if (!byId.has("root")) return mounted;

  const stack = ["root"];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (mounted.has(id)) continue;
    mounted.add(id);

    const comp = byId.get(id);
    if (!comp) continue;
    const catId = comp["@catalogId"] ?? defaultCatalogId;
    const def = catalogs.get(catId)?.components.get(comp.component);
    if (!def) continue;

    for (const ref of extractComponentChildren(comp, def.childRefs, "")) {
      if (ref.fieldPath === "citations" || ref.fieldPath.startsWith("citations[")) continue;
      stack.push(ref.childId);
    }
  }
  return mounted;
}

function toPinnedEvidenceBlock(
  componentId: string,
  record: ReportBindingRecord,
): PinnedEvidenceBlock {
  return {
    componentId,
    bindingName: record.bindingName,
    componentType: record.componentType,
    catalogId: record.catalogId,
    sourceId: record.sourceId,
    snapshotRoot: record.snapshotRoot,
    digest: record.digest,
    evidence: record.evidence,
  };
}

/**
 * Enforces ADR-068 D3.5 / D3.6 citation validity and evidence number checks:
 * - In `report` presentation, `Narrative` and `Callout` citations may only reference mounted,
 *   citable (`com_aimpact_genui.citable === true`), Host-bound blocks in `"ready"` status.
 * - Host-bound component model-written text is checked against its own pinned binding in both
 *   `card` and `report` presentations.
 * - In `report` presentation, `Narrative` / `Callout` text is checked against ONLY its cited
 *   ready blocks (`cited: true`); all other non-Host-bound text (titles, headings, filter labels,
 *   accessibility labels) is checked against ALL mounted, citable, ready blocks (`cited: false`).
 * - Every text field is checked, including filter-hidden `visibleWhen` branches.
 */
export function validateCitationsAndEvidenceNumbers(params: {
  readonly components: readonly ComponentInstance[];
  readonly mountedIds: ReadonlySet<string>;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
  readonly profileEnabled: boolean;
  readonly bindings: ReadonlyMap<string, ReportBindingRecord>;
  readonly hostBoundByComponentId: ReadonlyMap<string, HostBoundIdentity>;
  readonly numberComparator?: NumberCheckHook;
  readonly allowOrphanComponents: boolean;
}): ReportError[] {
  const {
    components,
    mountedIds,
    catalogs,
    defaultCatalogId,
    policy,
    profileEnabled,
    bindings,
    hostBoundByComponentId,
    allowOrphanComponents,
  } = params;

  const errors: ReportError[] = [];
  const roles = resolveReportRoleSets(policy.reportRoles);
  const compById = new Map<string, ComponentInstance>(components.map((c) => [c.id, c]));

  // Index mounted, citable, ready Host-bound blocks once.
  const citableReadyByCompId = new Map<string, PinnedEvidenceBlock>();
  const allCitableReadyBlocks: PinnedEvidenceBlock[] = [];
  for (const comp of components) {
    if (!mountedIds.has(comp.id)) continue;
    const catId = comp["@catalogId"] ?? defaultCatalogId;
    const def = catalogs.get(catId)?.components.get(comp.component);
    if (!def?.hostBound?.hostBound || !def.hostBound.citable) continue;
    const ident = hostBoundByComponentId.get(comp.id);
    if (!ident) continue;
    const rec = bindings.get(ident.bindingName);
    if (!rec || rec.status !== "ready") continue;
    const pinned = toPinnedEvidenceBlock(comp.id, rec);
    citableReadyByCompId.set(comp.id, pinned);
    allCitableReadyBlocks.push(pinned);
  }
  const allCitableEvidence = allCitableReadyBlocks.flatMap((b) => b.evidence);

  // 1. Validate citations on Narrative / Callout in report presentation.
  const citedBlocksByCompId = new Map<string, PinnedEvidenceBlock[]>();
  if (policy.presentation === "report") {
    for (let i = 0; i < components.length; i += 1) {
      const comp = components[i]!;
      const catId = comp["@catalogId"] ?? defaultCatalogId;
      if (!isNarrativeOrCalloutComponent(catId, comp.component, roles)) continue;

      const citedBlocks: PinnedEvidenceBlock[] = [];
      const seenBindings = new Set<string>();
      if (Array.isArray(comp.citations)) {
        for (let cIdx = 0; cIdx < comp.citations.length; cIdx += 1) {
          const citedId = comp.citations[cIdx];
          const citePtr = `/components/${i}/citations/${cIdx}`;
          if (typeof citedId !== "string" || !mountedIds.has(citedId)) {
            errors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Citation "${String(citedId)}" does not refer to a mounted component`,
            });
            continue;
          }
          const citedComp = compById.get(citedId);
          const citedCatId = citedComp?.["@catalogId"] ?? defaultCatalogId;
          const citedDef = citedComp
            ? catalogs.get(citedCatId)?.components.get(citedComp.component)
            : undefined;
          if (!citedComp || !citedDef?.hostBound?.hostBound || !citedDef.hostBound.citable) {
            errors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Component "${citedId}" is not a citable Host-bound block`,
            });
            continue;
          }
          const ident = hostBoundByComponentId.get(citedId);
          const rec = ident ? bindings.get(ident.bindingName) : undefined;
          if (!rec || rec.status !== "ready") {
            errors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Cited block "${citedId}" is not ready (status: ${rec?.status ?? "missing"})`,
            });
            continue;
          }
          const pinned = citableReadyByCompId.get(citedId);
          if (pinned && !seenBindings.has(pinned.bindingName)) {
            seenBindings.add(pinned.bindingName);
            citedBlocks.push(pinned);
          }
        }
      }
      citedBlocksByCompId.set(comp.id, citedBlocks);
    }
  }

  // 2. Enforce strict A2UI orphan refusal after citations so citing an unmounted block yields
  //    the sharper `citation_invalid` code while stray unmounted components are still rejected.
  if (!allowOrphanComponents) {
    for (let i = 0; i < components.length; i += 1) {
      const comp = components[i]!;
      if (!mountedIds.has(comp.id)) {
        errors.push({
          code: "schema_invalid",
          pointer: `/components/${i}`,
          message: `Component '${comp.id}' is not reachable from 'root'`,
        });
      }
    }
  }

  if (errors.length > 0) return errors;
  if (!profileEnabled) return [];

  // 3. Run narrative / own-binding / uncited evidence number checks over every schema-governed
  //    text field (including filter-hidden `visibleWhen` branches).
  const checkNumbers = params.numberComparator ?? createReportNumberCheckHook();

  for (let i = 0; i < components.length; i += 1) {
    const comp = components[i]!;
    const ptr = `/components/${i}`;
    const catId = comp["@catalogId"] ?? defaultCatalogId;
    const catalog = catalogs.get(catId);
    const def = catalog?.components.get(comp.component);
    if (!catalog || !def) continue;

    let scopeKind: NumberCheckScope["scope"] | null = null;
    let cited = false;
    let sourceBlocks: readonly PinnedEvidenceBlock[] = [];
    let evidence: readonly EvidenceNumber[] = allCitableEvidence;

    if (def.hostBound?.hostBound === true) {
      const ident = hostBoundByComponentId.get(comp.id);
      const rec = ident ? bindings.get(ident.bindingName) : undefined;
      scopeKind = "own_binding";
      cited = true;
      if (rec && rec.status === "ready") {
        sourceBlocks = [toPinnedEvidenceBlock(comp.id, rec)];
        evidence = rec.evidence;
      } else {
        sourceBlocks = [];
        evidence = [];
      }
    } else if (policy.presentation === "report") {
      if (isNarrativeOrCalloutComponent(catId, comp.component, roles)) {
        const citedBlocks = citedBlocksByCompId.get(comp.id) ?? [];
        scopeKind = "cited";
        cited = true;
        sourceBlocks = citedBlocks;
        evidence = citedBlocks.flatMap((b) => b.evidence);
      } else {
        scopeKind = "uncited";
        cited = false;
        sourceBlocks = allCitableReadyBlocks;
        evidence = allCitableEvidence;
      }
    }

    if (scopeKind === null) continue;

    const fields = collectComponentTextFields(comp, def, catalog.definition, ptr);
    for (const field of fields) {
      if (typeof field.value !== "string") continue;
      const result = checkNumbers({
        text: field.value,
        pointer: field.pointer,
        componentId: comp.id,
        componentType: comp.component,
        presentation: policy.presentation,
        scope: scopeKind,
        cited,
        evidence,
        sourceBlocks,
      });
      if (!result.ok) {
        errors.push({
          code: "evidence_unsupported",
          pointer: field.pointer,
          message: result.reason,
        });
      }
    }
  }

  return errors;
}
