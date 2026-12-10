// Catalog checks a domain catalog runs in its own CI (docs/authoring.md). Each check takes
// parsed JSON and returns findings; an empty list passes. No Node, NSH or DOM imports, so
// the same file runs under node and inside `nsh test`.

import { valueAt } from "../catalogs/standard/pointer.ts";
import { textFormatOf } from "../src/core/text/index.ts";

export interface Finding {
  readonly check: "visible-when-copy" | "prop-name" | "missing-value" | "data-as-of" | "block-appearance";
  readonly pointer: string;
  readonly message: string;
}

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

/** The part of an A2UI catalog_definition these checks read. */
export interface CatalogDocument {
  readonly catalogId: string;
  readonly components: { readonly [name: string]: JsonObject };
  readonly $defs?: { readonly [name: string]: Json };
}

const VISIBLE_WHEN_REF = "#/$defs/VisibleWhen";

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapePointer(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

function propertiesOf(definition: JsonObject): JsonObject {
  const properties = definition.properties;
  return isObject(properties) ? properties : {};
}

/**
 * D6: a catalog that offers `visibleWhen` copies schemas/visible-when.json verbatim into
 * `$defs.VisibleWhen` (same keys, same order, same values), and every `visibleWhen` prop is
 * exactly a `$ref` to that copy, so the Host can recognise the prop by name.
 */
export function checkVisibleWhenCopy(catalog: CatalogDocument, published: Json): Finding[] {
  const findings: Finding[] = [];
  const users: string[] = [];
  for (const [name, definition] of Object.entries(catalog.components)) {
    const prop = propertiesOf(definition).visibleWhen;
    if (prop === undefined) continue;
    const pointer = `/components/${escapePointer(name)}/properties/visibleWhen`;
    users.push(pointer);
    if (JSON.stringify(prop) !== JSON.stringify({ $ref: VISIBLE_WHEN_REF })) {
      findings.push({
        check: "visible-when-copy",
        pointer,
        message: `visibleWhen must be exactly {"$ref":"${VISIBLE_WHEN_REF}"}`,
      });
    }
  }
  if (users.length === 0) return findings;
  const copy = catalog.$defs?.VisibleWhen;
  if (copy === undefined) {
    findings.push({
      check: "visible-when-copy",
      pointer: "/$defs/VisibleWhen",
      message: `missing; ${users.length} component(s) use visibleWhen`,
    });
  } else if (JSON.stringify(copy) !== JSON.stringify(published)) {
    findings.push({
      check: "visible-when-copy",
      pointer: "/$defs/VisibleWhen",
      message: "differs from schemas/visible-when.json; copy it byte for byte",
    });
  }
  return findings;
}

/**
 * The closed A2UI basic JSON Schema keyword subset allowed inside component prop schemas.
 * Every keyword has one fixed role; any keyword outside this map fails closed as a finding.
 */
export const PROP_SCHEMA_KEYWORDS = {
  // Annotations: stripped before comparing signatures (docs/authoring.md).
  description: "annotation",
  title: "annotation",
  examples: "annotation",
  $comment: "annotation",
  // Reference: local `#...` resolves against the declaring catalog root at schema positions only.
  $ref: "ref",
  // Instance data: compared as literal JSON with nothing stripped or resolved.
  default: "literal",
  const: "literal",
  enum: "enum",
  // Subschema positions: traversed strictly by their JSON Schema grammar.
  properties: "schema-map",
  items: "schema",
  additionalProperties: "boolean-or-schema",
  oneOf: "schema-array",
  anyOf: "schema-array",
  allOf: "schema-array",
  not: "schema",
  // Scalar validation constraints.
  type: "type",
  required: "string-array",
  minLength: "number",
  maxLength: "number",
  pattern: "string",
  format: "string",
  minimum: "number",
  maximum: "number",
  exclusiveMinimum: "number",
  exclusiveMaximum: "number",
  multipleOf: "number",
  minItems: "number",
  maxItems: "number",
} as const;

type KeywordName = keyof typeof PROP_SCHEMA_KEYWORDS;

const SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);

interface WalkContext {
  readonly root: Json;
  readonly prop: string;
  readonly propPointer: string;
  readonly findings: Finding[];
}

type ParsedRef = { readonly local: true; readonly pointer: string } | { readonly local: false; readonly ref: string };

/** Parses a `$ref` at a schema position; throws on any malformed reference or JSON Pointer fragment. */
function parseRef(value: Json): ParsedRef {
  if (typeof value !== "string" || value.length === 0 || /\s/.test(value)) {
    throw new Error(`Malformed $ref: ${JSON.stringify(value)}`);
  }
  if (value.startsWith("#")) {
    return { local: true, pointer: decodeJsonPointerFragment(value.slice(1), value) };
  }
  const hash = value.indexOf("#");
  if (hash !== -1) {
    decodeJsonPointerFragment(value.slice(hash + 1), value);
  }
  return { local: false, ref: value };
}

function decodeJsonPointerFragment(fragment: string, rawRef: string): string {
  if (fragment.includes("#")) {
    throw new Error(`Malformed $ref JSON Pointer fragment: ${JSON.stringify(rawRef)}`);
  }
  const decoded = decodeURIComponent(fragment);
  if (decoded !== "" && !decoded.startsWith("/")) {
    throw new Error(`Malformed $ref JSON Pointer fragment: ${JSON.stringify(rawRef)}`);
  }
  if (/~(?![01])/.test(decoded)) {
    throw new Error(`Malformed $ref JSON Pointer escape: ${JSON.stringify(rawRef)}`);
  }
  return decoded;
}

/** Instance data with object keys sorted: compared as literal JSON, with nothing stripped or resolved. */
function literalSignature(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(literalSignature).join(",")}]`;
  if (!isObject(value)) return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${literalSignature(value[key]!)}`)
    .join(",")}}`;
}

function resolveLocalRef(
  pointer: string,
  rawRef: string,
  ctx: WalkContext,
  at: string,
  resolving: readonly string[],
): string | null {
  const cycleIndex = resolving.indexOf(pointer);
  if (cycleIndex !== -1) {
    return `{"$cycle":${resolving.length - cycleIndex}}`;
  }
  const target = valueAt(ctx.root, pointer) as Json | undefined;
  if (target === undefined) {
    ctx.findings.push({
      check: "prop-name",
      pointer: ctx.propPointer,
      message: `prop "${ctx.prop}" has unresolved local $ref ${JSON.stringify(rawRef)} (at ${at})`,
    });
    return null;
  }
  if (!isObject(target)) {
    ctx.findings.push({
      check: "prop-name",
      pointer: ctx.propPointer,
      message: `prop "${ctx.prop}" local $ref ${JSON.stringify(rawRef)} does not resolve to a schema object (at ${at})`,
    });
    return null;
  }
  return walkSchema(target, ctx, `#${pointer}`, [...resolving, pointer]);
}

/**
 * Walks one schema object closed over `PROP_SCHEMA_KEYWORDS`. Any keyword outside the subset or any
 * invalid keyword value records a finding and never guesses or skips; malformed `$ref`s throw.
 */
function walkSchema(
  schema: Json,
  ctx: WalkContext,
  at: string,
  resolving: readonly string[],
): string | null {
  if (!isObject(schema)) {
    ctx.findings.push({
      check: "prop-name",
      pointer: ctx.propPointer,
      message: `prop "${ctx.prop}" expected a schema object (at ${at || "/"})`,
    });
    return null;
  }

  const keys = Object.keys(schema).sort();
  let ok = true;
  const parts: [string, string][] = [];
  let localRefSig: string | null = null;

  for (const key of keys) {
    const keyAt = `${at}/${escapePointer(key)}`;
    if (!Object.hasOwn(PROP_SCHEMA_KEYWORDS, key)) {
      ctx.findings.push({
        check: "prop-name",
        pointer: ctx.propPointer,
        message: `prop "${ctx.prop}" uses keyword "${key}" outside the A2UI basic keyword subset (at ${keyAt})`,
      });
      ok = false;
      continue;
    }

    const role = PROP_SCHEMA_KEYWORDS[key as KeywordName];
    const value = schema[key]!;
    switch (role) {
      case "annotation":
        continue;

      case "ref": {
        const parsed = parseRef(value);
        if (!parsed.local) {
          parts.push([key, JSON.stringify(parsed.ref)]);
          break;
        }
        const resolved = resolveLocalRef(parsed.pointer, value as string, ctx, keyAt, resolving);
        if (resolved === null) {
          ok = false;
        } else {
          localRefSig = resolved;
          parts.push([key, resolved]);
        }
        break;
      }

      case "literal":
        parts.push([key, literalSignature(value)]);
        break;

      case "enum":
        if (!Array.isArray(value)) {
          ctx.findings.push({
            check: "prop-name",
            pointer: ctx.propPointer,
            message: `prop "${ctx.prop}" keyword "enum" must be an array (at ${keyAt})`,
          });
          ok = false;
          break;
        }
        parts.push([key, literalSignature(value)]);
        break;

      case "schema-map": {
        if (!isObject(value)) {
          ctx.findings.push({
            check: "prop-name",
            pointer: ctx.propPointer,
            message: `prop "${ctx.prop}" keyword "${key}" must be an object of schemas (at ${keyAt})`,
          });
          ok = false;
          break;
        }
        const entries: string[] = [];
        let mapOk = true;
        for (const propName of Object.keys(value).sort()) {
          const child = walkSchema(value[propName]!, ctx, `${keyAt}/${escapePointer(propName)}`, resolving);
          if (child === null) {
            mapOk = false;
            ok = false;
          } else {
            entries.push(`${JSON.stringify(propName)}:${child}`);
          }
        }
        if (mapOk) parts.push([key, `{${entries.join(",")}}`]);
        break;
      }

      case "schema": {
        const child = walkSchema(value, ctx, keyAt, resolving);
        if (child === null) ok = false;
        else parts.push([key, child]);
        break;
      }

      case "boolean-or-schema": {
        if (typeof value === "boolean") {
          parts.push([key, JSON.stringify(value)]);
          break;
        }
        const child = walkSchema(value, ctx, keyAt, resolving);
        if (child === null) ok = false;
        else parts.push([key, child]);
        break;
      }

      case "schema-array": {
        if (!Array.isArray(value)) {
          ctx.findings.push({
            check: "prop-name",
            pointer: ctx.propPointer,
            message: `prop "${ctx.prop}" keyword "${key}" must be an array of schemas (at ${keyAt})`,
          });
          ok = false;
          break;
        }
        const items: string[] = [];
        let arrOk = true;
        for (let i = 0; i < value.length; i += 1) {
          const child = walkSchema(value[i]!, ctx, `${keyAt}/${i}`, resolving);
          if (child === null) {
            arrOk = false;
            ok = false;
          } else {
            items.push(child);
          }
        }
        if (arrOk) parts.push([key, `[${items.join(",")}]`]);
        break;
      }

      case "type":
        if (typeof value !== "string" || !SCHEMA_TYPES.has(value)) {
          ctx.findings.push({
            check: "prop-name",
            pointer: ctx.propPointer,
            message: `prop "${ctx.prop}" keyword "type" must be a single JSON Schema type name (at ${keyAt})`,
          });
          ok = false;
          break;
        }
        parts.push([key, JSON.stringify(value)]);
        break;

      case "string-array":
        if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
          ctx.findings.push({
            check: "prop-name",
            pointer: ctx.propPointer,
            message: `prop "${ctx.prop}" keyword "${key}" must be an array of strings (at ${keyAt})`,
          });
          ok = false;
          break;
        }
        parts.push([key, JSON.stringify([...new Set(value)].sort())]);
        break;

      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          ctx.findings.push({
            check: "prop-name",
            pointer: ctx.propPointer,
            message: `prop "${ctx.prop}" keyword "${key}" must be a finite number (at ${keyAt})`,
          });
          ok = false;
          break;
        }
        parts.push([key, JSON.stringify(value)]);
        break;

      case "string":
        if (typeof value !== "string") {
          ctx.findings.push({
            check: "prop-name",
            pointer: ctx.propPointer,
            message: `prop "${ctx.prop}" keyword "${key}" must be a string (at ${keyAt})`,
          });
          ok = false;
          break;
        }
        parts.push([key, JSON.stringify(value)]);
        break;
    }
  }

  if (!ok) return null;
  // A standalone local $ref (aside from stripped annotations) carries the exact type of its target.
  if (localRefSig !== null && parts.length === 1) return localRefSig;
  return `{${parts.map(([key, sig]) => `${JSON.stringify(key)}:${sig}`).join(",")}}`;
}

/**
 * One prop name, one meaning: across every catalog installed together, a component prop
 * name has one type and one text format, using only keywords in `PROP_SCHEMA_KEYWORDS`.
 * Annotations (`description`, `title`, `examples`, `$comment`) do not count; `default`,
 * `const` and `enum` compare as literal JSON; a catalog-local `$ref` at an allowed schema
 * position resolves against the declaring catalog's root and throws when malformed.
 */
export function checkPropNames(catalogs: readonly CatalogDocument[]): Finding[] {
  const findings: Finding[] = [];
  const byName = new Map<string, Map<string, string[]>>();
  for (const catalog of catalogs) {
    for (const [component, definition] of Object.entries(catalog.components)) {
      for (const [prop, schema] of Object.entries(propertiesOf(definition))) {
        if (prop === "component") continue;
        const where = `${catalog.catalogId}#/components/${escapePointer(component)}/properties/${escapePointer(prop)}`;
        const format = textFormatOf(definition, prop);
        const schemaSignature = walkSchema(
          schema,
          { root: catalog as unknown as Json, prop, propPointer: where, findings },
          "",
          [],
        );
        if (schemaSignature === null) continue;
        const signature = `${format} ${schemaSignature}`;
        const signatures = byName.get(prop) ?? new Map<string, string[]>();
        signatures.set(signature, [...(signatures.get(signature) ?? []), where]);
        byName.set(prop, signatures);
      }
    }
  }
  for (const [prop, signatures] of byName) {
    if (signatures.size < 2) continue;
    const groups = [...signatures.values()];
    findings.push({
      check: "prop-name",
      pointer: groups[1]![0]!,
      message: `prop "${prop}" has ${signatures.size} different types or text formats: ${groups
        .map((group) => group.join(", "))
        .join(" | ")}`,
    });
  }
  return findings;
}
