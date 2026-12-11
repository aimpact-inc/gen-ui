import { parseModelText } from "../../core/text/index.ts";
import { joinPointer, unescapePointerToken } from "../admission/pointer.ts";
import {
  validateValueAgainstSchemaWithText,
  type SchemaEvalStringMatch,
} from "../admission/schema-interpreter.ts";
import {
  isPlainObject,
  type AdmissionError,
  type CatalogDefinition,
  type ComponentInstance,
  type JsonSchema,
  type RegisteredComponent,
} from "../admission/types.ts";
import {
  COMPONENT_BASE_ENVELOPE_KEYS,
  COMPONENT_CHECKABLE_ENVELOPE_KEYS,
} from "../admission/v1-validator.ts";
import { INPUT_BINDING_COMPONENTS } from "./channel.ts";
import type { CheckTextHook, OwnBindingContext, Presentation } from "./types.ts";

const ENVELOPE_OR_PREDICATE_TOP_KEYS = new Set([
  "id",
  "component",
  "@catalogId",
  "@accessibility",
  "@metadata",
  "@checks",
  "visibleWhen",
]);

const OPTION_VALUE_REL_RE = /^\/options\/\d+\/value$/;
const TAB_ID_REL_RE = /^\/tabs\/\d+\/id$/;
const CITATION_ITEM_REL_RE = /^\/citations\/\d+$/;

/** Recursively locates the first function call (`@call` or legacy `call`+`args`) under `value`. */
export function findNestedFunctionCall(value: unknown, pointer: string): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findNestedFunctionCall(value[i], joinPointer(pointer, i));
      if (hit !== null) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    if (
      Object.hasOwn(value, "@call") ||
      (Object.hasOwn(value, "call") && Object.hasOwn(value, "args"))
    ) {
      return pointer;
    }
    for (const [k, child] of Object.entries(value)) {
      const hit = findNestedFunctionCall(child, joinPointer(pointer, k));
      if (hit !== null) return hit;
    }
  }
  return null;
}

export interface CheckedTextField {
  readonly pointer: string;
  readonly propName: string;
  readonly value: unknown;
  readonly isMarkdownSubset: boolean;
}

const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

function isExemptStandardIdentifierPath(
  catalogId: string,
  componentType: string,
  topKey: string,
  relPtr: string,
): boolean {
  if (catalogId !== STANDARD_CATALOG_ID) return false;
  if (componentType === "FilterBar") {
    return topKey === "filterId" || topKey === "defaultValue" || OPTION_VALUE_REL_RE.test(relPtr);
  }
  if (componentType === "ChoicePicker") {
    return OPTION_VALUE_REL_RE.test(relPtr);
  }
  if (componentType === "UpgradeRequired") {
    return topKey === "missingCatalogId" || topKey === "missingComponent";
  }
  if (componentType === "Tabs") {
    return TAB_ID_REL_RE.test(relPtr);
  }
  if (componentType === "Narrative" || componentType === "Callout") {
    return CITATION_ITEM_REL_RE.test(relPtr);
  }
  return false;
}

function propNameFromSegments(segments: readonly string[]): string {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (!/^\d+$/.test(seg)) return seg;
  }
  return segments[segments.length - 1] ?? "";
}

/**
 * Projects raw string / non-string-text matches captured during the single schema evaluation pass
 * into deduplicated D3.5-governed model text fields (including non-Host-bound `@accessibility` text).
 */
export function filterModelTextFields(
  comp: ComponentInstance,
  def: RegisteredComponent,
  compPtr: string,
  rawMatches: readonly SchemaEvalStringMatch[],
): CheckedTextField[] {
  const byPointer = new Map<string, CheckedTextField>();
  const inputBindingProp = !def.hostBound ? INPUT_BINDING_COMPONENTS[comp.component] : undefined;

  for (const m of rawMatches) {
    if (!m.pointer.startsWith(`${compPtr}/`)) continue;
    const relPtr = m.pointer.slice(compPtr.length);
    const segments = relPtr.slice(1).split("/").map(unescapePointerToken);
    const topKey = segments[0]!;

    if (ENVELOPE_OR_PREDICATE_TOP_KEYS.has(topKey)) continue;
    if (def.hostBound && topKey === def.hostBound.dataProp) continue;
    if (topKey === inputBindingProp && isPlainObject(comp[topKey])) continue;
    if (isExemptStandardIdentifierPath(def.catalogId, comp.component, topKey, relPtr)) continue;

    const existing = byPointer.get(m.pointer);
    if (existing && (typeof existing.value !== "string" || typeof m.value === "string")) {
      continue;
    }

    const isMarkdownSubset =
      segments.length === 1 &&
      Object.hasOwn(def.textFormat, topKey) &&
      def.textFormat[topKey] === "markdown-subset";

    byPointer.set(m.pointer, {
      pointer: m.pointer,
      propName: propNameFromSegments(segments),
      value: m.value,
      isMarkdownSubset,
    });
  }

  // Non-Host-bound `@accessibility.label` and `.description` are model-written text too.
  if (!def.hostBound && isPlainObject(comp["@accessibility"])) {
    const a11y = comp["@accessibility"];
    if (Object.hasOwn(a11y, "label") && a11y.label !== undefined) {
      const ptr = `${compPtr}/@accessibility/label`;
      if (!byPointer.has(ptr)) {
        byPointer.set(ptr, {
          pointer: ptr,
          propName: "@accessibility.label",
          value: a11y.label,
          isMarkdownSubset: false,
        });
      }
    }
    if (Object.hasOwn(a11y, "description") && a11y.description !== undefined) {
      const ptr = `${compPtr}/@accessibility/description`;
      if (!byPointer.has(ptr)) {
        byPointer.set(ptr, {
          pointer: ptr,
          propName: "@accessibility.description",
          value: a11y.description,
          isMarkdownSubset: false,
        });
      }
    }
  }

  return Array.from(byPointer.values());
}

/**
 * Collects every D3.5-governed model-written text field on a component in one schema-driven pass.
 */
export function collectComponentTextFields(
  comp: ComponentInstance,
  def: RegisteredComponent,
  catalog: CatalogDefinition,
  compPtr: string,
): CheckedTextField[] {
  const closedSchema: JsonSchema = {
    allOf: [def.schema],
    unevaluatedProperties: false,
  };
  const extraKeys = def.checkable
    ? COMPONENT_CHECKABLE_ENVELOPE_KEYS
    : COMPONENT_BASE_ENVELOPE_KEYS;
  const { textMatches } = validateValueAgainstSchemaWithText(
    comp,
    closedSchema,
    catalog,
    compPtr,
    extraKeys,
  );
  return filterModelTextFields(comp, def, compPtr, textMatches);
}

/**
 * D3.5 check on already-collected fields: every checked text prop must be a plain JSON string.
 */
export function checkCollectedTextFieldsAreStrings(
  fields: readonly CheckedTextField[],
  errors: AdmissionError[],
  skipPointers?: ReadonlySet<string>,
): void {
  for (const field of fields) {
    if (typeof field.value !== "string" && !skipPointers?.has(field.pointer)) {
      errors.push({
        code: "text_not_string",
        pointer: field.pointer,
        message: `Checked text prop "${field.propName}" must be a plain JSON string (no @path or @call)`,
      });
    }
  }
}

/**
 * D3.5 pre-schema check: every checked text prop must be a plain JSON string (no `@path` or `@call`).
 */
export function checkTextPropsAreStrings(
  comp: ComponentInstance,
  def: RegisteredComponent,
  catalog: CatalogDefinition,
  compPtr: string,
  errors: AdmissionError[],
): void {
  const fields = collectComponentTextFields(comp, def, catalog, compPtr);
  checkCollectedTextFieldsAreStrings(fields, errors);
}

/**
 * D3.5 `checkText` pass over already-collected fields (no second schema walk).
 * Parses `markdown-subset` fields with `src/core/text/` and passes the plain-text projection to `checkText`.
 */
export function runCheckTextForFields(params: {
  readonly comp: ComponentInstance;
  readonly fields: readonly CheckedTextField[];
  readonly presentation: Presentation;
  readonly checkText: CheckTextHook;
  readonly ownBinding?: OwnBindingContext;
  readonly errors: AdmissionError[];
}): void {
  const { comp, fields, presentation, checkText, ownBinding, errors } = params;
  for (const field of fields) {
    if (typeof field.value !== "string") continue;

    let text = field.value;
    if (field.isMarkdownSubset) {
      const parsed = parseModelText(field.value, "markdown-subset");
      if (!parsed.ok) {
        errors.push({
          code: parsed.code,
          pointer: field.pointer,
          message: `${parsed.message} (offset ${parsed.offset})`,
        });
        continue;
      }
      text = parsed.plainText;
    }

    const res = checkText({
      text,
      pointer: field.pointer,
      componentId: comp.id,
      componentType: comp.component,
      presentation,
      ...(ownBinding ? { ownBinding } : {}),
    });
    if (!res.ok) {
      errors.push({
        code: "text_rejected",
        pointer: field.pointer,
        message: res.reason,
      });
    }
  }
}

/**
 * D3.5 `checkText` pass for standalone callers: discovers fields in one schema pass then checks each.
 */
export function runCheckTextForComponent(params: {
  readonly comp: ComponentInstance;
  readonly def: RegisteredComponent;
  readonly catalog: CatalogDefinition;
  readonly compPtr: string;
  readonly presentation: Presentation;
  readonly checkText: CheckTextHook;
  readonly ownBinding?: OwnBindingContext;
  readonly errors: AdmissionError[];
}): void {
  const { comp, def, catalog, compPtr, presentation, checkText, ownBinding, errors } = params;
  const fields = collectComponentTextFields(comp, def, catalog, compPtr);
  runCheckTextForFields({ comp, fields, presentation, checkText, ownBinding, errors });
}
