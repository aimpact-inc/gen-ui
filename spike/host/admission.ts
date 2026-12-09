import { checkFilterEmptyContainers } from "./select.ts";
import {
  joinPointer,
  unescapePointerToken,
  validateValueAgainstSchema,
} from "./schema-interpreter.ts";
import type {
  AdmissionError,
  AdmittedBindingRecord,
  BindingResolver,
  BindingSourceRef,
  CatalogPolicy,
  ComponentInstance,
  DomainComponentAdapter,
  EvidenceNumber,
  Presentation,
  RegisteredCatalog,
  RegisteredComponent,
  TextCheckHook,
} from "./types.ts";

const BINDING_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const COMPONENT_COMMON_KEYS = new Set(["id", "@catalogId", "@accessibility", "@metadata", "@checks"]);
const FORBIDDEN_TOP_ENVELOPE_KEYS = new Map<
  string,
  { policyKey: NonNullable<CatalogPolicy["allowedMembers"]> extends ReadonlySet<infer K> ? K : never; code: AdmissionError["code"] }
>([
  ["updateDataModel", { policyKey: "updateDataModel", code: "data_model_write" }],
  ["dataModel", { policyKey: "createSurface.dataModel", code: "data_model_write" }],
  ["callRendererFunction", { policyKey: "callRendererFunction", code: "member_not_allowed" }],
  ["agentFunctionResponse", { policyKey: "agentFunctionResponse", code: "member_not_allowed" }],
]);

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

const NON_TEXT_STRING_PROPS = new Set([
  "id",
  "component",
  "child",
  "filterId",
  "defaultValue",
  "missingCatalogId",
  "missingComponent",
  "locale",
  "convention",
  "tone",
]);

const INPUT_BINDING_COMPONENTS: Readonly<Record<string, string>> = {
  ChoicePicker: "value",
  TextField: "value",
  CheckBox: "value",
  Slider: "value",
  DateTimeInput: "value",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Stable canonical JSON serializer for deterministic snapshot digests (no Node crypto required). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Deterministic FNV-1a 64-bit hex digest over canonical JSON (works identically across Node/Bun/workerd/QuickJS). */
export function snapshotDigest(value: unknown): string {
  const input = canonicalJson(value);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

export function parseHostBindingPath(path: string): { ok: true; name: string } | { ok: false; reason: string } {
  if (!path.startsWith("/")) {
    return { ok: false, reason: `Binding path "${path}" must start with "/bindings/"` };
  }
  const rawSegments = path.slice(1).split("/");
  const segments = rawSegments.map(unescapePointerToken);
  if (segments.length !== 2 || segments[0] !== "bindings") {
    return { ok: false, reason: `Binding path "${path}" must be exactly /bindings/<name> with no sub-paths` };
  }
  const name = segments[1]!;
  if (!BINDING_NAME_RE.test(name)) {
    return { ok: false, reason: `Binding name "${name}" must match ^[A-Za-z0-9_-]{1,64}$ after RFC 6901 unescaping` };
  }
  return { ok: true, name };
}

export function parseUiInputPath(
  path: string,
): { ok: true } | { ok: false; code: "data_model_write" | "input_path_outside_ui"; reason: string } {
  if (!path.startsWith("/")) {
    return { ok: false, code: "input_path_outside_ui", reason: `Input path "${path}" must be under /ui/` };
  }
  const segments = path.slice(1).split("/").map(unescapePointerToken);
  if (segments[0] === "bindings" || segments[0] === "status") {
    return {
      ok: false,
      code: "data_model_write",
      reason: `Input binding "${path}" cannot target Host-owned /${segments[0]} subtree`,
    };
  }
  if (segments.length < 2 || segments[0] !== "ui" || segments.some((s) => s.length === 0)) {
    return { ok: false, code: "input_path_outside_ui", reason: `Input path "${path}" must be under /ui/<key>` };
  }
  return { ok: true };
}

function findNestedFunctionCall(value: unknown, pointer: string): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findNestedFunctionCall(value[i], joinPointer(pointer, i));
      if (hit !== null) return hit;
    }
    return null;
  }
  if (isRecord(value)) {
    if ("@call" in value || ("call" in value && "args" in value)) {
      return pointer;
    }
    for (const [key, child] of Object.entries(value)) {
      const hit = findNestedFunctionCall(child, joinPointer(pointer, key));
      if (hit !== null) return hit;
    }
  }
  return null;
}

function collectTemplateReachableIds(components: readonly ComponentInstance[]): Set<string> {
  const byId = new Map<string, ComponentInstance>();
  for (const c of components) {
    if (typeof c.id === "string") byId.set(c.id, c);
  }
  const roots: string[] = [];
  for (const c of components) {
    if (isRecord(c.children) && typeof c.children.componentId === "string") {
      roots.push(c.children.componentId);
    }
  }
  const reachable = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const comp = byId.get(id);
    if (!comp) continue;
    if (typeof comp.child === "string") stack.push(comp.child);
    if (Array.isArray(comp.children)) {
      for (const childId of comp.children) {
        if (typeof childId === "string") stack.push(childId);
      }
    } else if (isRecord(comp.children) && typeof comp.children.componentId === "string") {
      stack.push(comp.children.componentId);
    }
    if (Array.isArray(comp.tabs)) {
      for (const tab of comp.tabs) {
        if (isRecord(tab) && typeof tab.child === "string") stack.push(tab.child);
      }
    }
  }
  return reachable;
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
    } else if (isRecord(comp.children) && typeof comp.children.componentId === "string") {
      stack.push(comp.children.componentId);
    }
    if (Array.isArray(comp.tabs)) {
      for (const tab of comp.tabs) {
        if (isRecord(tab) && typeof tab.child === "string") stack.push(tab.child);
      }
    }
  }
  return mounted;
}

export interface ModelSubmission {
  readonly components: readonly unknown[];
  readonly bindings?: Readonly<Record<string, BindingSourceRef>>;
  readonly [extraKey: string]: unknown;
}

export interface PriorSurfaceState {
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, AdmittedBindingRecord>;
  readonly hostBoundIdentities: ReadonlyMap<string, { readonly component: string; readonly catalogId: string; readonly bindingName: string }>;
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
  readonly initialStatusOverrides?: ReadonlyMap<string, AdmittedBindingRecord["status"]>;
}

export interface AdmitSuccess {
  readonly ok: true;
  readonly components: readonly ComponentInstance[];
  readonly bindings: Map<string, AdmittedBindingRecord>;
  readonly hostBoundByComponentId: Map<string, { readonly component: string; readonly catalogId: string; readonly bindingName: string }>;
  readonly statusByComponentId: Record<string, AdmittedBindingRecord["status"]>;
}

export type AdmitResult = AdmitSuccess | { readonly ok: false; readonly errors: AdmissionError[] };

/**
 * Validates raw model channel envelopes against the D3.4 allow-list before component admission.
 * Rejects `updateDataModel`, `createSurface.dataModel`, `callRendererFunction`, `agentFunctionResponse`
 * unless explicitly allowed by the app catalog policy.
 */
export function checkModelChannelMembers(
  rawPayload: unknown,
  policy?: CatalogPolicy,
): AdmissionError[] {
  if (!isRecord(rawPayload)) {
    return [{ code: "schema_invalid", pointer: "", message: "Model payload must be an object" }];
  }
  const allowed = policy?.allowedMembers ?? new Set();
  const errors: AdmissionError[] = [];

  for (const [key, value] of Object.entries(rawPayload)) {
    if (key === "components" || key === "bindings") continue;
    if (key === "createSurface" && isRecord(value) && "dataModel" in value) {
      if (!allowed.has("createSurface.dataModel")) {
        errors.push({
          code: "data_model_write",
          pointer: "/createSurface/dataModel",
          message: "Model channel cannot supply createSurface.dataModel",
        });
      }
      continue;
    }
    const rule = FORBIDDEN_TOP_ENVELOPE_KEYS.get(key);
    if (rule) {
      if (!allowed.has(rule.policyKey)) {
        errors.push({
          code: rule.code,
          pointer: joinPointer("", key),
          message: `Model channel member "${key}" is not allowed by catalog policy`,
        });
      }
      continue;
    }
    errors.push({
      code: "member_not_allowed",
      pointer: joinPointer("", key),
      message: `Unexpected model channel member "${key}" (only components and bindings are allowed)`,
    });
  }
  return errors;
}

function adapterKey(catalogId: string, componentName: string): string {
  return `${catalogId}#${componentName}`;
}

/**
 * Strict A2UI v1.0 + ADR-068 D3 Host-binding profile admission (O2 (c)).
 * Runs identically on create and every edit/update.
 */
export function admitModelSubmission(
  submission: unknown,
  options: AdmitOptions,
): AdmitResult {
  const profileEnabled = options.profileEnabled ?? true;
  const allowedMembers = options.policy?.allowedMembers ?? new Set();
  const errors: AdmissionError[] = [];

  errors.push(...checkModelChannelMembers(submission, options.policy));
  if (errors.length > 0) return { ok: false, errors };

  const payload = submission as ModelSubmission;
  if (!Array.isArray(payload.components) || payload.components.length === 0) {
    return {
      ok: false,
      errors: [{ code: "schema_invalid", pointer: "/components", message: "components must be a non-empty array" }],
    };
  }
  if (payload.bindings !== undefined && !isRecord(payload.bindings)) {
    return {
      ok: false,
      errors: [{ code: "schema_invalid", pointer: "/bindings", message: "bindings must be an object map" }],
    };
  }
  const submittedBindings: Readonly<Record<string, BindingSourceRef>> = payload.bindings ?? {};

  const defaultCatalog = options.catalogs.get(options.defaultCatalogId);
  if (!defaultCatalog) {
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

  // First pass: validate structure, catalog membership, D3.4 allow-list, and resolve component definitions.
  const components: ComponentInstance[] = [];
  const resolvedMeta: {
    index: number;
    comp: ComponentInstance;
    catalog: RegisteredCatalog;
    def: RegisteredComponent;
  }[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < payload.components.length; i += 1) {
    const rawComp = payload.components[i];
    const ptr = `/components/${i}`;
    if (!isRecord(rawComp)) {
      errors.push({ code: "schema_invalid", pointer: ptr, message: "Component must be an object" });
      continue;
    }
    const comp = rawComp as ComponentInstance;
    if (typeof comp.id !== "string" || comp.id.length === 0) {
      errors.push({ code: "schema_invalid", pointer: `${ptr}/id`, message: "Component id must be a non-empty string" });
      continue;
    }
    if (seenIds.has(comp.id)) {
      errors.push({ code: "schema_invalid", pointer: `${ptr}/id`, message: `Duplicate component id "${comp.id}"` });
      continue;
    }
    seenIds.add(comp.id);

    if (typeof comp.component !== "string" || comp.component.length === 0 || comp.component === "Surface") {
      errors.push({ code: "schema_invalid", pointer: `${ptr}/component`, message: "Invalid component type" });
      continue;
    }

    // Reject legacy bare keys (`catalogId`, `checks`, `accessibility`, `metadata`) under strict v1.0 admission.
    if ("catalogId" in comp) {
      errors.push({
        code: "member_not_allowed",
        pointer: `${ptr}/catalogId`,
        message: 'Use "@catalogId", not bare "catalogId"',
      });
    }
    if ("checks" in comp) {
      errors.push({
        code: "member_not_allowed",
        pointer: `${ptr}/checks`,
        message: 'Bare "checks" is not allowed; "@checks" requires catalog policy',
      });
    }
    if ("accessibility" in comp) {
      errors.push({
        code: "accessibility_model_text",
        pointer: `${ptr}/accessibility`,
        message: 'Bare "accessibility" is not allowed in strict v1.0 admission',
      });
    }
    if ("metadata" in comp) {
      errors.push({
        code: "member_not_allowed",
        pointer: `${ptr}/metadata`,
        message: 'Bare "metadata" is not allowed on component instances',
      });
    }

    // D3.4 allow-list on component envelope members.
    if ("@checks" in comp && !allowedMembers.has("@checks")) {
      errors.push({
        code: "member_not_allowed",
        pointer: `${ptr}/@checks`,
        message: '"@checks" is not allowed by catalog policy',
      });
    }
    if ("@metadata" in comp) {
      const hasExt = isRecord(comp["@metadata"]) && "extensions" in comp["@metadata"];
      if (!hasExt || !allowedMembers.has("@metadata.extensions")) {
        errors.push({
          code: "member_not_allowed",
          pointer: `${ptr}/@metadata`,
          message: '"@metadata.extensions" is not allowed by catalog policy',
        });
      }
    }
    if (isRecord(comp.action) && "functionCall" in comp.action && !allowedMembers.has("action.functionCall")) {
      errors.push({
        code: "member_not_allowed",
        pointer: `${ptr}/action/functionCall`,
        message: 'Action "functionCall" is not allowed by catalog policy',
      });
    }

    // D3.4: component-level @catalogId must be an installed catalog.
    const targetCatalogId = comp["@catalogId"] ?? options.defaultCatalogId;
    if (typeof targetCatalogId !== "string" || !options.catalogs.has(targetCatalogId)) {
      errors.push({
        code: "catalog_not_installed",
        pointer: `${ptr}/@catalogId`,
        message: `Catalog "${String(targetCatalogId)}" is not installed for this item`,
      });
      continue;
    }
    const targetCatalog = options.catalogs.get(targetCatalogId)!;
    const def = targetCatalog.components.get(comp.component);
    if (!def) {
      errors.push({
        code: "schema_invalid",
        pointer: `${ptr}/component`,
        message: `Component "${comp.component}" is not declared in catalog "${targetCatalogId}"`,
      });
      continue;
    }

    // D3.6 presentation check: report accepts only layout, narrative, callout, filter, UpgradeRequired, and Host-bound.
    if (options.presentation === "report" && !def.hostBound && !REPORT_STANDARD_COMPONENTS.has(comp.component)) {
      errors.push({
        code: "presentation_disallowed",
        pointer: `${ptr}/component`,
        message: `Model-filled component "${comp.component}" is not allowed in "report" presentation`,
      });
    }

    // D3.5: report presentation allows zero function calls anywhere.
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

    // Closed object key validation (ComponentCommon + declared component properties).
    const declaredProps = def.schema.properties ?? {};
    for (const key of Object.keys(comp)) {
      if (COMPONENT_COMMON_KEYS.has(key) || key in declaredProps) continue;
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(ptr, key),
        message: `Unexpected property "${key}" on component "${comp.component}"`,
      });
    }

    // D3.2 & D3.5 pre-schema targeted checks so exact ADR error codes fire first.
    if (profileEnabled && def.hostBound) {
      const dataProp = def.hostBound.dataProp;
      const dataVal = comp[dataProp];
      const dataPtr = joinPointer(ptr, dataProp);
      if (isRecord(dataVal) && ("@call" in dataVal || "call" in dataVal)) {
        errors.push({
          code: "binding_function",
          pointer: dataPtr,
          message: `Host-bound data prop "${dataProp}" cannot use a function call`,
        });
      } else if (!isRecord(dataVal) || !("@path" in dataVal) || Object.keys(dataVal).length !== 1 || typeof dataVal["@path"] !== "string") {
        errors.push({
          code: "binding_shape",
          pointer: dataPtr,
          message: `Host-bound data prop "${dataProp}" must be exactly {"@path": string}`,
        });
      } else {
        const parsedPath = parseHostBindingPath(dataVal["@path"]);
        if (!parsedPath.ok) {
          errors.push({
            code: "binding_path",
            pointer: `${dataPtr}/@path`,
            message: parsedPath.reason,
          });
        }
      }

      // D3.2: accessibility on Host-bound components.
      if (comp["@accessibility"] !== undefined) {
        const a11y = comp["@accessibility"];
        if (!isRecord(a11y)) {
          errors.push({ code: "schema_invalid", pointer: `${ptr}/@accessibility`, message: "@accessibility must be an object" });
        } else {
          if (a11y.label !== undefined) {
            errors.push({
              code: "accessibility_model_text",
              pointer: `${ptr}/@accessibility/label`,
              message: "Model cannot write @accessibility.label on a Host-bound component",
            });
          }
          if (a11y.description !== undefined) {
            errors.push({
              code: "accessibility_model_text",
              pointer: `${ptr}/@accessibility/description`,
              message: "Model cannot write @accessibility.description on a Host-bound component",
            });
          }
          if (a11y.hidden !== undefined && typeof a11y.hidden !== "boolean") {
            errors.push({
              code: "binding_shape",
              pointer: `${ptr}/@accessibility/hidden`,
              message: "@accessibility.hidden on a Host-bound component must be a literal boolean",
            });
          }
        }
      }
    }

    // D3.4: input component binding paths must live under /ui/.
    if (profileEnabled && !def.hostBound && comp.component in INPUT_BINDING_COMPONENTS) {
      const valProp = INPUT_BINDING_COMPONENTS[comp.component]!;
      const rawVal = comp[valProp];
      const valPtr = joinPointer(ptr, valProp);
      if (isRecord(rawVal)) {
        if ("path" in rawVal && !("@path" in rawVal)) {
          errors.push({
            code: "binding_shape",
            pointer: valPtr,
            message: 'Bare {path} without "@" is rejected in strict A2UI v1.0',
          });
        } else if ("@path" in rawVal) {
          if (Object.keys(rawVal).length !== 1 || typeof rawVal["@path"] !== "string") {
            errors.push({ code: "binding_shape", pointer: valPtr, message: 'DataBinding must be {"@path": string}' });
          } else {
            const uiCheck = parseUiInputPath(rawVal["@path"]);
            if (!uiCheck.ok) {
              errors.push({ code: uiCheck.code, pointer: `${valPtr}/@path`, message: uiCheck.reason });
            }
          }
        }
      }
    }

    // D3.5: checked text props must be plain JSON strings (reject @call and @path).
    if (profileEnabled) {
      for (const [propKey, propSchema] of Object.entries(declaredProps)) {
        if (NON_TEXT_STRING_PROPS.has(propKey)) continue;
        if (def.hostBound && propKey === def.hostBound.dataProp) continue;
        const isTextProp =
          (propSchema.type === "string" && !propSchema.enum && propSchema.const === undefined) ||
          propSchema.$ref === "common_types.json#/$defs/DynamicString";
        if (!isTextProp) continue;
        const val = comp[propKey];
        if (val !== undefined && typeof val !== "string") {
          errors.push({
            code: "text_not_string",
            pointer: joinPointer(ptr, propKey),
            message: `Checked text prop "${propKey}" must be a plain JSON string (no @path or @call)`,
          });
        }
      }
    }

    // Full JSON Schema interpretation (O2 (c), no codegen) for component props & @accessibility.
    const schemaErrors = validateValueAgainstSchema(
      comp,
      def.schema,
      targetCatalog.definition,
      ptr,
      COMPONENT_COMMON_KEYS,
    );
    errors.push(...schemaErrors);

    if (comp["@accessibility"] !== undefined) {
      errors.push(
        ...validateValueAgainstSchema(
          comp["@accessibility"],
          { $ref: "common_types.json#/$defs/AccessibilityAttributes" },
          targetCatalog.definition,
          `${ptr}/@accessibility`,
        ),
      );
    }

    components.push(comp);
    resolvedMeta.push({ index: i, comp, catalog: targetCatalog, def });
  }

  if (!seenIds.has("root")) {
    errors.push({ code: "schema_invalid", pointer: "/components", message: 'Surface must contain a component with id "root"' });
  }

  if (errors.length > 0) return { ok: false, errors };

  // D3.2: reject any Host-bound component reachable inside a template ChildList.
  const templateReachable = collectTemplateReachableIds(components);
  for (const entry of resolvedMeta) {
    if (entry.def.hostBound && templateReachable.has(entry.comp.id)) {
      errors.push({
        code: "binding_template",
        pointer: `/components/${entry.index}`,
        message: `Host-bound component "${entry.comp.id}" cannot appear inside a template`,
      });
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  // D3.3 & D3.7: resolve bindings, enforce trust policy, closed snapshot validator, and block identity immutability.
  const nextBindings = new Map<string, AdmittedBindingRecord>();
  const hostBoundByComponentId = new Map<string, { component: string; catalogId: string; bindingName: string }>();
  const statusByComponentId: Record<string, AdmittedBindingRecord["status"]> = {};
  const bindingOwnerInSubmit = new Map<string, { componentId: string; component: string; catalogId: string }>();
  const priorBindingOwner = new Map<string, string>();
  if (options.prior) {
    for (const [compId, ident] of options.prior.hostBoundIdentities.entries()) {
      priorBindingOwner.set(ident.bindingName, compId);
    }
  }

  // Preserve untouched prior bindings so cross-Turn bindings are never re-resolved.
  if (options.prior) {
    for (const [bName, record] of options.prior.bindings.entries()) {
      if (bName in submittedBindings) {
        errors.push({
          code: "identity_immutable",
          pointer: joinPointer("/bindings", bName),
          message: `Existing binding "${bName}" is immutable and cannot be re-submitted or overwritten`,
        });
      }
      nextBindings.set(bName, record);
    }
  }

  for (const entry of resolvedMeta) {
    const hb = entry.def.hostBound;
    if (!hb) continue;
    const ptr = `/components/${entry.index}`;
    const dataObj = entry.comp[hb.dataProp] as { "@path": string };
    const parsed = parseHostBindingPath(dataObj["@path"]);
    if (!parsed.ok) continue;
    const bindingName = parsed.name;

    // D3.7 immutability against prior item state.
    if (options.prior) {
      if (options.prior.retiredHostBoundIds.has(entry.comp.id)) {
        errors.push({
          code: "identity_immutable",
          pointer: `${ptr}/id`,
          message: `Host-bound component id "${entry.comp.id}" was previously deleted and cannot be reused`,
        });
        continue;
      }
      const prevIdentity = options.prior.hostBoundIdentities.get(entry.comp.id);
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

    // Enforce 1:1 binding ownership across Host-bound blocks so single-block retry never mutates a sibling.
    const seenOwner = bindingOwnerInSubmit.get(bindingName);
    if (seenOwner) {
      if (seenOwner.component !== entry.comp.component || seenOwner.catalogId !== entry.catalog.catalogId) {
        errors.push({
          code: "binding_shape",
          pointer: joinPointer(ptr, hb.dataProp),
          message: `Binding "${bindingName}" cannot be used by mismatched component type "${entry.comp.component}"`,
        });
      } else {
        errors.push({
          code: "binding_shape",
          pointer: joinPointer(ptr, hb.dataProp),
          message: `Binding "${bindingName}" cannot be shared across multiple Host-bound blocks ("${seenOwner.componentId}" and "${entry.comp.id}")`,
        });
      }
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
      // Cross-Turn reuse: must match admitting component type (D3.3).
      if (bindingRecord.componentType !== entry.comp.component || bindingRecord.catalogId !== entry.catalog.catalogId) {
        errors.push({
          code: "binding_shape",
          pointer: joinPointer(ptr, hb.dataProp),
          message: `Binding "${bindingName}" was admitted for "${bindingRecord.componentType}", not "${entry.comp.component}"`,
        });
        continue;
      }
    } else {
      const refEntry = submittedBindings[bindingName];
      if (!refEntry) {
        errors.push({
          code: "binding_path",
          pointer: joinPointer(ptr, `${hb.dataProp}/@path`),
          message: `Binding "${bindingName}" is not present in the submitted binding table`,
        });
        continue;
      }

      const resolved = options.resolver(bindingName, refEntry);
      if (resolved === null) {
        errors.push({
          code: "binding_unavailable",
          pointer: joinPointer("/bindings", bindingName),
          message: `Resolver could not resolve binding "${bindingName}"`,
        });
        continue;
      }
      if (!options.trustedSources.has(resolved.sourceId)) {
        errors.push({
          code: "source_untrusted",
          pointer: joinPointer("/bindings", bindingName),
          message: `Source "${resolved.sourceId}" is not in the application's trust policy`,
        });
        continue;
      }

      const adapter = options.adapters.get(adapterKey(entry.catalog.catalogId, entry.comp.component));
      if (!adapter) {
        errors.push({
          code: "snapshot_invalid",
          pointer: joinPointer("/bindings", bindingName),
          message: `No snapshot validator registered for ${entry.catalog.catalogId}#${entry.comp.component}`,
        });
        continue;
      }
      const snapCheck = adapter.validateSnapshot(resolved.snapshotRoot);
      if (!snapCheck.ok) {
        errors.push({
          code: "snapshot_invalid",
          pointer: joinPointer("/bindings", bindingName),
          message: snapCheck.error ?? `Snapshot failed validation for ${entry.comp.component}`,
        });
        continue;
      }

      const derivedStatus = options.initialStatusOverrides?.get(entry.comp.id) ?? adapter.deriveStatus(resolved.snapshotRoot);
      const digest = snapshotDigest(resolved.snapshotRoot);
      bindingRecord = {
        bindingName,
        componentType: entry.comp.component,
        catalogId: entry.catalog.catalogId,
        sourceId: resolved.sourceId,
        snapshotRoot: resolved.snapshotRoot,
        digest,
        status: derivedStatus,
        attempts: [{ attemptId: "a1", status: derivedStatus, digest }],
      };
      nextBindings.set(bindingName, bindingRecord);
    }

    hostBoundByComponentId.set(entry.comp.id, {
      component: entry.comp.component,
      catalogId: entry.catalog.catalogId,
      bindingName,
    });
    statusByComponentId[entry.comp.id] = bindingRecord.status;
  }

  // Drop bindings that are no longer referenced by any mounted Host-bound component?
  // Keep only referenced bindings in the committed surface dataModel (D3.3), so removing a cited block removes its binding too.
  const referencedBindingNames = new Set(Array.from(hostBoundByComponentId.values()).map((v) => v.bindingName));
  for (const name of Array.from(nextBindings.keys())) {
    if (!referencedBindingNames.has(name)) {
      nextBindings.delete(name);
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  // D6: check filter_empty_container across all valid filter combinations.
  errors.push(...checkFilterEmptyContainers(components));
  if (errors.length > 0) return { ok: false, errors };

  // D3.5 & D3.6: validate citations and run checkText on EVERY model-written text (including filter-hidden branches!).
  const mountedIds = collectMountedIds(components);
  const metaById = new Map(resolvedMeta.map((m) => [m.comp.id, m]));

  for (const entry of resolvedMeta) {
    const ptr = `/components/${entry.index}`;
    const comp = entry.comp;
    const declaredProps = entry.def.schema.properties ?? {};

    let ownBindingPayload:
      | {
          bindingName: string;
          snapshotRoot: unknown;
          evidence: readonly EvidenceNumber[];
          subjectCodes: readonly string[];
        }
      | undefined;

    if (entry.def.hostBound) {
      const hbInfo = hostBoundByComponentId.get(comp.id)!;
      const bRec = nextBindings.get(hbInfo.bindingName)!;
      const adapter = options.adapters.get(adapterKey(entry.catalog.catalogId, comp.component))!;
      ownBindingPayload = {
        bindingName: hbInfo.bindingName,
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
            errors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Citation "${String(citedId)}" does not refer to a mounted component`,
            });
            continue;
          }
          const citedMeta = metaById.get(citedId);
          if (!citedMeta?.def.hostBound || !citedMeta.def.hostBound.citable) {
            errors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Component "${citedId}" is not a citable Host-bound block`,
            });
            continue;
          }
          const hbInfo = hostBoundByComponentId.get(citedId);
          const bRec = hbInfo ? nextBindings.get(hbInfo.bindingName) : undefined;
          if (!bRec || bRec.status !== "ready") {
            errors.push({
              code: "citation_invalid",
              pointer: citePtr,
              message: `Cited block "${citedId}" is not ready (status: ${bRec?.status ?? "missing"})`,
            });
            continue;
          }
          const adapter = options.adapters.get(adapterKey(citedMeta.catalog.catalogId, citedMeta.comp.component))!;
          citedEvidence.push(...adapter.extractEvidence(bRec.snapshotRoot));
          citedSubjectCodes.push(...(adapter.extractSubjectCodes?.(bRec.snapshotRoot) ?? []));
        }
      }
    }

    // Run checkText on every string text prop on this component (even if hidden by visibleWhen!).
    if (profileEnabled) {
      for (const [propKey, propSchema] of Object.entries(declaredProps)) {
        if (NON_TEXT_STRING_PROPS.has(propKey)) continue;
        if (entry.def.hostBound && propKey === entry.def.hostBound.dataProp) continue;
        const isTextProp =
          (propSchema.type === "string" && !propSchema.enum && propSchema.const === undefined) ||
          propSchema.$ref === "common_types.json#/$defs/DynamicString";
        if (!isTextProp) continue;
        const val = comp[propKey];
        if (typeof val !== "string") continue;

        const textResult = options.checkText({
          text: val,
          pointer: joinPointer(ptr, propKey),
          componentId: comp.id,
          componentType: comp.component,
          presentation: options.presentation,
          ...(ownBindingPayload ? { ownBinding: ownBindingPayload } : {}),
          ...(citedEvidence ? { citedEvidence, citedSubjectCodes } : {}),
        });
        if (!textResult.ok) {
          errors.push({
            code: textResult.code ?? "text_rejected",
            pointer: joinPointer(ptr, propKey),
            message: textResult.reason,
          });
        }
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    components,
    bindings: nextBindings,
    hostBoundByComponentId,
    statusByComponentId,
  };
}
