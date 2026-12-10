import { COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX } from "../admission/common-types.ts";
import { joinPointer } from "../admission/pointer.ts";
import { collectEffectiveProperties, resolveSchemaRef } from "../admission/schema-interpreter.ts";
import {
  isPlainObject,
  type AdmissionError,
  type CatalogDefinition,
  type ComponentInstance,
  type JsonSchema,
  type RegisteredComponent,
} from "../admission/types.ts";
import { INPUT_BINDING_COMPONENTS } from "./channel.ts";
import type { CheckTextHook, OwnBindingContext, Presentation } from "./types.ts";

const DYNAMIC_STRING_REFS = new Set([
  `${COMMON_TYPES_PREFIX}DynamicString`,
  `${COMMON_TYPES_ABS_PREFIX}DynamicString`,
]);

const ACTION_REFS = new Set([
  `${COMMON_TYPES_PREFIX}Action`,
  `${COMMON_TYPES_ABS_PREFIX}Action`,
]);

const CHILD_REFS = new Set([
  `${COMMON_TYPES_PREFIX}Child`,
  `${COMMON_TYPES_ABS_PREFIX}Child`,
  `${COMMON_TYPES_PREFIX}ComponentId`,
  `${COMMON_TYPES_ABS_PREFIX}ComponentId`,
]);

const NON_TEXT_TOP_LEVEL_KEYS = new Set([
  "id",
  "component",
  "@catalogId",
  "@accessibility",
  "@metadata",
  "@checks",
  "visibleWhen",
  "filterId",
  "defaultValue",
  "missingCatalogId",
  "missingComponent",
]);

const NON_TEXT_NESTED_KEYS = new Set(["id"]);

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

function isCheckedTextLeafSchema(
  schema: JsonSchema,
  catalog: CatalogDefinition,
  seen = new Set<JsonSchema>(),
): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (schema.$ref !== undefined) {
    if (DYNAMIC_STRING_REFS.has(schema.$ref)) return true;
    if (CHILD_REFS.has(schema.$ref)) return false;
    const target = resolveSchemaRef(schema.$ref, catalog);
    return target ? isCheckedTextLeafSchema(target, catalog, seen) : false;
  }
  return schema.type === "string" && schema.enum === undefined && schema.const === undefined;
}

export interface CheckedTextField {
  readonly pointer: string;
  readonly propName: string;
  readonly value: unknown;
  readonly isMarkdownSubset: boolean;
}

function collectTextFieldsFromSchema(
  value: unknown,
  schema: JsonSchema,
  catalog: CatalogDefinition,
  pointer: string,
  propName: string,
  parentKey: string | undefined,
  out: CheckedTextField[],
  isMarkdownSubset = false,
): void {
  if (value === undefined) return;

  if (schema.$ref !== undefined && ACTION_REFS.has(schema.$ref)) {
    if (isPlainObject(value) && isPlainObject(value.event) && Object.hasOwn(value.event, "userMessage")) {
      out.push({
        pointer: `${pointer}/event/userMessage`,
        propName: "userMessage",
        value: value.event.userMessage,
        isMarkdownSubset: false,
      });
    }
    return;
  }

  if (isCheckedTextLeafSchema(schema, catalog)) {
    out.push({ pointer, propName, value, isMarkdownSubset });
    return;
  }

  const resolved = schema.$ref ? resolveSchemaRef(schema.$ref, catalog) : schema;
  if (!resolved) return;

  if (resolved.type === "array" && resolved.items && Array.isArray(value)) {
    const itemSchema = resolved.items.$ref
      ? resolveSchemaRef(resolved.items.$ref, catalog)
      : resolved.items;
    if (!itemSchema) return;
    // Plain string arrays (e.g. citations, identifier lists) are not checked as prose text.
    if (itemSchema.type === "string" || (resolved.items.$ref && CHILD_REFS.has(resolved.items.$ref))) {
      return;
    }
    const { properties: itemProps } = collectEffectiveProperties(itemSchema, catalog);
    for (let i = 0; i < value.length; i += 1) {
      const itemVal = value[i];
      if (!isPlainObject(itemVal)) continue;
      const itemPtr = joinPointer(pointer, i);
      for (const [subKey, subSchema] of Object.entries(itemProps)) {
        if (NON_TEXT_NESTED_KEYS.has(subKey)) continue;
        // Skip option identifier values inside FilterBar.options / ChoicePicker.options.
        if (parentKey === "options" && subKey === "value") continue;
        if (subSchema.$ref && CHILD_REFS.has(subSchema.$ref)) continue;
        if (!Object.hasOwn(itemVal, subKey)) continue;
        collectTextFieldsFromSchema(
          itemVal[subKey],
          subSchema,
          catalog,
          joinPointer(itemPtr, subKey),
          subKey,
          subKey,
          out,
        );
      }
    }
    return;
  }

  if (resolved.type === "object" && isPlainObject(value)) {
    const { properties: subProps } = collectEffectiveProperties(resolved, catalog);
    for (const [subKey, subSchema] of Object.entries(subProps)) {
      if (NON_TEXT_NESTED_KEYS.has(subKey)) continue;
      if (subSchema.$ref && CHILD_REFS.has(subSchema.$ref)) continue;
      if (!Object.hasOwn(value, subKey)) continue;
      collectTextFieldsFromSchema(
        value[subKey],
        subSchema,
        catalog,
        joinPointer(pointer, subKey),
        subKey,
        subKey,
        out,
      );
    }
  }
}

/**
 * Collects every D3.5-governed model-written text field on a component (including nested
 * titles/labels/values and non-Host-bound `@accessibility.label`/`.description`).
 */
export function collectComponentTextFields(
  comp: ComponentInstance,
  def: RegisteredComponent,
  catalog: CatalogDefinition,
  compPtr: string,
): CheckedTextField[] {
  const out: CheckedTextField[] = [];
  const { properties } = collectEffectiveProperties(def.schema, catalog);
  const inputBindingProp = !def.hostBound ? INPUT_BINDING_COMPONENTS[comp.component] : undefined;

  for (const [propKey, propSchema] of Object.entries(properties)) {
    if (NON_TEXT_TOP_LEVEL_KEYS.has(propKey)) continue;
    if (def.hostBound && propKey === def.hostBound.dataProp) continue;
    if (def.childRefs.singleRefs.has(propKey) && propSchema.$ref && CHILD_REFS.has(propSchema.$ref)) {
      continue;
    }
    if (!Object.hasOwn(comp, propKey)) continue;

    // On input components (e.g. TextField.value), DataBinding objects are handled by D3.4 /ui/ checks.
    const rawVal = comp[propKey];
    if (propKey === inputBindingProp && isPlainObject(rawVal)) {
      continue;
    }

    collectTextFieldsFromSchema(
      rawVal,
      propSchema,
      catalog,
      joinPointer(compPtr, propKey),
      propKey,
      propKey,
      out,
      Object.hasOwn(def.textFormat, propKey) && def.textFormat[propKey] === "markdown-subset",
    );
  }

  // Non-Host-bound `@accessibility.label` and `.description` are model-written text too.
  if (!def.hostBound && isPlainObject(comp["@accessibility"])) {
    const a11y = comp["@accessibility"];
    if (Object.hasOwn(a11y, "label") && a11y.label !== undefined) {
      out.push({
        pointer: `${compPtr}/@accessibility/label`,
        propName: "@accessibility.label",
        value: a11y.label,
        isMarkdownSubset: false,
      });
    }
    if (Object.hasOwn(a11y, "description") && a11y.description !== undefined) {
      out.push({
        pointer: `${compPtr}/@accessibility/description`,
        propName: "@accessibility.description",
        value: a11y.description,
        isMarkdownSubset: false,
      });
    }
  }

  return out;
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
  for (const field of fields) {
    if (typeof field.value !== "string") {
      errors.push({
        code: "text_not_string",
        pointer: field.pointer,
        message: `Checked text prop "${field.propName}" must be a plain JSON string (no @path or @call)`,
      });
    }
  }
}

/**
 * D3.5 `checkText` pass: runs on every model-written string prop (including filter-hidden
 * `visibleWhen` branches) on create and every edit.
 * TODO(#16): parse `markdown-subset` props via `src/core/text/` once #16 merges.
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

  for (const field of fields) {
    if (typeof field.value !== "string") continue;

    // TODO(#16): parse `markdown-subset` fields with `src/core/text/` and emit `text_markup` on failure.
    const res = checkText({
      text: field.value,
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
