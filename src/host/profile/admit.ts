import { validatePayloadDepthAndPaths } from "../admission/pointer.ts";
import {
  collectTemplateReachableIds,
  validateSurfaceTopology,
  type TopologyEntry,
} from "../admission/topology.ts";
import {
  describeUntrustedValue,
  isPlainObject,
  type AdmissionError,
  type ComponentInstance,
  type RegisteredCatalog,
} from "../admission/types.ts";
import { validateV1Component } from "../admission/v1-validator.ts";
import { checkHostBoundSyntax, resolveAndAdmitBindings, type ResolvedComponentEntry } from "./bindings.ts";
import { checkComponentChannelRules, checkModelChannelMembers } from "./channel.ts";
import {
  checkCollectedTextFieldsAreStrings,
  filterModelTextFields,
  findNestedFunctionCall,
  runCheckTextForFields,
  type CheckedTextField,
} from "./text.ts";
import type { AdmitOptions, AdmitResult, BindingSourceRef, ModelSubmission } from "./types.ts";

/**
 * The catalog a component names (its `@catalogId`, else the default): `schema_invalid` for a
 * malformed id, `catalog_not_installed` for a catalog the item does not install. Admission and
 * `HostSurfaceItem.restore` share this lookup.
 */
export function lookupComponentCatalog(
  comp: ComponentInstance,
  pointer: string,
  catalogs: ReadonlyMap<string, RegisteredCatalog>,
  defaultCatalogId: string,
):
  | { readonly ok: true; readonly catalog: RegisteredCatalog }
  | { readonly ok: false; readonly error: AdmissionError } {
  const rawCatalogId = Object.hasOwn(comp, "@catalogId") ? comp["@catalogId"] : defaultCatalogId;
  if (typeof rawCatalogId !== "string" || rawCatalogId.length === 0) {
    return {
      ok: false,
      error: {
        code: "schema_invalid",
        pointer: `${pointer}/@catalogId`,
        message: `Component ${describeUntrustedValue(comp.id)} has an invalid "@catalogId" (must be a non-empty string)`,
      },
    };
  }
  const catalog = catalogs.get(rawCatalogId);
  if (catalog === undefined) {
    return {
      ok: false,
      error: {
        code: "catalog_not_installed",
        pointer: `${pointer}/@catalogId`,
        message: `Catalog "${rawCatalogId}" is not installed for this item`,
      },
    };
  }
  return { ok: true, catalog };
}

/**
 * Strict A2UI v1.0 + ADR-068 D3 Host-binding profile admission (O2 (c)).
 * Runs identically on create and every edit across Node, Bun, workerd and QuickJS.
 */
export function admitModelSubmission(
  submission: unknown,
  options: AdmitOptions,
): AdmitResult {
  const profileEnabled = options.profileEnabled ?? true;
  const errors: AdmissionError[] = [];

  if (profileEnabled && typeof options.checkText !== "function") {
    return {
      ok: false,
      errors: [
        {
          code: "schema_invalid",
          pointer: "",
          message: "checkText hook is required when the host-binding profile is enabled",
        },
      ],
    };
  }

  for (const error of checkModelChannelMembers(submission, options.policy)) errors.push(error);
  if (errors.length > 0) return { ok: false, errors };

  const depthHit = validatePayloadDepthAndPaths(submission, 0, "", false);
  if (depthHit !== null) {
    return {
      ok: false,
      errors: [{ code: depthHit.code, pointer: depthHit.pointer, message: depthHit.message }],
    };
  }

  const payload = submission as ModelSubmission;
  if (!Array.isArray(payload.components) || payload.components.length === 0) {
    return {
      ok: false,
      errors: [
        {
          code: "schema_invalid",
          pointer: "/components",
          message: "components must be a non-empty array",
        },
      ],
    };
  }
  if (payload.bindings !== undefined && !isPlainObject(payload.bindings)) {
    return {
      ok: false,
      errors: [
        {
          code: "schema_invalid",
          pointer: "/bindings",
          message: "bindings must be an object map",
        },
      ],
    };
  }
  const submittedBindings: Readonly<Record<string, BindingSourceRef>> = payload.bindings ?? {};

  if (!options.catalogs.has(options.defaultCatalogId)) {
    return {
      ok: false,
      errors: [
        {
          code: "catalog_not_installed",
          pointer: "",
          message: `Default catalog "${options.defaultCatalogId}" is not installed`,
        },
      ],
    };
  }

  const components: ComponentInstance[] = [];
  const resolvedEntries: Array<ResolvedComponentEntry & { readonly textFields: readonly CheckedTextField[] }> = [];
  const topologyMap = new Map<string, TopologyEntry>();
  const seenIds = new Set<string>();

  for (let i = 0; i < payload.components.length; i += 1) {
    const rawComp = payload.components[i];
    const ptr = `/components/${i}`;

    if (!isPlainObject(rawComp)) {
      errors.push({ code: "schema_invalid", pointer: ptr, message: "Component must be an object" });
      continue;
    }

    const comp = rawComp as ComponentInstance;
    if (typeof comp.id === "string" && comp.id.length > 0) {
      if (seenIds.has(comp.id)) {
        errors.push({
          code: "schema_invalid",
          pointer: `${ptr}/id`,
          message: `Duplicate component id "${comp.id}"`,
        });
        continue;
      }
      seenIds.add(comp.id);
    }

    // D3.4 catalog lookup before v1 schema validation so exact `catalog_not_installed` fires first.
    const lookup = lookupComponentCatalog(comp, ptr, options.catalogs, options.defaultCatalogId);
    if (!lookup.ok) {
      errors.push(lookup.error);
      continue;
    }
    const targetCatalog = lookup.catalog;
    const def = typeof comp.component === "string" ? targetCatalog.components.get(comp.component) : undefined;

    // D3.4 envelope & input binding checks (fire exact ADR codes before generic schema errors).
    const preErrCount = errors.length;
    checkComponentChannelRules(
      comp,
      def,
      targetCatalog.definition,
      ptr,
      options.policy,
      profileEnabled,
      errors,
    );

    // D3.5 report presentation allows zero function calls anywhere.
    if (profileEnabled && options.presentation === "report") {
      const fnPtr = findNestedFunctionCall(comp, ptr);
      if (fnPtr !== null) {
        errors.push({
          code: "binding_function",
          pointer: fnPtr,
          message: 'Function calls ("@call") are forbidden in "report" presentation',
        });
      }
    }

    if (profileEnabled && def?.hostBound) {
      checkHostBoundSyntax(comp, def.hostBound, ptr, errors);
    }

    // Strict A2UI v1.0 schema & nested-call validation (O2 (c)) with single-pass text capture.
    const v1Res = validateV1Component(comp, {
      catalogs: options.catalogs,
      surfaceDefaultCatalogId: options.defaultCatalogId,
      config: options.validationConfig,
      pointer: ptr,
      collectText: profileEnabled,
    });

    const textFields =
      profileEnabled && def
        ? filterModelTextFields(comp, def, ptr, v1Res.textMatches ?? [])
        : [];
    if (profileEnabled && def) {
      const preTextPtrs = new Set(errors.slice(preErrCount).map((e) => e.pointer));
      checkCollectedTextFieldsAreStrings(textFields, errors, preTextPtrs);
    }

    if (!v1Res.ok) {
      // Avoid duplicating an error at the same pointer already classified by a sharper D3 code.
      const existingPtrs = new Set(errors.slice(preErrCount).map((e) => e.pointer));
      for (const err of v1Res.errors) {
        if (!existingPtrs.has(err.pointer)) {
          errors.push({ code: err.code, pointer: err.pointer, message: err.message });
        }
      }
      continue;
    }

    if (errors.length > preErrCount || !v1Res.def) {
      continue;
    }

    components.push(v1Res.component);
    resolvedEntries.push({
      index: i,
      comp: v1Res.component,
      catalog: v1Res.catalog,
      def: v1Res.def,
      textFields,
    });
    topologyMap.set(v1Res.component.id, {
      comp: v1Res.component,
      pointer: ptr,
      def: v1Res.def,
    });
  }

  if (errors.length > 0) return { ok: false, errors };

  // Strict A2UI v1.0 topology check (root, cycles, self-refs, dangling refs, depth <= 50, orphans).
  const topoErrors = validateSurfaceTopology(topologyMap, {
    config: options.validationConfig,
    rootPointer: "/components",
  });
  if (topoErrors.length > 0) {
    return {
      ok: false,
      errors: topoErrors.map((e) => ({ code: e.code, pointer: e.pointer, message: e.message })),
    };
  }

  // D3.2: reject any Host-bound component reachable inside a template ChildList.
  if (profileEnabled) {
    const templateReachable = collectTemplateReachableIds(topologyMap);
    for (const entry of resolvedEntries) {
      if (entry.def.hostBound && templateReachable.has(entry.comp.id)) {
        errors.push({
          code: "binding_template",
          pointer: `/components/${entry.index}`,
          message: `Host-bound component "${entry.comp.id}" cannot appear inside a template`,
        });
      }
    }
    if (errors.length > 0) return { ok: false, errors };
  }

  // D3.3 & D3.7: resolve bindings, enforce trust policy, closed snapshot validator, and immutability.
  const bindingRes = profileEnabled
    ? resolveAndAdmitBindings({
        resolvedEntries,
        submittedBindings,
        prior: options.prior,
        resolver: options.resolver,
        trustedSources: options.trustedSources,
        snapshotValidators: options.snapshotValidators,
        projectSnapshot: options.projectSnapshot,
      })
    : {
        bindings: new Map(),
        hostBoundByComponentId: new Map(),
        errors: [],
      };
  if (bindingRes.errors.length > 0) return { ok: false, errors: bindingRes.errors };

  if (options.onBeforeTextCheck) {
    const proceed = options.onBeforeTextCheck({
      components,
      bindings: bindingRes.bindings,
      hostBoundByComponentId: bindingRes.hostBoundByComponentId,
    });
    if (!proceed) {
      return {
        ok: false,
        errors: [
          {
            code: "text_rejected",
            pointer: "",
            message: "Submission rejected before text check",
          },
        ],
      };
    }
  }

  // D3.5: run checkText on EVERY model-written string field captured during schema validation.
  if (profileEnabled && options.checkText) {
    for (const entry of resolvedEntries) {
      const hb = entry.def.hostBound;
      let ownBinding;
      if (hb) {
        const identity = bindingRes.hostBoundByComponentId.get(entry.comp.id)!;
        const record = bindingRes.bindings.get(identity.bindingName)!;
        ownBinding = {
          bindingName: identity.bindingName,
          componentType: identity.component,
          catalogId: identity.catalogId,
          sourceId: record.sourceId,
          snapshotRoot: record.snapshotRoot,
          evidencePointers: hb.evidence,
        };
      }
      runCheckTextForFields({
        comp: entry.comp,
        fields: entry.textFields,
        presentation: options.presentation,
        checkText: options.checkText,
        ownBinding,
        errors,
      });
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    components,
    bindings: bindingRes.bindings,
    hostBoundByComponentId: bindingRes.hostBoundByComponentId,
  };
}
