import {
  FORBIDDEN_DATA_PATH_SEGMENTS,
  isStrictJsonPointer,
  joinPointer,
  snapshotDigest,
  unescapePointerToken,
} from "../admission/pointer.ts";
import {
  isPlainObject,
  type AdmissionError,
  type ComAimpactGenuiHostBoundDeclaration,
  type ComponentInstance,
  type RegisteredCatalog,
  type RegisteredComponent,
} from "../admission/types.ts";
import type {
  AdmittedBindingRecord,
  BindingResolver,
  BindingSourceRef,
  HostBoundIdentity,
  PriorSurfaceState,
  SnapshotProjectionResult,
  SnapshotValidator,
} from "./types.ts";

const BINDING_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Parses and validates an ADR-068 D3.2 Host-bound data prop path:
 * - Strict RFC 6901 JSON Pointer (rejects invalid escapes like `~2`)
 * - Exactly `/bindings/<name>` with no sub-paths
 * - `<name>` matches `^[A-Za-z0-9_-]{1,64}$` AFTER RFC 6901 unescaping
 */
export function parseHostBindingPath(
  path: string,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string } {
  if (!isStrictJsonPointer(path)) {
    return {
      ok: false,
      reason: `Binding path "${path}" must be a valid RFC 6901 JSON Pointer "/bindings/<name>"`,
    };
  }
  const segments = path.slice(1).split("/").map(unescapePointerToken);
  if (segments.length !== 2 || segments[0] !== "bindings") {
    return {
      ok: false,
      reason: `Binding path "${path}" must be exactly /bindings/<name> with no sub-paths`,
    };
  }
  const name = segments[1]!;
  if (!BINDING_NAME_RE.test(name) || FORBIDDEN_DATA_PATH_SEGMENTS.has(name)) {
    return {
      ok: false,
      reason: `Binding name "${name}" must match ^[A-Za-z0-9_-]{1,64}$ and must not be a reserved segment`,
    };
  }
  return { ok: true, name };
}

/**
 * Enforces ADR-068 D3.2 syntax on a single Host-bound component:
 * - dataProp is strictly `{"@path": "/bindings/<name>"}` (no literal, bare `{path}`, extra keys, or `@call`)
 * - no model-written `@accessibility.label` or `@accessibility.description`
 * - `@accessibility.hidden` is literal boolean only
 */
export function checkHostBoundSyntax(
  comp: ComponentInstance,
  hostBound: ComAimpactGenuiHostBoundDeclaration,
  compPtr: string,
  errors: AdmissionError[],
): void {
  const dataProp = hostBound.dataProp;
  const dataVal = comp[dataProp];
  const dataPtr = joinPointer(compPtr, dataProp);

  if (isPlainObject(dataVal) && (Object.hasOwn(dataVal, "@call") || Object.hasOwn(dataVal, "call"))) {
    errors.push({
      code: "binding_function",
      pointer: dataPtr,
      message: `Host-bound data prop "${dataProp}" cannot use a function call`,
    });
  } else if (
    !isPlainObject(dataVal) ||
    !Object.hasOwn(dataVal, "@path") ||
    Object.keys(dataVal).length !== 1 ||
    typeof dataVal["@path"] !== "string"
  ) {
    errors.push({
      code: "binding_shape",
      pointer: dataPtr,
      message: `Host-bound data prop "${dataProp}" must be exactly {"@path": string}`,
    });
  } else {
    const parsed = parseHostBindingPath(dataVal["@path"]);
    if (!parsed.ok) {
      errors.push({
        code: "binding_path",
        pointer: `${dataPtr}/@path`,
        message: parsed.reason,
      });
    }
  }

  if (comp["@accessibility"] !== undefined) {
    const a11y = comp["@accessibility"];
    if (!isPlainObject(a11y)) {
      errors.push({
        code: "schema_invalid",
        pointer: `${compPtr}/@accessibility`,
        message: "@accessibility must be an object",
      });
    } else {
      if (a11y.label !== undefined) {
        errors.push({
          code: "accessibility_model_text",
          pointer: `${compPtr}/@accessibility/label`,
          message: "Model cannot write @accessibility.label on a Host-bound component",
        });
      }
      if (a11y.description !== undefined) {
        errors.push({
          code: "accessibility_model_text",
          pointer: `${compPtr}/@accessibility/description`,
          message: "Model cannot write @accessibility.description on a Host-bound component",
        });
      }
      if (a11y.hidden !== undefined && typeof a11y.hidden !== "boolean") {
        errors.push({
          code: "binding_shape",
          pointer: `${compPtr}/@accessibility/hidden`,
          message: "@accessibility.hidden on a Host-bound component must be a literal boolean",
        });
      }
    }
  }
}

export interface ResolvedComponentEntry {
  readonly index: number;
  readonly comp: ComponentInstance;
  readonly catalog: RegisteredCatalog;
  readonly def: RegisteredComponent;
}

export function snapshotValidatorKey(catalogId: string, componentName: string): string {
  return `${catalogId}#${componentName}`;
}

export interface ResolveBindingsParams {
  readonly resolvedEntries: readonly ResolvedComponentEntry[];
  readonly submittedBindings: Readonly<Record<string, BindingSourceRef>>;
  readonly prior?: PriorSurfaceState;
  readonly resolver?: BindingResolver;
  readonly trustedSources?: ReadonlySet<string>;
  readonly snapshotValidators?: ReadonlyMap<string, SnapshotValidator>;
  readonly projectSnapshot?: (snapshotRoot: unknown) => SnapshotProjectionResult;
}

export interface ResolveBindingsResult {
  readonly bindings: Map<string, AdmittedBindingRecord>;
  readonly hostBoundByComponentId: Map<string, HostBoundIdentity>;
  readonly errors: AdmissionError[];
}

/**
 * Enforces ADR-068 D3.3 (resolver, trust policy, closed snapshot validator, store snapshotRoot only,
 * preserve existing bindings without re-resolving across Turns) and D3.7 (Host-bound component id,
 * type, and binding name are immutable after commit).
 */
/**
 * The value admission digests and stores for a resolved snapshot. The validator checks the value
 * as returned first; only then is it projected (when `project` is set), and the projection must
 * pass the same validator. Retry re-admits a rerun snapshot through this function as well.
 */
export function admitSnapshotValue(
  validator: SnapshotValidator,
  snapshotRoot: unknown,
  project?: (snapshotRoot: unknown) => SnapshotProjectionResult,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error?: string } {
  const asReturned = validator(snapshotRoot);
  if (!asReturned.ok) return asReturned;
  if (!project) return { ok: true, value: snapshotRoot };
  const projected = project(snapshotRoot);
  if (!projected.ok) return projected;
  const committed = validator(projected.value);
  if (committed.ok) return projected;
  return { ok: false, error: `Snapshot projection: ${committed.error ?? "failed closed validation"}` };
}

export function resolveAndAdmitBindings(params: ResolveBindingsParams): ResolveBindingsResult {
  const {
    resolvedEntries,
    submittedBindings,
    prior,
    resolver,
    trustedSources,
    snapshotValidators,
    projectSnapshot,
  } = params;

  const errors: AdmissionError[] = [];
  const nextBindings = new Map<string, AdmittedBindingRecord>();
  const hostBoundByComponentId = new Map<string, HostBoundIdentity>();
  const bindingOwnerInSubmit = new Map<
    string,
    { readonly componentId: string; readonly component: string; readonly catalogId: string }
  >();
  const priorBindingOwner = new Map<string, string>();

  // Validate every submitted binding row (name and object shape) upfront, used or unused,
  // before invoking any application resolver.
  let hasInvalidSubmittedBinding = false;
  for (const [bName, refEntry] of Object.entries(submittedBindings)) {
    const bPtr = joinPointer("/bindings", bName);
    if (!BINDING_NAME_RE.test(bName) || FORBIDDEN_DATA_PATH_SEGMENTS.has(bName)) {
      hasInvalidSubmittedBinding = true;
      errors.push({
        code: "binding_path",
        pointer: bPtr,
        message: `Binding name "${bName}" must match ^[A-Za-z0-9_-]{1,64}$ and must not be a reserved segment`,
      });
      continue;
    }
    if (!isPlainObject(refEntry)) {
      hasInvalidSubmittedBinding = true;
      errors.push({
        code: "binding_shape",
        pointer: bPtr,
        message: `Binding "${bName}" entry must be an object`,
      });
    }
  }

  if (prior) {
    for (const [compId, ident] of prior.hostBoundIdentities.entries()) {
      priorBindingOwner.set(ident.bindingName, compId);
    }
    for (const [bName, record] of prior.bindings.entries()) {
      if (Object.hasOwn(submittedBindings, bName)) {
        errors.push({
          code: "identity_immutable",
          pointer: joinPointer("/bindings", bName),
          message: `Existing binding "${bName}" is immutable and cannot be re-submitted or overwritten`,
        });
      }
      nextBindings.set(bName, record);
    }
  }

  // Check D3.7 immutability even if a previously Host-bound id is mutated into a non-Host-bound component.
  if (prior) {
    for (const entry of resolvedEntries) {
      const ptr = `/components/${entry.index}`;
      if (prior.retiredHostBoundIds.has(entry.comp.id)) {
        errors.push({
          code: "identity_immutable",
          pointer: `${ptr}/id`,
          message: `Host-bound component id "${entry.comp.id}" was previously deleted and cannot be reused`,
        });
        continue;
      }
      if (!entry.def.hostBound && prior.hostBoundIdentities.has(entry.comp.id)) {
        errors.push({
          code: "identity_immutable",
          pointer: ptr,
          message: `Host-bound component "${entry.comp.id}" cannot change type to non-Host-bound "${entry.comp.component}"`,
        });
      }
    }
  }

  for (const entry of resolvedEntries) {
    const hb = entry.def.hostBound;
    if (!hb) continue;

    const ptr = `/components/${entry.index}`;
    const dataObj = entry.comp[hb.dataProp] as { "@path": string };
    const parsed = parseHostBindingPath(dataObj["@path"]);
    if (!parsed.ok) continue;
    const bindingName = parsed.name;

    // D3.7 immutability against prior committed identity.
    if (prior) {
      if (prior.retiredHostBoundIds.has(entry.comp.id)) {
        continue; // Already reported above.
      }
      const prevIdentity = prior.hostBoundIdentities.get(entry.comp.id);
      if (
        prevIdentity &&
        (prevIdentity.component !== entry.comp.component ||
          prevIdentity.catalogId !== entry.catalog.catalogId ||
          prevIdentity.bindingName !== bindingName)
      ) {
        errors.push({
          code: "identity_immutable",
          pointer: ptr,
          message: `Host-bound component "${entry.comp.id}" identity (component, catalogId, binding) is immutable after commit`,
        });
        continue;
      }
    }

    // 1:1 binding ownership prevents sharing or type-mismatching bindings across blocks.
    const seenOwner = bindingOwnerInSubmit.get(bindingName);
    if (seenOwner) {
      errors.push({
        code: "binding_shape",
        pointer: joinPointer(ptr, hb.dataProp),
        message:
          seenOwner.component !== entry.comp.component || seenOwner.catalogId !== entry.catalog.catalogId
            ? `Binding "${bindingName}" cannot be used by mismatched component type "${entry.comp.component}"`
            : `Binding "${bindingName}" cannot be shared across multiple Host-bound blocks ("${seenOwner.componentId}" and "${entry.comp.id}")`,
      });
      continue;
    }

    const existingPriorOwner = priorBindingOwner.get(bindingName);
    if (existingPriorOwner !== undefined && existingPriorOwner !== entry.comp.id) {
      errors.push({
        code: "binding_shape",
        pointer: joinPointer(ptr, hb.dataProp),
        message: `Binding "${bindingName}" is owned by Host-bound block "${existingPriorOwner}" and cannot be shared with "${entry.comp.id}"`,
      });
      continue;
    }

    bindingOwnerInSubmit.set(bindingName, {
      componentId: entry.comp.id,
      component: entry.comp.component,
      catalogId: entry.catalog.catalogId,
    });

    let bindingRecord = nextBindings.get(bindingName);
    if (bindingRecord) {
      // Existing binding across Turns: kept without re-resolving; a component type change re-admits
      // through the new component type's closed snapshot validator (ADR-068 D3.3).
      if (
        bindingRecord.componentType !== entry.comp.component ||
        bindingRecord.catalogId !== entry.catalog.catalogId
      ) {
        const validator = snapshotValidators?.get(
          snapshotValidatorKey(entry.catalog.catalogId, entry.comp.component),
        );
        if (!validator) {
          errors.push({
            code: "snapshot_invalid",
            pointer: joinPointer("/bindings", bindingName),
            message: `No closed snapshot validator registered for ${entry.catalog.catalogId}#${entry.comp.component}`,
          });
          continue;
        }
        const recheck = validator(bindingRecord.snapshotRoot);
        if (!recheck.ok) {
          errors.push({
            code: "snapshot_invalid",
            pointer: joinPointer("/bindings", bindingName),
            message:
              recheck.error ??
              `Existing binding "${bindingName}" failed snapshot re-admission for ${entry.comp.component}`,
          });
          continue;
        }
        bindingRecord = {
          ...bindingRecord,
          componentType: entry.comp.component,
          catalogId: entry.catalog.catalogId,
        };
        nextBindings.set(bindingName, bindingRecord);
      }
    } else {
      if (!Object.hasOwn(submittedBindings, bindingName)) {
        errors.push({
          code: "binding_path",
          pointer: `${joinPointer(ptr, hb.dataProp)}/@path`,
          message: `Binding "${bindingName}" is not present in the submitted binding table`,
        });
        continue;
      }

      if (hasInvalidSubmittedBinding) {
        continue;
      }

      const refEntry = submittedBindings[bindingName]!;
      if (!resolver) {
        errors.push({
          code: "binding_unavailable",
          pointer: joinPointer("/bindings", bindingName),
          message: "No binding resolver configured for Host-bound admission",
        });
        continue;
      }

      const resolved = resolver(refEntry, bindingName);
      if (!resolved.ok) {
        errors.push({
          code: "binding_unavailable",
          pointer: joinPointer("/bindings", bindingName),
          message: resolved.reason ?? `Resolver rejected binding "${bindingName}"`,
        });
        continue;
      }

      if (!trustedSources || !trustedSources.has(resolved.sourceId)) {
        errors.push({
          code: "source_untrusted",
          pointer: joinPointer("/bindings", bindingName),
          message: `Source "${resolved.sourceId}" is not in the application's trust policy`,
        });
        continue;
      }

      const validator = snapshotValidators?.get(
        snapshotValidatorKey(entry.catalog.catalogId, entry.comp.component),
      );
      if (!validator) {
        errors.push({
          code: "snapshot_invalid",
          pointer: joinPointer("/bindings", bindingName),
          message: `No closed snapshot validator registered for ${entry.catalog.catalogId}#${entry.comp.component}`,
        });
        continue;
      }

      const admittedSnapshot = admitSnapshotValue(validator, resolved.snapshotRoot, projectSnapshot);
      if (!admittedSnapshot.ok) {
        errors.push({
          code: "snapshot_invalid",
          pointer: joinPointer("/bindings", bindingName),
          message:
            admittedSnapshot.error ?? `Snapshot failed closed validation for ${entry.comp.component}`,
        });
        continue;
      }

      // Store ONLY snapshotRoot (D3.3), never raw tool output.
      const snapshotRoot = admittedSnapshot.value;
      bindingRecord = {
        bindingName,
        componentType: entry.comp.component,
        catalogId: entry.catalog.catalogId,
        sourceId: resolved.sourceId,
        snapshotRoot,
        digest: snapshotDigest(snapshotRoot),
      };
      nextBindings.set(bindingName, bindingRecord);
    }

    hostBoundByComponentId.set(entry.comp.id, {
      component: entry.comp.component,
      catalogId: entry.catalog.catalogId,
      bindingName,
    });
  }

  // Keep only bindings referenced by committed Host-bound components.
  const referencedNames = new Set(
    Array.from(hostBoundByComponentId.values()).map((v) => v.bindingName),
  );
  for (const name of Array.from(nextBindings.keys())) {
    if (!referencedNames.has(name)) {
      nextBindings.delete(name);
    }
  }

  return { bindings: nextBindings, hostBoundByComponentId, errors };
}
