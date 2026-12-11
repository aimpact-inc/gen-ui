import {
  findForbiddenDataPathSegment,
  isStrictJsonPointer,
  joinPointer,
  unescapePointerToken,
} from "../admission/pointer.ts";
import { collectEffectiveProperties } from "../admission/schema-interpreter.ts";
import {
  isPlainObject,
  type AdmissionError,
  type BareComponentMixinKey,
  type CatalogDefinition,
  type ComponentInstance,
  type JsonSchema,
  type RegisteredComponent,
} from "../admission/types.ts";
import { isExactDataBindingSchema } from "./registration.ts";
import type { AllowedPolicyMember, CatalogPolicy } from "./types.ts";

const FORBIDDEN_TOP_ENVELOPE_KEYS = new Map<
  string,
  { readonly policyKey: AllowedPolicyMember; readonly code: "data_model_write" | "member_not_allowed" }
>([
  ["updateDataModel", { policyKey: "updateDataModel", code: "data_model_write" }],
  ["dataModel", { policyKey: "createSurface.dataModel", code: "data_model_write" }],
  ["callRendererFunction", { policyKey: "callRendererFunction", code: "member_not_allowed" }],
  ["agentFunctionResponse", { policyKey: "agentFunctionResponse", code: "member_not_allowed" }],
]);

export const INPUT_BINDING_COMPONENTS: Readonly<Record<string, string>> = {
  ChoicePicker: "value",
  TextField: "value",
  CheckBox: "value",
  Slider: "value",
  DateTimeInput: "value",
};

const BARE_MIXIN_KEYS: readonly BareComponentMixinKey[] = [
  "catalogId",
  "metadata",
  "accessibility",
  "checks",
];

/**
 * Validates raw model-channel envelopes against the ADR-068 D3.4 allow-list:
 * accepts only `{ components, bindings? }` unless app catalog policy explicitly installs
 * additional members (`updateDataModel`, `createSurface.dataModel`, `callRendererFunction`,
 * `agentFunctionResponse`).
 */
export function checkModelChannelMembers(
  rawPayload: unknown,
  policy?: CatalogPolicy,
): AdmissionError[] {
  if (!isPlainObject(rawPayload)) {
    return [{ code: "schema_invalid", pointer: "", message: "Model payload must be an object" }];
  }
  const allowed = policy?.allowedMembers ?? new Set<AllowedPolicyMember>();
  const errors: AdmissionError[] = [];

  for (const [key, value] of Object.entries(rawPayload)) {
    if (key === "components" || key === "bindings") continue;
    if (key === "createSurface" && isPlainObject(value) && Object.hasOwn(value, "dataModel")) {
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

/**
 * Validates a non-Host-bound input component's two-way binding path under ADR-068 D3.4:
 * - `/bindings/*` and `/status/*` are Host-owned (`data_model_write`)
 * - all input bindings must target `/ui/<key...>` (`input_path_outside_ui`)
 */
export function parseUiInputPath(
  path: string,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "data_model_write" | "input_path_outside_ui";
      readonly reason: string;
    } {
  if (!isStrictJsonPointer(path)) {
    return {
      ok: false,
      code: "input_path_outside_ui",
      reason: `Input path "${path}" must be a valid RFC 6901 JSON Pointer under /ui/`,
    };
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
    return {
      ok: false,
      code: "input_path_outside_ui",
      reason: `Input path "${path}" must be under /ui/<key>`,
    };
  }
  const forbidden = findForbiddenDataPathSegment(path);
  if (forbidden !== null) {
    return {
      ok: false,
      code: "input_path_outside_ui",
      reason: `Input path "${path}" uses forbidden segment "${forbidden}"`,
    };
  }
  return { ok: true };
}

/**
 * Enforces D3.4 component-level allow-list (`@checks`, `@metadata.extensions`,
 * `action.functionCall`, no legacy bare mixins) and input binding `/ui/` path rules.
 */
export function checkComponentChannelRules(
  comp: ComponentInstance,
  def: RegisteredComponent | undefined,
  catalog: CatalogDefinition | undefined,
  compPtr: string,
  policy: CatalogPolicy | undefined,
  profileEnabled: boolean,
  errors: AdmissionError[],
): void {
  const allowed = policy?.allowedMembers ?? new Set<AllowedPolicyMember>();

  // Unconditionally reject the four reserved bare mixin names on every component instance.
  for (const bareKey of BARE_MIXIN_KEYS) {
    if (!Object.hasOwn(comp, bareKey)) continue;
    if (bareKey === "accessibility" && def?.hostBound) {
      errors.push({
        code: "accessibility_model_text",
        pointer: `${compPtr}/accessibility`,
        message: 'Bare "accessibility" is not allowed in strict A2UI v1.0 admission',
      });
    } else {
      errors.push({
        code: "member_not_allowed",
        pointer: `${compPtr}/${bareKey}`,
        message: `Bare "${bareKey}" is not allowed in strict A2UI v1.0; use "@${bareKey}"`,
      });
    }
  }

  if (Object.hasOwn(comp, "@checks") && !allowed.has("@checks")) {
    errors.push({
      code: "member_not_allowed",
      pointer: `${compPtr}/@checks`,
      message: '"@checks" is not allowed by catalog policy',
    });
  }

  if (Object.hasOwn(comp, "@metadata")) {
    const hasExt = isPlainObject(comp["@metadata"]) && Object.hasOwn(comp["@metadata"], "extensions");
    if (!hasExt || !allowed.has("@metadata.extensions")) {
      errors.push({
        code: "member_not_allowed",
        pointer: `${compPtr}/@metadata`,
        message: '"@metadata.extensions" is not allowed by catalog policy',
      });
    }
  }

  if (
    isPlainObject(comp.action) &&
    Object.hasOwn(comp.action, "functionCall") &&
    !allowed.has("action.functionCall")
  ) {
    errors.push({
      code: "member_not_allowed",
      pointer: `${compPtr}/action/functionCall`,
      message: 'Action "functionCall" is not allowed by catalog policy',
    });
  }

  if (!profileEnabled || !def || def.hostBound) return;

  // Collect props on non-Host-bound components that hold input two-way bindings.
  const inputProps = new Set<string>();
  const knownInputProp = INPUT_BINDING_COMPONENTS[comp.component];
  if (knownInputProp) inputProps.add(knownInputProp);
  if (catalog) {
    const { properties } = collectEffectiveProperties(def.schema, catalog);
    for (const [propKey, fragments] of Object.entries(properties)) {
      if (fragments.some((fragment) => holdsDataBinding(fragment, catalog))) inputProps.add(propKey);
    }
  }

  for (const propKey of inputProps) {
    const rawVal = comp[propKey];
    if (!isPlainObject(rawVal)) continue;
    const valPtr = joinPointer(compPtr, propKey);
    if (Object.hasOwn(rawVal, "path") && !Object.hasOwn(rawVal, "@path")) {
      errors.push({
        code: "binding_shape",
        pointer: valPtr,
        message: 'Bare {path} without "@" is rejected in strict A2UI v1.0',
      });
    } else if (Object.hasOwn(rawVal, "@path")) {
      if (Object.keys(rawVal).length !== 1 || typeof rawVal["@path"] !== "string") {
        errors.push({
          code: "binding_shape",
          pointer: valPtr,
          message: 'DataBinding must be exactly {"@path": string}',
        });
      } else {
        const uiCheck = parseUiInputPath(rawVal["@path"]);
        if (!uiCheck.ok) {
          errors.push({
            code: uiCheck.code,
            pointer: `${valPtr}/@path`,
            message: uiCheck.reason,
          });
        }
      }
    }
  }
}

// Every fragment of a property and every branch of an authored `allOf` applies, so one exact
// DataBinding among them makes every valid value a binding.
function holdsDataBinding(schema: JsonSchema, catalog: CatalogDefinition): boolean {
  return isExactDataBindingSchema(schema, catalog) ||
    (Array.isArray(schema.allOf) && schema.allOf.some((branch) => isPlainObject(branch) && holdsDataBinding(branch, catalog)));
}
