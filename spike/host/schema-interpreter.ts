import type {
  AdmissionError,
  CatalogDefinition,
  ComAimpactGenuiDeclaration,
  JsonSchema,
  RegisteredCatalog,
  RegisteredComponent,
} from "./types.ts";

const EXTENSION_KEY = "com_aimpact_genui";
const UAX31_KEY_RE = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;
const SINGLE_AT_KEY_RE = /^@([^@]|$)/;
const DATA_BINDING_REF = "common_types.json#/$defs/DataBinding";
const DECL_ALLOWED_KEYS = new Set(["hostBound", "dataProp", "evidence", "citable", "asOf"]);
const DATA_MODEL_WRITER_FN_NAMES = new Set(["updateDataModel", "setDataModel", "writeDataModel"]);

export const VISIBLE_WHEN_CANONICAL_SCHEMA = {
  type: "object",
  properties: {
    filter: { type: "string", minLength: 1 },
    in: { type: "array", items: { type: "string" }, minItems: 1 },
  },
  required: ["filter", "in"],
  additionalProperties: false,
} as const;

const BUILTIN_COMMON_DEFS: Readonly<Record<string, JsonSchema>> = {
  ComponentId: { type: "string", minLength: 1 },
  CallId: { type: "string", minLength: 1 },
  DataBinding: {
    type: "object",
    properties: { "@path": { type: "string", minLength: 1 } },
    required: ["@path"],
    additionalProperties: false,
  },
  Child: { $ref: "common_types.json#/$defs/ComponentId" },
  ChildList: {
    oneOf: [
      { type: "array", items: { $ref: "common_types.json#/$defs/ComponentId" } },
      {
        type: "object",
        properties: {
          componentId: { $ref: "common_types.json#/$defs/ComponentId" },
          path: { type: "string", minLength: 1 },
        },
        required: ["componentId", "path"],
        additionalProperties: false,
      },
    ],
  },
  FunctionCall: {
    type: "object",
    properties: {
      "@call": { type: "string", minLength: 1 },
      catalogId: { type: "string", minLength: 1 },
      args: { type: "object" },
    },
    required: ["@call"],
    additionalProperties: false,
  },
  DynamicString: {
    oneOf: [
      { type: "string" },
      { $ref: "common_types.json#/$defs/DataBinding" },
      { $ref: "common_types.json#/$defs/FunctionCall" },
    ],
  },
  DynamicNumber: {
    oneOf: [
      { type: "number" },
      { $ref: "common_types.json#/$defs/DataBinding" },
      { $ref: "common_types.json#/$defs/FunctionCall" },
    ],
  },
  DynamicBoolean: {
    oneOf: [
      { type: "boolean" },
      { $ref: "common_types.json#/$defs/DataBinding" },
      { $ref: "common_types.json#/$defs/FunctionCall" },
    ],
  },
  DynamicStringList: {
    oneOf: [
      { type: "array", items: { type: "string" } },
      { $ref: "common_types.json#/$defs/DataBinding" },
      { $ref: "common_types.json#/$defs/FunctionCall" },
    ],
  },
  DynamicValue: {
    oneOf: [
      { type: "string" },
      { type: "number" },
      { type: "boolean" },
      { type: "array" },
      { $ref: "common_types.json#/$defs/DataBinding" },
      { $ref: "common_types.json#/$defs/FunctionCall" },
      { type: "object" },
    ],
  },
  AccessibilityAttributes: {
    type: "object",
    properties: {
      label: { $ref: "common_types.json#/$defs/DynamicString" },
      description: { $ref: "common_types.json#/$defs/DynamicString" },
      live: { type: "string", enum: ["off", "polite", "assertive"] },
      hidden: { $ref: "common_types.json#/$defs/DynamicBoolean" },
    },
    additionalProperties: false,
  },
  Action: {
    oneOf: [
      {
        type: "object",
        properties: {
          event: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1 },
              userMessage: { $ref: "common_types.json#/$defs/DynamicString" },
              context: { type: "object" },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        required: ["event"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          functionCall: { $ref: "common_types.json#/$defs/FunctionCall" },
        },
        required: ["functionCall"],
        additionalProperties: false,
      },
    ],
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function escapePointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function joinPointer(base: string, token: string | number): string {
  return `${base}/${escapePointerToken(String(token))}`;
}

export function unescapePointerToken(token: string): string {
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

function resolveRef(ref: string, catalog: CatalogDefinition): JsonSchema | null {
  if (ref.startsWith("common_types.json#/$defs/")) {
    const defName = ref.slice("common_types.json#/$defs/".length);
    return BUILTIN_COMMON_DEFS[defName] ?? null;
  }
  if (ref.startsWith("#/$defs/")) {
    const defName = ref.slice("#/$defs/".length);
    return catalog.$defs?.[defName] ?? null;
  }
  if (ref.startsWith("#/components/")) {
    const compName = ref.slice("#/components/".length);
    return catalog.components?.[compName] ?? null;
  }
  return null;
}

function isExactDataBindingSchema(schema: JsonSchema, catalog: CatalogDefinition): boolean {
  if (schema.$ref === DATA_BINDING_REF) return true;
  if (schema.$ref) {
    const target = resolveRef(schema.$ref, catalog);
    return target !== null && isExactDataBindingSchema(target, catalog);
  }
  if (schema.oneOf || schema.anyOf || schema.allOf) return false;
  if (schema.type !== "object") return false;
  const props = schema.properties;
  if (!props) return false;
  const propKeys = Object.keys(props);
  return (
    propKeys.length === 1 &&
    propKeys[0] === "@path" &&
    props["@path"]?.type === "string" &&
    schema.required?.length === 1 &&
    schema.required[0] === "@path" &&
    schema.additionalProperties === false
  );
}

function isExactVisibleWhenSchema(schema: JsonSchema, catalog: CatalogDefinition): boolean {
  const resolved = schema.$ref ? resolveRef(schema.$ref, catalog) : schema;
  if (!resolved || resolved.type !== "object") return false;
  if (resolved.additionalProperties !== false) return false;
  const props = resolved.properties;
  if (!props) return false;
  const keys = Object.keys(props).sort();
  if (keys.length !== 2 || keys[0] !== "filter" || keys[1] !== "in") return false;
  const filterProp = props.filter;
  const inProp = props.in;
  if (!filterProp || filterProp.type !== "string" || filterProp.$ref || filterProp.oneOf || filterProp.anyOf) {
    return false;
  }
  if (
    !inProp ||
    inProp.type !== "array" ||
    !inProp.items ||
    inProp.items.type !== "string" ||
    inProp.items.$ref ||
    inProp.items.oneOf ||
    inProp.items.anyOf
  ) {
    return false;
  }
  const req = [...(resolved.required ?? [])].sort();
  return req.length === 2 && req[0] === "filter" && req[1] === "in";
}

function containsNumericOrFunctionSchema(schema: JsonSchema, catalog: CatalogDefinition, seen = new Set<JsonSchema>()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  if (schema.$ref) {
    if (
      schema.$ref === "common_types.json#/$defs/DynamicNumber" ||
      schema.$ref === "common_types.json#/$defs/FunctionCall" ||
      schema.$ref === "common_types.json#/$defs/DynamicValue"
    ) {
      return true;
    }
    const target = resolveRef(schema.$ref, catalog);
    return target ? containsNumericOrFunctionSchema(target, catalog, seen) : false;
  }
  if (schema.type === "number" || schema.type === "integer") return true;
  if (typeof schema.const === "number") return true;
  if (schema.enum?.some((item) => typeof item === "number")) return true;
  if (schema.properties) {
    if ("@call" in schema.properties) return true;
    for (const child of Object.values(schema.properties)) {
      if (containsNumericOrFunctionSchema(child, catalog, seen)) return true;
    }
  }
  if (schema.items && containsNumericOrFunctionSchema(schema.items, catalog, seen)) return true;
  for (const branch of [...(schema.oneOf ?? []), ...(schema.anyOf ?? []), ...(schema.allOf ?? [])]) {
    if (containsNumericOrFunctionSchema(branch, catalog, seen)) return true;
  }
  return false;
}

function isAllowedAuxiliaryPropForHostBound(
  propName: string,
  schema: JsonSchema,
  catalog: CatalogDefinition,
): boolean {
  if (propName === "visibleWhen") {
    return isExactVisibleWhenSchema(schema, catalog);
  }
  const resolved = schema.$ref ? resolveRef(schema.$ref, catalog) : schema;
  if (!resolved) return false;
  if (resolved.oneOf || resolved.anyOf || resolved.allOf) return false;
  if (resolved.type === "boolean") return true;
  if (resolved.type === "string") {
    // Plain JSON string (D3.5-governed text) or string enum.
    if (resolved.enum) {
      return resolved.enum.every((v) => typeof v === "string");
    }
    return true;
  }
  if (resolved.type === "array" && resolved.items && !resolved.items.$ref && resolved.items.type === "string") {
    return true;
  }
  return false;
}

function validateDeclaration(
  raw: unknown,
  pointer: string,
): { ok: true; declaration: ComAimpactGenuiDeclaration } | { ok: false; error: AdmissionError } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: { code: "registration_declaration", pointer, message: "com_aimpact_genui declaration must be an object" },
    };
  }
  for (const key of Object.keys(raw)) {
    if (!DECL_ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        error: {
          code: "registration_declaration",
          pointer: joinPointer(pointer, key),
          message: `Unexpected key "${key}" in com_aimpact_genui declaration`,
        },
      };
    }
  }
  if (raw.hostBound !== true) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer: joinPointer(pointer, "hostBound"),
        message: "com_aimpact_genui.hostBound must be true",
      },
    };
  }
  if (typeof raw.dataProp !== "string" || raw.dataProp.length === 0) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer: joinPointer(pointer, "dataProp"),
        message: "com_aimpact_genui.dataProp must be a non-empty string",
      },
    };
  }
  if (!Array.isArray(raw.evidence) || raw.evidence.some((p) => typeof p !== "string" || !p.startsWith("/"))) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer: joinPointer(pointer, "evidence"),
        message: "com_aimpact_genui.evidence must be an array of JSON Pointers",
      },
    };
  }
  if (typeof raw.citable !== "boolean") {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer: joinPointer(pointer, "citable"),
        message: "com_aimpact_genui.citable must be a boolean",
      },
    };
  }
  if (raw.asOf !== undefined && (typeof raw.asOf !== "string" || !raw.asOf.startsWith("/"))) {
    return {
      ok: false,
      error: {
        code: "registration_declaration",
        pointer: joinPointer(pointer, "asOf"),
        message: "com_aimpact_genui.asOf must be a JSON Pointer string",
      },
    };
  }
  return {
    ok: true,
    declaration: {
      hostBound: true,
      dataProp: raw.dataProp,
      evidence: [...raw.evidence],
      citable: raw.citable,
      ...(raw.asOf !== undefined ? { asOf: raw.asOf } : {}),
    },
  };
}

function validateRefsSupported(schema: JsonSchema, catalog: CatalogDefinition, pointer: string, errors: AdmissionError[]): void {
  if (schema.$ref !== undefined) {
    if (resolveRef(schema.$ref, catalog) === null) {
      errors.push({
        code: "schema_invalid",
        pointer: joinPointer(pointer, "$ref"),
        message: `Unsupported or remote $ref "${schema.$ref}"`,
      });
    }
  }
  if (schema.properties) {
    for (const [key, child] of Object.entries(schema.properties)) {
      validateRefsSupported(child, catalog, joinPointer(joinPointer(pointer, "properties"), key), errors);
    }
  }
  if (schema.items) {
    validateRefsSupported(schema.items, catalog, joinPointer(pointer, "items"), errors);
  }
  for (const [k, list] of [
    ["oneOf", schema.oneOf],
    ["anyOf", schema.anyOf],
    ["allOf", schema.allOf],
  ] as const) {
    if (list) {
      list.forEach((branch, idx) => validateRefsSupported(branch, catalog, joinPointer(joinPointer(pointer, k), idx), errors));
    }
  }
}

/**
 * Registers and strictly validates an A2UI v1.0 catalog definition (ADR-068 D3.1, D3.4, O2 (c)).
 * Uses pure schema interpretation with zero runtime code generation.
 */
export function registerCatalog(
  rawCatalog: unknown,
  options: { readonly profileEnabled?: boolean } = {},
): { ok: true; catalog: RegisteredCatalog } | { ok: false; errors: AdmissionError[] } {
  const profileEnabled = options.profileEnabled ?? true;
  const errors: AdmissionError[] = [];

  if (!isRecord(rawCatalog)) {
    return { ok: false, errors: [{ code: "schema_invalid", pointer: "", message: "Catalog must be an object" }] };
  }
  const catalog = rawCatalog as unknown as CatalogDefinition;

  if (typeof catalog.catalogId !== "string" || catalog.catalogId.length === 0) {
    errors.push({ code: "schema_invalid", pointer: "/catalogId", message: "catalogId must be a non-empty string" });
  }
  const protocolVersion = catalog.protocolVersion ?? "0.9";
  if (protocolVersion !== "1.0") {
    errors.push({
      code: "schema_invalid",
      pointer: "/protocolVersion",
      message: `Expected A2UI protocolVersion "1.0", got "${String(protocolVersion)}"`,
    });
  }

  // Validate extension keys on catalog metadata (UAX #31).
  if (catalog.metadata?.extensions) {
    for (const key of Object.keys(catalog.metadata.extensions)) {
      if (!UAX31_KEY_RE.test(key)) {
        errors.push({
          code: "schema_invalid",
          pointer: joinPointer("/metadata/extensions", key),
          message: `Invalid extension key "${key}"`,
        });
      }
    }
  }

  // D3.4: reject catalog functions that write literals into the data model when profile is on.
  if (profileEnabled && catalog.functions && isRecord(catalog.functions)) {
    for (const [fnName, fnDef] of Object.entries(catalog.functions)) {
      const ext = (fnDef as { metadata?: { extensions?: Record<string, unknown> } })?.metadata?.extensions?.[EXTENSION_KEY];
      const writesFlag = isRecord(ext) && ext.writesDataModel === true;
      if (DATA_MODEL_WRITER_FN_NAMES.has(fnName) || writesFlag) {
        errors.push({
          code: "data_model_write",
          pointer: joinPointer("/functions", fnName),
          message: `Catalog function "${fnName}" writes to the data model and is forbidden under host-binding profile`,
        });
      }
    }
  }

  const components = new Map<string, RegisteredComponent>();
  if (catalog.components && isRecord(catalog.components)) {
    for (const [compName, compSchema] of Object.entries(catalog.components)) {
      const compPtr = joinPointer("/components", compName);
      if (compName === "Surface") {
        errors.push({ code: "schema_invalid", pointer: compPtr, message: 'Component name "Surface" is reserved' });
        continue;
      }
      validateRefsSupported(compSchema, catalog, compPtr, errors);

      let hostBound: ComAimpactGenuiDeclaration | undefined;
      const rawExt = compSchema.metadata?.extensions?.[EXTENSION_KEY];
      if (rawExt !== undefined) {
        const parsed = validateDeclaration(rawExt, joinPointer(compPtr, `metadata/extensions/${EXTENSION_KEY}`));
        if (!parsed.ok) {
          errors.push(parsed.error);
          continue;
        }
        hostBound = parsed.declaration;

        // D3.1 checks on Host-bound component schema.
        const props = compSchema.properties ?? {};
        const dataPropSchema = props[hostBound.dataProp];
        if (!dataPropSchema || !isExactDataBindingSchema(dataPropSchema, catalog)) {
          errors.push({
            code: "registration_data_prop",
            pointer: joinPointer(joinPointer(compPtr, "properties"), hostBound.dataProp),
            message: `Host-bound component "${compName}" dataProp "${hostBound.dataProp}" must be typed strictly as DataBinding`,
          });
        }
        if (!compSchema.required?.includes(hostBound.dataProp)) {
          errors.push({
            code: "registration_data_prop",
            pointer: joinPointer(compPtr, "required"),
            message: `Host-bound component "${compName}" must require dataProp "${hostBound.dataProp}"`,
          });
        }

        for (const [propName, propSchema] of Object.entries(props)) {
          const propPtr = joinPointer(joinPointer(compPtr, "properties"), propName);
          if (propName === "component") continue;
          if (propName === hostBound.dataProp) continue;

          if (isExactDataBindingSchema(propSchema, catalog)) {
            errors.push({
              code: "registration_data_prop",
              pointer: propPtr,
              message: `Host-bound component "${compName}" may declare only one DataBinding prop ("${hostBound.dataProp}")`,
            });
            continue;
          }
          if (containsNumericOrFunctionSchema(propSchema, catalog)) {
            errors.push({
              code: "registration_numeric_prop",
              pointer: propPtr,
              message: `Host-bound component "${compName}" prop "${propName}" must not allow numbers, DynamicNumber, or function calls`,
            });
            continue;
          }
          if (!isAllowedAuxiliaryPropForHostBound(propName, propSchema, catalog)) {
            errors.push({
              code: "registration_prop_type",
              pointer: propPtr,
              message: `Host-bound component "${compName}" prop "${propName}" is not an allowed enum, boolean, string[], plain string, or visibleWhen`,
            });
          }
        }
      }

      components.set(compName, {
        catalogId: catalog.catalogId,
        name: compName,
        schema: compSchema,
        ...(hostBound ? { hostBound } : {}),
      });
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
    },
  };
}

/**
 * Pure JSON Schema subset interpreter (O2 (c)): evaluates a value against a catalog schema
 * without `eval` or `new Function`, returning RFC 6901 JSON Pointer errors.
 */
export function validateValueAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  catalog: CatalogDefinition,
  pointer: string,
  extraAllowedObjectKeys?: ReadonlySet<string>,
): AdmissionError[] {
  if (schema.$ref) {
    const resolved = resolveRef(schema.$ref, catalog);
    if (!resolved) {
      return [{ code: "schema_invalid", pointer, message: `Unresolved $ref ${schema.$ref}` }];
    }
    return validateValueAgainstSchema(value, resolved, catalog, pointer, extraAllowedObjectKeys);
  }

  if (schema.not) {
    const subErrors = validateValueAgainstSchema(value, schema.not, catalog, pointer);
    if (subErrors.length === 0) {
      return [{ code: "schema_invalid", pointer, message: "Value matched forbidden 'not' schema" }];
    }
  }

  if (schema.allOf) {
    const allErrors: AdmissionError[] = [];
    for (const branch of schema.allOf) {
      allErrors.push(...validateValueAgainstSchema(value, branch, catalog, pointer, extraAllowedObjectKeys));
    }
    if (allErrors.length > 0) return allErrors;
  }

  if (schema.oneOf) {
    const matches = schema.oneOf.filter(
      (branch) => validateValueAgainstSchema(value, branch, catalog, pointer).length === 0,
    );
    if (matches.length !== 1) {
      return [
        {
          code: "schema_invalid",
          pointer,
          message: `Value matched ${matches.length} branches of oneOf (expected exactly 1)`,
        },
      ];
    }
  }

  if (schema.anyOf) {
    const matches = schema.anyOf.filter(
      (branch) => validateValueAgainstSchema(value, branch, catalog, pointer).length === 0,
    );
    if (matches.length === 0) {
      return [{ code: "schema_invalid", pointer, message: "Value matched no branch of anyOf" }];
    }
  }

  if (schema.const !== undefined && value !== schema.const) {
    return [{ code: "schema_invalid", pointer, message: `Expected const ${JSON.stringify(schema.const)}` }];
  }

  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    return [{ code: "schema_invalid", pointer, message: `Expected one of ${JSON.stringify(schema.enum)}` }];
  }

  if (schema.type) {
    const matchesType =
      (schema.type === "string" && typeof value === "string") ||
      (schema.type === "number" && typeof value === "number" && Number.isFinite(value)) ||
      (schema.type === "integer" && typeof value === "number" && Number.isInteger(value)) ||
      (schema.type === "boolean" && typeof value === "boolean") ||
      (schema.type === "null" && value === null) ||
      (schema.type === "array" && Array.isArray(value)) ||
      (schema.type === "object" && isRecord(value));
    if (!matchesType) {
      return [{ code: "schema_invalid", pointer, message: `Expected type ${schema.type}` }];
    }
  }

  const errors: AdmissionError[] = [];

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({ code: "schema_invalid", pointer, message: `String shorter than minLength ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push({ code: "schema_invalid", pointer, message: `String longer than maxLength ${schema.maxLength}` });
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({ code: "schema_invalid", pointer, message: `Array shorter than minItems ${schema.minItems}` });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push({ code: "schema_invalid", pointer, message: `Array longer than maxItems ${schema.maxItems}` });
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        errors.push(...validateValueAgainstSchema(value[i], schema.items, catalog, joinPointer(pointer, i)));
      }
    }
  }

  if (isRecord(value)) {
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value)) {
          errors.push({
            code: "schema_invalid",
            pointer: joinPointer(pointer, reqKey),
            message: `Missing required property "${reqKey}"`,
          });
        }
      }
    }
    const props = schema.properties ?? {};
    for (const [key, propVal] of Object.entries(value)) {
      if (key in props) {
        errors.push(...validateValueAgainstSchema(propVal, props[key]!, catalog, joinPointer(pointer, key)));
      } else if (extraAllowedObjectKeys?.has(key)) {
        continue;
      } else if (schema.additionalProperties === false) {
        errors.push({
          code: "schema_invalid",
          pointer: joinPointer(pointer, key),
          message: `Unexpected property "${key}"`,
        });
      } else if (isRecord(schema.additionalProperties)) {
        errors.push(
          ...validateValueAgainstSchema(
            propVal,
            schema.additionalProperties as JsonSchema,
            catalog,
            joinPointer(pointer, key),
          ),
        );
      }
    }
  }

  return errors;
}

export function isSingleAtKeyObject(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.keys(value).some((k) => SINGLE_AT_KEY_RE.test(k));
}
