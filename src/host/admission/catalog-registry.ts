import { BUILTIN_COMMON_DEFS, COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX } from "./common-types.ts";
import { joinPointer, localDefName } from "./pointer.ts";
import {
  collectEffectiveProperties,
  resolveSchemaRef,
  validateSupportedSchemaSubset,
} from "./schema-interpreter.ts";
import { extractComponentChildRefs } from "./topology.ts";
import {
  describeUntrustedValue,
  isPlainObject,
  type AdmissionError,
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

const BUILTIN_DEFS: ReadonlySet<JsonSchema> = new Set(Object.values(BUILTIN_COMMON_DEFS));

const STRUCTURAL_CHILD_DEFS: ReadonlySet<JsonSchema> = new Set([
  BUILTIN_COMMON_DEFS.Child!,
  BUILTIN_COMMON_DEFS.ChildList!,
  BUILTIN_COMMON_DEFS.ComponentId!,
]);

const RESERVED_COMPONENT_DEF_NAMES = new Set(["Child", "ChildList", "ComponentId", "CheckRule"]);

// The guards classify a `$ref` by what the validator resolves it to (catalog `$defs`, then the
// component root's `$defs`, then the common types), and follow only an authored local `$defs`
// target: common types are checked by identity, never walked.
function authoredLocalTarget(ref: string, target: JsonSchema | null): JsonSchema | null {
  return target !== null && localDefName(ref) !== null && !BUILTIN_DEFS.has(target) ? target : null;
}

function rejectChildRefsUnderCombiners(
  schema: unknown,
  catalog: CatalogDefinition,
  root: JsonSchema,
  pointer: string,
  underCombiner: string | null,
  isComponentRoot: boolean,
  errors: AdmissionError[],
  seen = new Set<string>(),
): void {
  if (!isPlainObject(schema)) return;

  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    const resolved = resolveSchemaRef(ref, catalog, root);
    if (resolved !== null && STRUCTURAL_CHILD_DEFS.has(resolved)) {
      if (underCombiner !== null) {
        errors.push({
          code: "schema_invalid",
          pointer: joinPointer(pointer, "$ref"),
          message: `Component schema cannot reference Child/ChildList/ComponentId under "${underCombiner}"`,
        });
      }
      return;
    }
    const target = authoredLocalTarget(ref, resolved);
    if (target !== null) {
      const visitKey = `${underCombiner ?? ""}:${ref}`;
      if (!seen.has(visitKey)) {
        seen.add(visitKey);
        rejectChildRefsUnderCombiners(target, catalog, root, pointer, underCombiner, false, errors, seen);
      }
    }
  }

  for (const mapKey of ["properties", "patternProperties"] as const) {
    const mapVal = schema[mapKey];
    if (isPlainObject(mapVal)) {
      for (const [k, child] of Object.entries(mapVal)) {
        rejectChildRefsUnderCombiners(
          child,
          catalog,
          root,
          joinPointer(joinPointer(pointer, mapKey), k),
          underCombiner,
          false,
          errors,
          seen,
        );
      }
    }
  }
  for (const singleKey of ["items", "contains", "additionalProperties", "unevaluatedProperties"] as const) {
    if (isPlainObject(schema[singleKey])) {
      rejectChildRefsUnderCombiners(
        schema[singleKey],
        catalog,
        root,
        joinPointer(pointer, singleKey),
        underCombiner,
        false,
        errors,
        seen,
      );
    }
  }
  for (const combinerKey of ["not", "if", "then", "else"] as const) {
    if (isPlainObject(schema[combinerKey])) {
      rejectChildRefsUnderCombiners(
        schema[combinerKey],
        catalog,
        root,
        joinPointer(pointer, combinerKey),
        underCombiner ?? combinerKey,
        false,
        errors,
        seen,
      );
    }
  }
  for (const listCombiner of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = schema[listCombiner];
    if (Array.isArray(branches)) {
      for (let i = 0; i < branches.length; i += 1) {
        const branch = branches[i];
        const branchPtr = joinPointer(joinPointer(pointer, listCombiner), i);
        // Allow top-level A2UI component mixin allOf (e.g. basic catalog Button combining Checkable + properties);
        // reject Child/ChildList/ComponentId under any combiner inside property schemas or nested combiners.
        const isTopMixinBranch =
          isComponentRoot &&
          listCombiner === "allOf" &&
          isPlainObject(branch) &&
          typeof branch.$ref !== "string";
        rejectChildRefsUnderCombiners(
          branch,
          catalog,
          root,
          branchPtr,
          isTopMixinBranch ? underCombiner : (underCombiner ?? listCombiner),
          false,
          errors,
          seen,
        );
      }
    }
  }
}

function rejectCheckRuleRefsInComponentSchema(
  schema: unknown,
  catalog: CatalogDefinition,
  root: JsonSchema,
  pointer: string,
  errors: AdmissionError[],
  seen = new Set<unknown>(),
): void {
  if (!isPlainObject(schema) || seen.has(schema)) return;
  seen.add(schema);

  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    const resolved = resolveSchemaRef(ref, catalog, root);
    if (resolved === BUILTIN_COMMON_DEFS.CheckRule) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "$ref"),
        message: "Component property schema must not reference common_types CheckRule",
      });
      return;
    }
    const target = authoredLocalTarget(ref, resolved);
    if (target !== null) {
      rejectCheckRuleRefsInComponentSchema(target, catalog, root, pointer, errors, seen);
    }
  }

  for (const mapKey of ["properties", "patternProperties"] as const) {
    const mapVal = schema[mapKey];
    if (isPlainObject(mapVal)) {
      for (const [k, child] of Object.entries(mapVal)) {
        rejectCheckRuleRefsInComponentSchema(
          child,
          catalog,
          root,
          joinPointer(joinPointer(pointer, mapKey), k),
          errors,
          seen,
        );
      }
    }
  }
  for (const singleKey of [
    "items",
    "contains",
    "additionalProperties",
    "unevaluatedProperties",
    "not",
    "if",
    "then",
    "else",
  ] as const) {
    if (isPlainObject(schema[singleKey])) {
      rejectCheckRuleRefsInComponentSchema(
        schema[singleKey],
        catalog,
        root,
        joinPointer(pointer, singleKey),
        errors,
        seen,
      );
    }
  }
  for (const listKey of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[listKey];
    if (Array.isArray(branches)) {
      for (let i = 0; i < branches.length; i += 1) {
        rejectCheckRuleRefsInComponentSchema(
          branches[i],
          catalog,
          root,
          joinPointer(joinPointer(pointer, listKey), i),
          errors,
          seen,
        );
      }
    }
  }
}

function schemaReferencesCheckable(schema: JsonSchema, seen = new Set<JsonSchema>()): boolean {
  if (!isPlainObject(schema) || seen.has(schema)) return false;
  seen.add(schema);
  if (
    schema.$ref === `${COMMON_TYPES_PREFIX}Checkable` ||
    schema.$ref === `${COMMON_TYPES_ABS_PREFIX}Checkable`
  ) {
    return true;
  }
  if (isPlainObject(schema.properties) && Object.hasOwn(schema.properties, "@checks")) return true;
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.some((branch) => isPlainObject(branch) && schemaReferencesCheckable(branch, seen));
  }
  return false;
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
      message: `Expected A2UI protocolVersion "1.0", got ${describeUntrustedValue(protocolVersion)}`,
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
            message: `Invalid function returnType`,
          });
        }
        const hasAllowedCallers =
          Object.hasOwn(rawFnDef, "allowedCallers") && rawFnDef.allowedCallers !== undefined;
        const allowedCallers = hasAllowedCallers ? rawFnDef.allowedCallers : "rendererOnly";
        if (typeof allowedCallers !== "string" || !VALID_ALLOWED_CALLERS.has(allowedCallers)) {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(fnPtr, "allowedCallers"),
            message: `Invalid allowedCallers (expected rendererOnly, agentOnly, or rendererOrAgent)`,
          });
        }
        const hasRequiresActivation =
          Object.hasOwn(rawFnDef, "requiresUserActivation") &&
          rawFnDef.requiresUserActivation !== undefined;
        const requiresUserActivation = hasRequiresActivation
          ? rawFnDef.requiresUserActivation
          : false;
        if (typeof requiresUserActivation !== "boolean") {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(fnPtr, "requiresUserActivation"),
            message: "requiresUserActivation must be a boolean",
          });
        }
        if (requiresUserActivation === true && allowedCallers !== "rendererOnly") {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(fnPtr, "allowedCallers"),
            message: 'Functions with requiresUserActivation=true must have allowedCallers="rendererOnly"',
          });
        }

        if (
          typeof allowedCallers === "string" &&
          VALID_ALLOWED_CALLERS.has(allowedCallers) &&
          typeof requiresUserActivation === "boolean"
        ) {
          functions.set(fnName, {
            catalogId: catalog.catalogId,
            name: fnName,
            schema: fnDef,
            returnType: fnDef.returnType ?? "any",
            allowedCallers: allowedCallers as "rendererOnly" | "agentOnly" | "rendererOrAgent",
            requiresUserActivation,
          });
        }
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
        const preCompErrors = errors.length;
        if (compSchema.anyOf !== undefined || compSchema.oneOf !== undefined) {
          errors.push({
            code: "schema_invalid",
            pointer: compPtr,
            message: `ComponentDefinition "${compName}" cannot have top-level anyOf or oneOf`,
          });
        }
        if (Object.hasOwn(rawCompSchema, "metadata") && rawCompSchema.metadata !== undefined) {
          validateMetadataExtensions(rawCompSchema.metadata, joinPointer(compPtr, "metadata"), errors);
        }

        let validatedAllowedParents: string[] | undefined;
        if (
          Object.hasOwn(rawCompSchema, "allowedParents") &&
          rawCompSchema.allowedParents !== undefined
        ) {
          if (
            !Array.isArray(rawCompSchema.allowedParents) ||
            rawCompSchema.allowedParents.some((x) => typeof x !== "string" || x.length === 0)
          ) {
            errors.push({
              code: "schema_invalid",
              pointer: joinPointer(compPtr, "allowedParents"),
              message: "allowedParents must be an array of non-empty strings",
            });
          } else {
            validatedAllowedParents = [...rawCompSchema.allowedParents];
          }
        }

        let validatedAllowedChildren: string[] | undefined;
        if (
          Object.hasOwn(rawCompSchema, "allowedChildren") &&
          rawCompSchema.allowedChildren !== undefined
        ) {
          if (
            !Array.isArray(rawCompSchema.allowedChildren) ||
            rawCompSchema.allowedChildren.some((x) => typeof x !== "string" || x.length === 0)
          ) {
            errors.push({
              code: "schema_invalid",
              pointer: joinPointer(compPtr, "allowedChildren"),
              message: "allowedChildren must be an array of non-empty strings",
            });
          } else {
            validatedAllowedChildren = [...rawCompSchema.allowedChildren];
          }
        }

        // Topology and the renderer resolve these names to the common types, so a component-local
        // definition would make the guards and the validator disagree with them.
        if (isPlainObject(compSchema.$defs)) {
          for (const defName of Object.keys(compSchema.$defs)) {
            if (RESERVED_COMPONENT_DEF_NAMES.has(defName)) {
              errors.push({
                code: "schema_invalid",
                pointer: joinPointer(joinPointer(compPtr, "$defs"), defName),
                message: `Component-local $defs must not redefine the common type "${defName}"`,
              });
            }
          }
        }
        validateSupportedSchemaSubset(compSchema, catalog, compPtr, errors);
        rejectCheckRuleRefsInComponentSchema(compSchema, catalog, compSchema, compPtr, errors);
        rejectChildRefsUnderCombiners(compSchema, catalog, compSchema, compPtr, null, true, errors);

        if (errors.length > preCompErrors) continue;

        // Verify component property schema is well-formed.
        collectEffectiveProperties(compSchema, catalog);

        components.set(compName, {
          catalogId: catalog.catalogId,
          name: compName,
          schema: compSchema,
          textFormat: Object.create(null) as Record<string, "markdown-subset">,
          checkable: schemaReferencesCheckable(compSchema),
          childRefs: extractComponentChildRefs(compSchema, catalog),
          ...(validatedAllowedParents !== undefined
            ? { allowedParents: validatedAllowedParents }
            : {}),
          ...(validatedAllowedChildren !== undefined
            ? { allowedChildren: validatedAllowedChildren }
            : {}),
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
