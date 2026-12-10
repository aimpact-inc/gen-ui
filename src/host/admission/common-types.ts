import { ownGet, type JsonSchema } from "./types.ts";

/**
 * Built-in A2UI v1.0 `common_types.json` `$defs` (pinned to `a2ui-project/a2ui@5086aa3`).
 * Strict v1.0 only: `DataBinding` accepts ONLY `{"@path": string}`, never bare `{path}`.
 */
export const BUILTIN_COMMON_DEFS: Readonly<Record<string, JsonSchema>> = {
  ComponentId: {
    type: "string",
    minLength: 1,
  },
  CallId: {
    type: "string",
    minLength: 1,
  },
  Extensions: {
    type: "object",
    patternProperties: {
      "^[\\p{XID_Start}_][\\p{XID_Continue}]*$": {},
    },
    additionalProperties: false,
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
  ComponentCommon: {
    type: "object",
    properties: {
      id: { $ref: "common_types.json#/$defs/ComponentId" },
      "@catalogId": { type: "string" },
      "@accessibility": { $ref: "common_types.json#/$defs/AccessibilityAttributes" },
      "@metadata": {
        type: "object",
        properties: {
          extensions: { $ref: "common_types.json#/$defs/Extensions" },
        },
        additionalProperties: false,
      },
    },
    required: ["id"],
  },
  Child: {
    $ref: "common_types.json#/$defs/ComponentId",
  },
  ChildList: {
    oneOf: [
      {
        type: "array",
        items: { $ref: "common_types.json#/$defs/ComponentId" },
      },
      {
        type: "object",
        properties: {
          componentId: { $ref: "common_types.json#/$defs/ComponentId" },
          path: { type: "string" },
        },
        required: ["componentId", "path"],
        additionalProperties: false,
      },
    ],
  },
  DataBinding: {
    type: "object",
    properties: {
      "@path": { type: "string" },
    },
    required: ["@path"],
    additionalProperties: false,
  },
  DynamicValue: {
    oneOf: [
      { type: "string" },
      { type: "number" },
      { type: "boolean" },
      { type: "array" },
      {
        type: "object",
        propertyNames: {
          not: {
            pattern: "^@([^@]|$)",
          },
        },
        not: {
          anyOf: [{ required: ["@path"] }, { required: ["@call"] }],
        },
      },
      { $ref: "common_types.json#/$defs/DataBinding" },
      { $ref: "common_types.json#/$defs/FunctionCall" },
    ],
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
  FunctionCommon: {
    type: "object",
    properties: {
      "@call": { type: "string" },
      catalogId: { type: "string" },
    },
    required: ["@call"],
  },
  IndexSystemFunction: {
    type: "object",
    properties: {
      "@call": { const: "@index" },
      args: {
        type: "object",
        properties: {
          offset: { $ref: "common_types.json#/$defs/DynamicNumber" },
        },
        unevaluatedProperties: false,
      },
    },
    required: ["@call"],
    unevaluatedProperties: false,
    returnType: "number",
  },
  FunctionCall: {
    type: "object",
    properties: {
      "@call": { type: "string" },
      catalogId: { type: "string" },
      args: { type: "object" },
    },
    required: ["@call"],
    additionalProperties: false,
  },
  CheckRule: {
    type: "object",
    properties: {
      condition: {
        oneOf: [
          { $ref: "common_types.json#/$defs/DataBinding" },
          { $ref: "common_types.json#/$defs/FunctionCall" },
        ],
      },
      message: { type: "string" },
    },
    required: ["condition"],
    additionalProperties: false,
  },
  Checkable: {
    type: "object",
    properties: {
      "@checks": {
        type: "array",
        items: { $ref: "common_types.json#/$defs/CheckRule" },
      },
    },
  },
  Action: {
    oneOf: [
      {
        type: "object",
        properties: {
          event: {
            type: "object",
            properties: {
              name: { type: "string" },
              userMessage: { $ref: "common_types.json#/$defs/DynamicString" },
              context: {
                type: "object",
                additionalProperties: { $ref: "common_types.json#/$defs/DynamicValue" },
              },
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
  Surface: {
    type: "object",
    allowedParents: [],
    properties: {
      component: { const: "Surface" },
      child: { const: "root" },
    },
    additionalProperties: false,
  },
  FunctionResponse: {
    type: "object",
    properties: {
      functionCallId: { $ref: "common_types.json#/$defs/CallId" },
      value: {},
      error: {
        type: "object",
        properties: {
          code: { type: "string" },
          message: { type: "string" },
        },
        required: ["code", "message"],
        additionalProperties: false,
      },
    },
    required: ["functionCallId"],
    oneOf: [{ required: ["value"] }, { required: ["error"] }],
    additionalProperties: false,
  },
};

export type CommonTypeName = keyof typeof BUILTIN_COMMON_DEFS;

export const COMMON_TYPES_PREFIX = "common_types.json#/$defs/";
export const COMMON_TYPES_ABS_PREFIX =
  "https://a2ui.org/specification/v1_0/common_types.json#/$defs/";

export function resolveCommonTypeRef(ref: string): JsonSchema | null {
  if (ref.startsWith(COMMON_TYPES_PREFIX)) {
    const name = ref.slice(COMMON_TYPES_PREFIX.length);
    return ownGet(BUILTIN_COMMON_DEFS, name) ?? null;
  }
  if (ref.startsWith(COMMON_TYPES_ABS_PREFIX)) {
    const name = ref.slice(COMMON_TYPES_ABS_PREFIX.length);
    return ownGet(BUILTIN_COMMON_DEFS, name) ?? null;
  }
  return null;
}

/** Canonical published `visibleWhen` schema (ADR-068 D6): literal filter keys only. */
export const VISIBLE_WHEN_CANONICAL_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    filter: { type: "string", minLength: 1 },
    in: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
    },
  },
  required: ["filter", "in"],
  additionalProperties: false,
};
