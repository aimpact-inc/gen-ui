import { extractComponentChildren, type ComponentInstance } from "../admission/index.ts";
import { DEFAULT_LAYOUT_COMPONENTS } from "../presentation/index.ts";
import {
  DEFAULT_STANDARD_CATALOG_ID,
  type A2uiCreateSurfaceMessage,
  type ProjectSurfaceInput,
  type RendererReadEnvelope,
} from "./types.ts";

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function componentHasLayoutChildren(
  comp: ComponentInstance,
  catId: string,
  input: ProjectSurfaceInput,
): boolean {
  const def = input.catalogs?.get(catId)?.components.get(comp.component);
  if (!def) return false;
  const refs = extractComponentChildren(comp, def.childRefs, "");
  return refs.some((r) => r.fieldPath !== "citations" && !r.fieldPath.startsWith("citations["));
}

/**
 * Projects a committed Host surface item against a renderer's declared `supportedCatalogIds`
 * (ADR-068 D2 & D4):
 * - Unknown item catalog -> envelope-level `upgrade_required` (`unknown_item_catalog`).
 * - Unknown root, layout, or non-Host-bound component catalog -> envelope-level
 *   `upgrade_required` (`unknown_layout_catalog`).
 * - Unknown single Host-bound domain block -> substituted in-place with standard catalog
 *   `UpgradeRequired` (preserving `id` and `visibleWhen`, omitting its binding and block status),
 *   while sibling blocks stay intact.
 * - `sendDataModel` is always `false`; `surfaceId` is `${itemId}.r${rev}`.
 */
export function projectSurfaceForRenderer(
  input: ProjectSurfaceInput,
  supportedCatalogIds: ReadonlySet<string>,
): RendererReadEnvelope {
  const standardCatalogId = input.standardCatalogId ?? DEFAULT_STANDARD_CATALOG_ID;
  const layoutComponents = input.layoutComponents ?? DEFAULT_LAYOUT_COMPONENTS;

  if (!supportedCatalogIds.has(input.defaultCatalogId)) {
    return {
      kind: "upgrade_required",
      scope: "envelope",
      reason: "unknown_item_catalog",
      missingCatalogIds: [input.defaultCatalogId],
    };
  }

  const unknownLayoutCatalogs = new Set<string>();
  const unknownDomainBlockCatalogs = new Set<string>();

  for (const comp of input.components) {
    const catId = comp["@catalogId"] ?? input.defaultCatalogId;
    if (supportedCatalogIds.has(catId)) continue;

    const isHostBound = input.hostBoundByComponentId.has(comp.id);
    const isRootOrLayout =
      comp.id === "root" ||
      !isHostBound ||
      layoutComponents.has(comp.component) ||
      layoutComponents.has(`${catId}#${comp.component}`) ||
      componentHasLayoutChildren(comp, catId, input);

    if (isRootOrLayout) {
      unknownLayoutCatalogs.add(catId);
    } else {
      unknownDomainBlockCatalogs.add(catId);
    }
  }

  if (unknownLayoutCatalogs.size > 0) {
    return {
      kind: "upgrade_required",
      scope: "envelope",
      reason: "unknown_layout_catalog",
      missingCatalogIds: Array.from(unknownLayoutCatalogs).sort(),
    };
  }

  // Substitution produces standard-catalog `UpgradeRequired`; if the renderer does not support
  // the standard catalog, fail closed at envelope level instead of emitting an unknown fallback.
  if (unknownDomainBlockCatalogs.size > 0 && !supportedCatalogIds.has(standardCatalogId)) {
    return {
      kind: "upgrade_required",
      scope: "envelope",
      reason: "unknown_item_catalog",
      missingCatalogIds: [standardCatalogId, ...Array.from(unknownDomainBlockCatalogs).sort()],
    };
  }

  const substitutedBlocks: string[] = [];
  const substitutedIdSet = new Set<string>();

  const projectedComponents: ComponentInstance[] = input.components.map((comp) => {
    const catId = comp["@catalogId"] ?? input.defaultCatalogId;
    if (supportedCatalogIds.has(catId)) {
      return cloneJson(comp);
    }
    substitutedBlocks.push(comp.id);
    substitutedIdSet.add(comp.id);
    const fallback: ComponentInstance = {
      id: comp.id,
      component: "UpgradeRequired",
      "@catalogId": standardCatalogId,
      missingCatalogId: catId,
      missingComponent: comp.component,
      ...(comp.visibleWhen ? { visibleWhen: cloneJson(comp.visibleWhen) } : {}),
    };
    return fallback;
  });

  // Only include bindings owned by surviving (non-substituted) Host-bound components.
  const survivingBindings = new Set<string>();
  for (const [compId, ident] of input.hostBoundByComponentId.entries()) {
    if (!substitutedIdSet.has(compId)) {
      survivingBindings.add(ident.bindingName);
    }
  }

  const bindingsObj: Record<string, unknown> = Object.create(null);
  for (const [name, rec] of input.bindings.entries()) {
    if (survivingBindings.has(name)) {
      bindingsObj[name] = cloneJson(rec.snapshotRoot);
    }
  }

  const statusObj: Record<string, typeof input.statusByComponentId[string]> = Object.create(null);
  for (const key of Object.keys(input.statusByComponentId)) {
    if (!substitutedIdSet.has(key)) {
      statusObj[key] = input.statusByComponentId[key]!;
    }
  }

  const createSurface: A2uiCreateSurfaceMessage = {
    version: "1.0",
    createSurface: {
      surfaceId: `${input.itemId}.r${input.rev}`,
      catalogId: input.defaultCatalogId,
      sendDataModel: false,
      components: projectedComponents,
      dataModel: {
        bindings: bindingsObj,
        status: statusObj,
        ui: cloneJson(input.uiInitial),
      },
    },
  };

  return {
    kind: "surface",
    rev: input.rev,
    substitutedBlocks,
    createSurface,
  };
}
