import {
  extractComponentChildren,
  type ComponentInstance,
  type RegisteredCatalog,
  type RegisteredComponent,
} from "../admission/index.ts";
import type {
  ComponentKindClass,
  Presentation,
  PresentationError,
  PresentationLimits,
  PresentationPolicy,
  PresentationsConfig,
  ReportRoleSets,
} from "./types.ts";

export const DEFAULT_LAYOUT_COMPONENTS: ReadonlySet<string> = new Set([
  "Column",
  "Row",
  "Card",
  "Tabs",
  "List",
]);

export const DEFAULT_NARRATIVE_COMPONENTS: ReadonlySet<string> = new Set(["Narrative"]);
export const DEFAULT_CALLOUT_COMPONENTS: ReadonlySet<string> = new Set(["Callout"]);
export const DEFAULT_FILTER_COMPONENTS: ReadonlySet<string> = new Set(["FilterBar"]);

export const DEFAULT_REPORT_ROLE_SETS: ReportRoleSets = Object.freeze({
  layout: DEFAULT_LAYOUT_COMPONENTS,
  narrative: DEFAULT_NARRATIVE_COMPONENTS,
  callout: DEFAULT_CALLOUT_COMPONENTS,
  filter: DEFAULT_FILTER_COMPONENTS,
});

const UTF8_ENCODER = new TextEncoder();

/** UTF-8 byte length using standard Web `TextEncoder` (identical on Node, Bun, workerd). */
export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/**
 * Classifies a component strictly from its registered catalog's D3.1
 * `metadata.extensions.com_aimpact_genui.hostBound` declaration (ADR-068 D5).
 * Returns `undefined` when the catalog or component is not registered.
 */
export function classifyComponentKind(
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  catalogId: string,
  componentName: string,
): ComponentKindClass | undefined {
  const def = catalogs.get(catalogId)?.components.get(componentName);
  if (!def) return undefined;
  return def.hostBound?.hostBound === true ? "host_bound" : "model_filled";
}

/** Returns true iff the component is declared `hostBound: true` in its registered catalog (D3.1). */
export function isHostBoundComponent(
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  catalogId: string,
  componentName: string,
): boolean {
  return classifyComponentKind(catalogs, catalogId, componentName) === "host_bound";
}

/** Resolves effective report role sets by merging optional app overrides with standard defaults. */
export function resolveReportRoleSets(overrides?: Partial<ReportRoleSets>): ReportRoleSets {
  if (!overrides) return DEFAULT_REPORT_ROLE_SETS;
  return {
    layout: overrides.layout ?? DEFAULT_REPORT_ROLE_SETS.layout,
    narrative: overrides.narrative ?? DEFAULT_REPORT_ROLE_SETS.narrative,
    callout: overrides.callout ?? DEFAULT_REPORT_ROLE_SETS.callout,
    filter: overrides.filter ?? DEFAULT_REPORT_ROLE_SETS.filter,
  };
}

function matchesComponentSet(
  set: ReadonlySet<string>,
  catalogId: string,
  componentName: string,
): boolean {
  return set.has(componentName) || set.has(`${catalogId}#${componentName}`);
}

export function isNarrativeOrCalloutComponent(
  catalogId: string,
  componentName: string,
  roles: ReportRoleSets = DEFAULT_REPORT_ROLE_SETS,
): boolean {
  return (
    matchesComponentSet(roles.narrative, catalogId, componentName) ||
    matchesComponentSet(roles.callout, catalogId, componentName)
  );
}

export function isFilterComponent(
  catalogId: string,
  componentName: string,
  roles: ReportRoleSets = DEFAULT_REPORT_ROLE_SETS,
): boolean {
  return matchesComponentSet(roles.filter, catalogId, componentName);
}

export function isLayoutComponent(
  catalogId: string,
  componentName: string,
  roles: ReportRoleSets = DEFAULT_REPORT_ROLE_SETS,
): boolean {
  return matchesComponentSet(roles.layout, catalogId, componentName);
}

function assertValidLimit(name: string, value: number | undefined, min = 0): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(
      `Presentation limit "${name}" must be an integer >= ${min}, received ${String(value)}`,
    );
  }
}

/**
 * Validates and constructs a `PresentationPolicy` from application configuration.
 * Fails closed if any configured limit is not a valid non-negative integer.
 */
export function createPresentationPolicy(
  presentation: Presentation,
  options: {
    readonly limits?: PresentationLimits;
    readonly allowedComponents?: ReadonlySet<string>;
    readonly reportRoles?: Partial<ReportRoleSets>;
  } = {},
): PresentationPolicy {
  const limits: PresentationLimits = options.limits ?? {};
  assertValidLimit("maxComponents", limits.maxComponents, 1);
  assertValidLimit("maxHostBoundBlocks", limits.maxHostBoundBlocks, 0);
  assertValidLimit("maxNewBindingsPerTurn", limits.maxNewBindingsPerTurn, 0);
  assertValidLimit("maxPayloadBytes", limits.maxPayloadBytes, 1);
  assertValidLimit("maxDepth", limits.maxDepth, 1);
  assertValidLimit("maxFilters", limits.maxFilters, 0);
  assertValidLimit("maxFilterOptions", limits.maxFilterOptions, 1);
  assertValidLimit("maxItemsPerTurn", limits.maxItemsPerTurn, 0);
  assertValidLimit("maxEditsPerTurn", limits.maxEditsPerTurn, 0);
  assertValidLimit("maxEditsPerItem", limits.maxEditsPerItem, 0);
  assertValidLimit("maxRevsPerItem", limits.maxRevsPerItem, 1);
  assertValidLimit("maxAttemptsPerBlock", limits.maxAttemptsPerBlock, 1);

  return {
    presentation,
    limits: { ...limits },
    ...(options.allowedComponents !== undefined
      ? { allowedComponents: new Set(options.allowedComponents) }
      : {}),
    ...(options.reportRoles !== undefined ? { reportRoles: { ...options.reportRoles } } : {}),
  };
}

/** Selects the active policy from a two-presentation config (`card` vs `report`). */
export function getPresentationPolicy(
  config: PresentationsConfig,
  presentation: Presentation,
): PresentationPolicy {
  return presentation === "report" ? config.report : config.card;
}

/**
 * Checks whether one registered component is permitted in `policy` (ADR-068 D3.6).
 * In `report` presentation, non-Host-bound components must belong to layout, narrative,
 * callout, or filter roles; `allowedComponents` may narrow further in either presentation.
 */
export function isComponentAllowedInPresentation(
  catalogId: string,
  def: RegisteredComponent,
  policy: PresentationPolicy,
): boolean {
  const isHostBound = def.hostBound?.hostBound === true;

  if (policy.presentation === "report" && !isHostBound) {
    const roles = resolveReportRoleSets(policy.reportRoles);
    const inReportRoles =
      matchesComponentSet(roles.layout, catalogId, def.name) ||
      matchesComponentSet(roles.narrative, catalogId, def.name) ||
      matchesComponentSet(roles.callout, catalogId, def.name) ||
      matchesComponentSet(roles.filter, catalogId, def.name);
    if (!inReportRoles) return false;
  }

  if (policy.allowedComponents !== undefined) {
    return matchesComponentSet(policy.allowedComponents, catalogId, def.name);
  }

  return true;
}

/**
 * Validates every registered component in `components` against `policy`.
 * Unknown catalogs/components are left to strict A2UI admission (`catalog_not_installed` /
 * `schema_invalid`) so sharper protocol errors take precedence.
 */
export function checkPresentationComponents(
  components: readonly ComponentInstance[],
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  defaultCatalogId: string,
  policy: PresentationPolicy,
): PresentationError[] {
  const errors: PresentationError[] = [];
  for (let i = 0; i < components.length; i += 1) {
    const comp = components[i]!;
    if (typeof comp.component !== "string") continue;
    const catId = typeof comp["@catalogId"] === "string" ? comp["@catalogId"] : defaultCatalogId;
    const def = catalogs.get(catId)?.components.get(comp.component);
    if (!def) continue;

    if (!isComponentAllowedInPresentation(catId, def, policy)) {
      errors.push({
        code: "presentation_disallowed",
        pointer: `/components/${i}/component`,
        message: `Component "${comp.component}" is not allowed in "${policy.presentation}" presentation`,
      });
    }
  }
  return errors;
}

function layoutChildIdsOf(comp: ComponentInstance, def: RegisteredComponent | undefined): string[] {
  if (!def) return [];
  const refs = extractComponentChildren(comp, def.childRefs, "");
  const out: string[] = [];
  for (const ref of refs) {
    // Guard against future catalogs declaring `citations` with `$ref: ComponentId`.
    if (ref.fieldPath === "citations" || ref.fieldPath.startsWith("citations[")) continue;
    out.push(ref.childId);
  }
  return out;
}

/**
 * Enforces configured structural limits on an admitted surface (`maxComponents`,
 * `maxHostBoundBlocks`, `maxDepth`, `maxFilters`, `maxFilterOptions`).
 */
export function checkSurfaceStructuralLimits(params: {
  readonly components: readonly ComponentInstance[];
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly defaultCatalogId: string;
  readonly policy: PresentationPolicy;
}): PresentationError[] {
  const { components, catalogs, defaultCatalogId, policy } = params;
  const { limits } = policy;
  const roles = resolveReportRoleSets(policy.reportRoles);
  const errors: PresentationError[] = [];

  if (limits.maxComponents !== undefined && components.length > limits.maxComponents) {
    errors.push({
      code: "limit_exceeded",
      pointer: "/components",
      message: `Component count ${components.length} exceeds ${policy.presentation} limit (${limits.maxComponents})`,
    });
  }

  let hostBoundCount = 0;
  let filterCount = 0;
  const byId = new Map<string, { readonly index: number; readonly comp: ComponentInstance; readonly def?: RegisteredComponent }>();

  for (let i = 0; i < components.length; i += 1) {
    const comp = components[i]!;
    const catId = comp["@catalogId"] ?? defaultCatalogId;
    const def = catalogs.get(catId)?.components.get(comp.component);
    byId.set(comp.id, { index: i, comp, def });

    if (def?.hostBound?.hostBound === true) {
      hostBoundCount += 1;
      if (limits.maxHostBoundBlocks !== undefined && hostBoundCount > limits.maxHostBoundBlocks) {
        errors.push({
          code: "limit_exceeded",
          pointer: `/components/${i}`,
          message: `Host-bound block count exceeds ${policy.presentation} limit (${limits.maxHostBoundBlocks})`,
        });
      }
    }

    if (isFilterComponent(catId, comp.component, roles)) {
      filterCount += 1;
      if (limits.maxFilters !== undefined && filterCount > limits.maxFilters) {
        errors.push({
          code: "limit_exceeded",
          pointer: `/components/${i}`,
          message: `Filter count exceeds ${policy.presentation} limit (${limits.maxFilters})`,
        });
      }
      if (
        limits.maxFilterOptions !== undefined &&
        Array.isArray(comp.options) &&
        comp.options.length > limits.maxFilterOptions
      ) {
        errors.push({
          code: "limit_exceeded",
          pointer: `/components/${i}/options`,
          message: `Filter "${comp.id}" has ${comp.options.length} options, exceeding limit (${limits.maxFilterOptions})`,
        });
      }
    }
  }

  if (limits.maxDepth !== undefined && byId.has("root")) {
    const maxAllowedDepth = limits.maxDepth;
    const stack: { readonly id: string; readonly depth: number }[] = [{ id: "root", depth: 1 }];
    const bestDepth = new Map<string, number>();

    while (stack.length > 0) {
      const current = stack.pop()!;
      const entry = byId.get(current.id);
      if (!entry) continue;
      if (current.depth > maxAllowedDepth) {
        errors.push({
          code: "limit_exceeded",
          pointer: `/components/${entry.index}`,
          message: `Component "${entry.comp.id}" at depth ${current.depth} exceeds ${policy.presentation} maxDepth (${maxAllowedDepth})`,
        });
        break;
      }
      const prev = bestDepth.get(current.id);
      if (prev !== undefined && prev >= current.depth) continue;
      bestDepth.set(current.id, current.depth);

      for (const childId of layoutChildIdsOf(entry.comp, entry.def)) {
        stack.push({ id: childId, depth: current.depth + 1 });
      }
    }
  }

  return errors;
}

/** Checks serialized UTF-8 byte size against `policy.limits.maxPayloadBytes`. */
export function checkPayloadBytesLimit(
  payload: unknown,
  policy: PresentationPolicy,
  pointer = "",
): PresentationError | null {
  const maxBytes = policy.limits.maxPayloadBytes;
  if (maxBytes === undefined) return null;
  const bytes = utf8ByteLength(JSON.stringify(payload ?? null));
  if (bytes > maxBytes) {
    return {
      code: "limit_exceeded",
      pointer,
      message: `Payload size ${bytes} bytes exceeds ${policy.presentation} maxPayloadBytes (${maxBytes})`,
    };
  }
  return null;
}
