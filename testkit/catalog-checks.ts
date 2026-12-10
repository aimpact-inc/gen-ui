// Catalog checks a domain catalog runs in its own CI (docs/authoring.md). Each check takes
// parsed JSON and returns findings; an empty list passes. No Node, NSH or DOM imports, so
// the same file runs under node and inside `nsh test`.

export interface Finding {
  readonly check: "visible-when-copy" | "missing-value" | "data-as-of" | "block-appearance";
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
