import { COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX } from "./common-types.ts";
import { joinPointer } from "./pointer.ts";
import { collectEffectiveProperties, validateSupportedSchemaSubset } from "./schema-interpreter.ts";
import { extractComponentChildRefs } from "./topology.ts";
import {
  isPlainObject,
  type AdmissionError,
  type BareComponentMixinKey,
  type CatalogDefinition,
  type FunctionDefinition,
  type JsonSchema,
  type RegisteredCatalog,
  type RegisteredComponent,
  type RegisteredFunction,
} from "./types.ts";
import { isValidUax31Identifier } from "./uax31.ts";

const ALLOWED_CATALOG_KEYS = new Set([
  "$schema",
  "$id",
  "protocolVersion",
  "$defs",
  "title",
  "description",
  "catalogId",
  "metadata",
  "instructions",
  "components",
  "functions",
]);

const VALID_RETURN_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "validationResult",
  "any",
  "void",
]);

const VALID_ALLOWED_CALLERS = new Set(["rendererOnly", "agentOnly", "rendererOrAgent"]);

const BARE_MIXIN_KEYS: readonly BareComponentMixinKey[] = [
  "catalogId",
  "metadata",
  "accessibility",
  "checks",
];

function schemaReferencesCheckable(schema: JsonSchema, seen = new Set<JsonSchema>()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (
    schema.$ref === `${COMMON_TYPES_PREFIX}Checkable` ||
    schema.$ref === `${COMMON_TYPES_ABS_PREFIX}Checkable`
  ) {
    return true;
  }
  if (schema.properties && Object.hasOwn(schema.properties, "@checks")) return true;
  if (schema.allOf) {
    return schema.allOf.some((branch) => schemaReferencesCheckable(branch, seen));
  }
  return false;
}

/**
 * Collects any bare mixin key names (`catalogId`, `metadata`, `accessibility`, `checks`)
 * explicitly declared as custom component properties in the component's own schema
 * (including inside `allOf`/`oneOf`/`anyOf` branches), excluding inline `ComponentCommon`
 * blocks that co-declare `id` with the standard mixin shape.
 */
function collectDeclaredCustomBareMixins(
  schema: JsonSchema,
  out = new Set<BareComponentMixinKey>(),
  seen = new Set<JsonSchema>(),
): ReadonlySet<BareComponentMixinKey> {
  if (seen.has(schema)) return out;
  seen.add(schema);
  if (schema.properties) {
    const hasInlineId = Object.hasOwn(schema.properties, "id");
    for (const key of BARE_MIXIN_KEYS) {
      if (!Object.hasOwn(schema.properties, key)) continue;
      const propSchema = schema.properties[key]!;
      // Inline ComponentCommon mixin beside inline `id` is not a custom property.
      if (hasInlineId) {
        if (key === "catalogId" && propSchema.type === "string" && !propSchema.enum && !propSchema.const) {
          continue;
        }
        if (
          key === "metadata" &&
          propSchema.type === "object" &&
          propSchema.properties &&
          Object.keys(propSchema.properties).length === 1 &&
          Object.hasOwn(propSchema.properties, "extensions")
        ) {
          continue;
        }
      }
      out.add(key);
    }
  }
  for (const list of [schema.allOf, schema.oneOf, schema.anyOf]) {
    if (list) {
      for (const branch of list) {
        collectDeclaredCustomBareMixins(branch, out, seen);
      }
    }
  }
  return out;
}

function validateMetadataExtensions(
  metadata: unknown,
  pointer: string,
  errors: AdmissionError[],
): void {
  if (!isPlainObject(metadata)) {
    errors.push({ code: "schema_invalid", pointer, message: "metadata must be an object" });
    return;
  }
  for (const key of Object.keys(metadata)) {
    if (key !== "extensions") {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, key),
        message: `Unexpected metadata key "${key}" (only "extensions" is allowed)`,
      });
    }
  }
  if (metadata.extensions !== undefined) {
    const extPtr = joinPointer(pointer, "extensions");
    if (!isPlainObject(metadata.extensions)) {
      errors.push({ code: "schema_invalid", pointer: extPtr, message: "extensions must be an object" });
      return;
    }
    for (const key of Object.keys(metadata.extensions)) {
      if (!isValidUax31Identifier(key)) {
        errors.push({
          code: "schema_invalid",
          pointer: joinPointer(extPtr, key),
          message: `Invalid extension key "${key}": must be a valid UAX #31 identifier`,
        });
      }
    }
  }
}

export type RegisterCatalogResult =
  | { readonly ok: true; readonly catalog: RegisteredCatalog }
  | { readonly ok: false; readonly errors: AdmissionError[] };

/**
 * Registers and strictly validates an A2UI v1.0 catalog definition against `catalog_definition.json`
 * and the gen-ui supported JSON Schema subset (ADR-068 O2 (c), no codegen).
 * Profile-specific D3.1 / D3.4 rules live in `src/host/profile/registration.ts`.
 */
export function registerV1Catalog(rawCatalog: unknown): RegisterCatalogResult {
  const errors: AdmissionError[] = [];

  if (!isPlainObject(rawCatalog)) {
    return {
      ok: false,
      errors: [{ code: "schema_invalid", pointer: "", message: "Catalog must be an object" }],
    };
  }

  for (const key of Object.keys(rawCatalog)) {
    if (!ALLOWED_CATALOG_KEYS.has(key)) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer("", key),
        message: `Unexpected top-level catalog key "${key}"`,
      });
    }
  }

  const catalog = rawCatalog as unknown as CatalogDefinition;

  if (typeof catalog.catalogId !== "string" || catalog.catalogId.length === 0) {
    errors.push({
      code: "schema_invalid",
      pointer: "/catalogId",
      message: "catalogId must be a non-empty string",
    });
  }

  const protocolVersion = catalog.protocolVersion ?? "0.9";
  if (protocolVersion !== "1.0") {
    errors.push({
      code: "schema_invalid",
      pointer: "/protocolVersion",
      message: `Expected A2UI protocolVersion "1.0", got "${String(protocolVersion)}"`,
    });
  }

  if (catalog.metadata !== undefined) {
    validateMetadataExtensions(catalog.metadata, "/metadata", errors);
  }

  if (catalog.$defs !== undefined) {
    if (!isPlainObject(catalog.$defs)) {
      errors.push({ code: "schema_invalid", pointer: "/$defs", message: "$defs must be an object" });
    } else {
      for (const [defName, defSchema] of Object.entries(catalog.$defs)) {
        validateSupportedSchemaSubset(defSchema, catalog, joinPointer("/$defs", defName), errors);
      }
    }
  }

  const functions = new Map<string, RegisteredFunction>();
  if (catalog.functions !== undefined) {
    if (!isPlainObject(catalog.functions)) {
      errors.push({
        code: "schema_invalid",
        pointer: "/functions",
        message: "functions must be an object",
      });
    } else {
      for (const [fnName, rawFnDef] of Object.entries(catalog.functions)) {
        const fnPtr = joinPointer("/functions", fnName);
        if (!isValidUax31Identifier(fnName)) {
          errors.push({
            code: "schema_invalid",
            pointer: fnPtr,
            message: `Function name "${fnName}" must be a valid UAX #31 identifier`,
          });
          continue;
        }
        if (!isPlainObject(rawFnDef)) {
          errors.push({ code: "schema_invalid", pointer: fnPtr, message: "Function definition must be an object" });
          continue;
        }
        const fnDef = rawFnDef as unknown as FunctionDefinition;
        validateSupportedSchemaSubset(fnDef, catalog, fnPtr, errors);

        if (typeof fnDef.returnType !== "string" || !VALID_RETURN_TYPES.has(fnDef.returnType)) {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(fnPtr, "returnType"),
            message: `Invalid function returnType "${String(fnDef.returnType)}"`,
          });
        }
        const allowedCallers = fnDef.allowedCallers ?? "rendererOnly";
        if (!VALID_ALLOWED_CALLERS.has(allowedCallers)) {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(fnPtr, "allowedCallers"),
            message: `Invalid allowedCallers "${String(fnDef.allowedCallers)}"`,
          });
        }
        const requiresUserActivation = fnDef.requiresUserActivation ?? false;
        if (typeof requiresUserActivation !== "boolean") {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(fnPtr, "requiresUserActivation"),
            message: "requiresUserActivation must be a boolean",
          });
        }
        if (requiresUserActivation && allowedCallers !== "rendererOnly") {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(fnPtr, "allowedCallers"),
            message: 'Functions with requiresUserActivation=true must have allowedCallers="rendererOnly"',
          });
        }

        functions.set(fnName, {
          catalogId: catalog.catalogId,
          name: fnName,
          schema: fnDef,
          returnType: fnDef.returnType ?? "any",
          allowedCallers,
          requiresUserActivation: Boolean(requiresUserActivation),
        });
      }
    }
  }

  const components = new Map<string, RegisteredComponent>();
  if (catalog.components !== undefined) {
    if (!isPlainObject(catalog.components)) {
      errors.push({
        code: "schema_invalid",
        pointer: "/components",
        message: "components must be an object",
      });
    } else {
      for (const [compName, rawCompSchema] of Object.entries(catalog.components)) {
        const compPtr = joinPointer("/components", compName);
        if (compName === "Surface") {
          errors.push({
            code: "schema_invalid",
            pointer: compPtr,
            message: 'Component name "Surface" is reserved',
          });
          continue;
        }
        if (!isValidUax31Identifier(compName)) {
          errors.push({
            code: "schema_invalid",
            pointer: compPtr,
            message: `Component name "${compName}" must be a valid UAX #31 identifier`,
          });
          continue;
        }
        if (!isPlainObject(rawCompSchema)) {
          errors.push({
            code: "schema_invalid",
            pointer: compPtr,
            message: "Component definition must be an object",
          });
          continue;
        }
        const compSchema = rawCompSchema as unknown as JsonSchema;
        if (compSchema.anyOf !== undefined || compSchema.oneOf !== undefined) {
          errors.push({
            code: "schema_invalid",
            pointer: compPtr,
            message: `ComponentDefinition "${compName}" cannot have top-level anyOf or oneOf`,
          });
        }
        if (compSchema.metadata !== undefined) {
          validateMetadataExtensions(compSchema.metadata, joinPointer(compPtr, "metadata"), errors);
        }
        validateSupportedSchemaSubset(compSchema, catalog, compPtr, errors);

        // Verify component property schema is well-formed.
        collectEffectiveProperties(compSchema, catalog);

        components.set(compName, {
          catalogId: catalog.catalogId,
          name: compName,
          schema: compSchema,
          textFormat: {},
          checkable: schemaReferencesCheckable(compSchema),
          declaredCustomBareMixins: collectDeclaredCustomBareMixins(compSchema),
          childRefs: extractComponentChildRefs(compSchema, catalog),
          ...(compSchema.allowedParents ? { allowedParents: [...compSchema.allowedParents] } : {}),
          ...(compSchema.allowedChildren ? { allowedChildren: [...compSchema.allowedChildren] } : {}),
        });
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    catalog: {
      catalogId: catalog.catalogId,
      protocolVersion,
      definition: catalog,
      components,
      functions,
    },
  };
}
