// Catalog checks a domain catalog runs in its own CI (docs/authoring.md). Each check takes
// parsed JSON and returns findings; an empty list passes. No Node, NSH or DOM imports, so
// the same file runs under node and inside `nsh test`.

import { valueAt } from "../catalogs/standard/pointer.ts";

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

const ANNOTATIONS = new Set(["description", "title", "examples", "$comment"]);
const NAME_MAPS = new Set(["properties", "patternProperties", "$defs"]);
/** Keywords whose values are instance data, not schemas. */
const LITERALS = new Set(["default", "const", "enum"]);

/** The catalog a schema belongs to, and the local references being resolved on the way to it. */
interface SignatureScope {
  readonly root: Json;
  readonly resolving: ReadonlySet<string>;
}

/**
 * A schema without annotations, keys sorted, so equal types compare equal. `default`, `const`
 * and `enum` hold instance data and compare as literal JSON. Elsewhere a catalog-local
 * `$ref` counts as the schema it resolves to in its own catalog, since two catalogs may give
 * the same reference different targets; a reference back into its own resolution keeps its
 * spelling.
 */
function typeSignature(schema: Json, scope: SignatureScope, inNameMap = false): string {
  if (Array.isArray(schema)) return `[${schema.map((item) => typeSignature(item, scope)).join(",")}]`;
  if (!isObject(schema)) return JSON.stringify(schema);
  const keys = Object.keys(schema)
    .filter((key) => inNameMap || !ANNOTATIONS.has(key))
    .sort();
  const parts = keys.map((key) => {
    const value = schema[key]!;
    if (!inNameMap && LITERALS.has(key)) return `${JSON.stringify(key)}:${literalSignature(value)}`;
    if (!inNameMap && key === "$ref" && typeof value === "string" && value.startsWith("#")) {
      return `${JSON.stringify(key)}:${refSignature(value, scope)}`;
    }
    return `${JSON.stringify(key)}:${typeSignature(value, scope, !inNameMap && NAME_MAPS.has(key))}`;
  });
  return `{${parts.join(",")}}`;
}

/** Instance data with object keys sorted: compared as written, with nothing stripped or resolved. */
function literalSignature(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(literalSignature).join(",")}]`;
  if (!isObject(value)) return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${literalSignature(value[key]!)}`)
    .join(",")}}`;
}

function refSignature(ref: string, scope: SignatureScope): string {
  const target = scope.resolving.has(ref) ? undefined : (valueAt(scope.root, decodeURIComponent(ref.slice(1))) as Json | undefined);
  if (target === undefined) return JSON.stringify(ref);
  return typeSignature(target, { root: scope.root, resolving: new Set([...scope.resolving, ref]) });
}

function textFormatOf(definition: JsonObject, prop: string): string {
  const metadata = definition.metadata;
  if (!isObject(metadata) || !isObject(metadata.extensions)) return "plain";
  const declaration = metadata.extensions.com_aimpact_genui;
  if (!isObject(declaration) || !isObject(declaration.textFormat)) return "plain";
  const format = declaration.textFormat[prop];
  return typeof format === "string" ? format : "plain";
}

/**
 * One prop name, one meaning: across every catalog installed together, a component prop
 * name has one type and one text format. A component-specific meaning takes its own name.
 * Annotations (description, title, examples, $comment) do not count; `default` does.
 */
export function checkPropNames(catalogs: readonly CatalogDocument[]): Finding[] {
  const byName = new Map<string, Map<string, string[]>>();
  for (const catalog of catalogs) {
    for (const [component, definition] of Object.entries(catalog.components)) {
      for (const [prop, schema] of Object.entries(propertiesOf(definition))) {
        if (prop === "component") continue;
        const scope: SignatureScope = { root: catalog as unknown as Json, resolving: new Set() };
        const signature = `${textFormatOf(definition, prop)} ${typeSignature(schema, scope)}`;
        const where = `${catalog.catalogId}#/components/${escapePointer(component)}/properties/${escapePointer(prop)}`;
        const signatures = byName.get(prop) ?? new Map<string, string[]>();
        signatures.set(signature, [...(signatures.get(signature) ?? []), where]);
        byName.set(prop, signatures);
      }
    }
  }
  const findings: Finding[] = [];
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
