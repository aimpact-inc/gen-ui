// Catalog checks a domain catalog runs in its own CI (docs/authoring.md). Each check takes
// parsed JSON and returns findings; an empty list passes. No Node, NSH or DOM imports, so
// the same file runs under node and inside `nsh test`.

type TextFormat = "plain" | "markdown-subset";

/** Key of the gen-ui extension in `ComponentDefinition.metadata.extensions` (ADR-068 D1). */
const GENUI_EXTENSION_KEY = "com_aimpact_genui";

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The text format a catalog declares for one top-level prop of a component:
 * `metadata.extensions.com_aimpact_genui.textFormat: { "<prop>": "markdown-subset" }`. Undeclared props are plain.
 */
function textFormatOf(componentDefinition: unknown, prop: string): TextFormat {
  const decl = readRecord(readRecord(readRecord(componentDefinition)?.metadata)?.extensions)?.[GENUI_EXTENSION_KEY];
  const formats = readRecord(decl)?.textFormat;
  if (formats === undefined) return "plain";
  const table = readRecord(formats);
  if (!table) throw new Error(`${GENUI_EXTENSION_KEY}.textFormat must be an object keyed by prop name`);
  // Own properties only: a prop named like an Object.prototype member is undeclared, not inherited.
  if (!Object.prototype.hasOwnProperty.call(table, prop)) return "plain";
  const value = table[prop];
  if (value !== "markdown-subset") {
    throw new Error(`${GENUI_EXTENSION_KEY}.textFormat.${prop} must be "markdown-subset", got ${JSON.stringify(value)}`);
  }
  return value;
}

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

/** Allowed keywords at the root of a component definition; combinators and `$ref` are forbidden there. */
export const COMPONENT_ROOT_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "metadata",
]);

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

const PCT = "%[0-9A-Fa-f]{2}";
const UNRESERVED = "[A-Za-z0-9\\-._~]";
const SUB_DELIMS = "[!$&'()*+,;=]";
const PCHAR_SOURCE = `(?:${UNRESERVED}|${SUB_DELIMS}|[:@]|${PCT})`;
const PCHAR_NC_SOURCE = `(?:${UNRESERVED}|${SUB_DELIMS}|@|${PCT})`;

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const USERINFO_RE = new RegExp(`^(?:${UNRESERVED}|${SUB_DELIMS}|:|${PCT})*$`);
const REG_NAME_RE = new RegExp(`^(?:${UNRESERVED}|${SUB_DELIMS}|${PCT})*$`);
const PORT_RE = /^[0-9]*$/;
const PATH_ABEMPTY_RE = new RegExp(`^(?:/${PCHAR_SOURCE}*)*$`);
const PATH_ABSOLUTE_RE = new RegExp(`^/(?:${PCHAR_SOURCE}+(?:/${PCHAR_SOURCE}*)*)?$`);
const PATH_NOSCHEME_RE = new RegExp(`^${PCHAR_NC_SOURCE}+(?:/${PCHAR_SOURCE}*)*$`);
const PATH_ROOTLESS_RE = new RegExp(`^${PCHAR_SOURCE}+(?:/${PCHAR_SOURCE}*)*$`);
const QUERY_OR_FRAGMENT_RE = new RegExp(`^(?:${UNRESERVED}|${SUB_DELIMS}|[:@/?]|${PCT})*$`);
const IPV_FUTURE_RE = new RegExp(`^[vV][0-9A-Fa-f]+\\.(?:${UNRESERVED}|${SUB_DELIMS}|:)+$`);
const IPV4_OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]|[0-9])";
const IPV4_RE = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);
const H16_RE = /^[0-9A-Fa-f]{1,4}$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;

type ParsedRef = { readonly local: true; readonly pointer: string } | { readonly local: false; readonly ref: string };

function isValidIpv6(addr: string): boolean {
  const halves = addr.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 2 ? (halves[1] === "" ? [] : halves[1]!.split(":")) : [];

  let groups = 0;
  const tail = halves.length === 2 ? right : left;
  if (tail.length > 0 && tail[tail.length - 1]!.includes(".")) {
    if (!IPV4_RE.test(tail.pop()!)) return false;
    groups += 2;
  }
  for (const part of left) {
    if (!H16_RE.test(part)) return false;
    groups += 1;
  }
  for (const part of right) {
    if (!H16_RE.test(part)) return false;
    groups += 1;
  }
  return halves.length === 1 ? groups === 8 : groups <= 7;
}

function isValidAuthority(authority: string): boolean {
  const at = authority.indexOf("@");
  let hostPort = authority;
  if (at !== -1) {
    if (!USERINFO_RE.test(authority.slice(0, at))) return false;
    hostPort = authority.slice(at + 1);
  }
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return false;
    const literal = hostPort.slice(1, close);
    if (!IPV_FUTURE_RE.test(literal) && !isValidIpv6(literal)) return false;
    const rest = hostPort.slice(close + 1);
    return rest === "" || (rest.startsWith(":") && PORT_RE.test(rest.slice(1)));
  }
  const colon = hostPort.indexOf(":");
  if (colon !== -1) {
    return REG_NAME_RE.test(hostPort.slice(0, colon)) && PORT_RE.test(hostPort.slice(colon + 1));
  }
  return REG_NAME_RE.test(hostPort);
}

function isValidAuthorityAndPath(rest: string): boolean {
  const slash = rest.indexOf("/");
  if (slash === -1) return isValidAuthority(rest);
  return isValidAuthority(rest.slice(0, slash)) && PATH_ABEMPTY_RE.test(rest.slice(slash));
}

/** Validates RFC 3986 URI-reference syntax before any fragment decoding. */
function isValidUriReference(raw: string): boolean {
  if (raw.length === 0) return false;
  const hash = raw.indexOf("#");
  const beforeHash = hash === -1 ? raw : raw.slice(0, hash);
  if (hash !== -1 && !QUERY_OR_FRAGMENT_RE.test(raw.slice(hash + 1))) return false;

  const queryIdx = beforeHash.indexOf("?");
  const beforeQuery = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
  if (queryIdx !== -1 && !QUERY_OR_FRAGMENT_RE.test(beforeHash.slice(queryIdx + 1))) return false;

  if (beforeQuery === "") return true;
  if (beforeQuery.startsWith("//")) return isValidAuthorityAndPath(beforeQuery.slice(2));
  if (beforeQuery.startsWith("/")) return PATH_ABSOLUTE_RE.test(beforeQuery);

  const slash = beforeQuery.indexOf("/");
  const colon = beforeQuery.indexOf(":");
  if (colon !== -1 && (slash === -1 || colon < slash)) {
    if (!SCHEME_RE.test(beforeQuery.slice(0, colon))) return false;
    const hier = beforeQuery.slice(colon + 1);
    if (hier === "") return true;
    if (hier.startsWith("//")) return isValidAuthorityAndPath(hier.slice(2));
    if (hier.startsWith("/")) return PATH_ABSOLUTE_RE.test(hier);
    return PATH_ROOTLESS_RE.test(hier);
  }
  return PATH_NOSCHEME_RE.test(beforeQuery);
}

/** Parses a `$ref` at a schema position; throws on any malformed RFC 3986 URI-reference or JSON Pointer fragment. */
function parseRef(value: Json): ParsedRef {
  if (typeof value !== "string" || !isValidUriReference(value)) {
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
  const decoded = decodeURIComponent(fragment);
  if (decoded !== "" && !decoded.startsWith("/")) {
    throw new Error(`Malformed $ref JSON Pointer fragment: ${JSON.stringify(rawRef)}`);
  }
  if (/~(?![01])/.test(decoded)) {
    throw new Error(`Malformed $ref JSON Pointer escape: ${JSON.stringify(rawRef)}`);
  }
  return decoded;
}

function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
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

/**
 * Resolves a local JSON Pointer strictly through catalog schema positions (`$defs/<name>` or
 * `components/<comp>/properties/<prop>`, then schema-valued keywords in `PROP_SCHEMA_KEYWORDS`).
 * A pointer entering literal data (`default`, `const`, `enum`, `examples`) or any non-schema
 * position records a finding and never reads or resolves its target.
 */
function resolveLocalSchemaTarget(
  pointer: string,
  rawRef: string,
  ctx: WalkContext,
  at: string,
): JsonObject | null {
  const nonSchema = () => {
    ctx.findings.push({
      check: "prop-name",
      pointer: ctx.propPointer,
      message: `prop "${ctx.prop}" local $ref ${JSON.stringify(rawRef)} does not target a schema position (at ${at})`,
    });
    return null;
  };
  const unresolved = () => {
    ctx.findings.push({
      check: "prop-name",
      pointer: ctx.propPointer,
      message: `prop "${ctx.prop}" has unresolved local $ref ${JSON.stringify(rawRef)} (at ${at})`,
    });
    return null;
  };

  if (pointer === "" || !isObject(ctx.root)) return nonSchema();
  const tokens = pointer.slice(1).split("/").map(unescapePointerToken);

  let current: Json;
  let index: number;

  if (tokens[0] === "$defs") {
    if (tokens.length < 2) return nonSchema();
    const defs = Object.hasOwn(ctx.root, "$defs") ? ctx.root.$defs : undefined;
    if (!isObject(defs) || !Object.hasOwn(defs, tokens[1]!)) return unresolved();
    current = defs[tokens[1]!]!;
    index = 2;
  } else if (tokens[0] === "components") {
    if (tokens.length < 4 || tokens[2] !== "properties") return nonSchema();
    const components = Object.hasOwn(ctx.root, "components") ? ctx.root.components : undefined;
    if (!isObject(components) || !Object.hasOwn(components, tokens[1]!)) return unresolved();
    const component = components[tokens[1]!]!;
    if (!isObject(component)) return nonSchema();
    const props = Object.hasOwn(component, "properties") ? component.properties : undefined;
    if (!isObject(props) || !Object.hasOwn(props, tokens[3]!)) return unresolved();
    current = props[tokens[3]!]!;
    index = 4;
  } else {
    return nonSchema();
  }

  while (index < tokens.length) {
    if (!isObject(current)) return nonSchema();
    const keyword = tokens[index]!;
    if (!Object.hasOwn(PROP_SCHEMA_KEYWORDS, keyword)) return nonSchema();
    const role = PROP_SCHEMA_KEYWORDS[keyword as KeywordName];
    switch (role) {
      case "schema-map": {
        if (index + 1 >= tokens.length) return nonSchema();
        const map: Json | undefined = Object.hasOwn(current, keyword) ? current[keyword] : undefined;
        if (map === undefined) return unresolved();
        if (!isObject(map)) return nonSchema();
        const key = tokens[index + 1]!;
        if (!Object.hasOwn(map, key)) return unresolved();
        current = map[key]!;
        index += 2;
        break;
      }
      case "schema": {
        const child: Json | undefined = Object.hasOwn(current, keyword) ? current[keyword] : undefined;
        if (child === undefined) return unresolved();
        current = child;
        index += 1;
        break;
      }
      case "boolean-or-schema": {
        const child: Json | undefined = Object.hasOwn(current, keyword) ? current[keyword] : undefined;
        if (child === undefined) return unresolved();
        if (!isObject(child)) return nonSchema();
        current = child;
        index += 1;
        break;
      }
      case "schema-array": {
        if (index + 1 >= tokens.length) return nonSchema();
        const arr: Json | undefined = Object.hasOwn(current, keyword) ? current[keyword] : undefined;
        if (arr === undefined) return unresolved();
        if (!Array.isArray(arr)) return nonSchema();
        const idxToken = tokens[index + 1]!;
        if (!ARRAY_INDEX_RE.test(idxToken)) return nonSchema();
        const idx = Number(idxToken);
        if (idx >= arr.length) return unresolved();
        current = arr[idx]!;
        index += 2;
        break;
      }
      default:
        return nonSchema();
    }
  }

  if (!isObject(current)) {
    ctx.findings.push({
      check: "prop-name",
      pointer: ctx.propPointer,
      message: `prop "${ctx.prop}" local $ref ${JSON.stringify(rawRef)} does not resolve to a schema object (at ${at})`,
    });
    return null;
  }
  return current;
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
  const target = resolveLocalSchemaTarget(pointer, rawRef, ctx, at);
  if (target === null) return null;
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
      const componentPointer = `${catalog.catalogId}#/components/${escapePointer(component)}`;
      if (!isObject(definition)) {
        findings.push({
          check: "prop-name",
          pointer: componentPointer,
          message: `component "${component}" definition must be a JSON object`,
        });
        continue;
      }
      for (const key of Object.keys(definition).sort()) {
        if (!COMPONENT_ROOT_KEYWORDS.has(key)) {
          findings.push({
            check: "prop-name",
            pointer: `${componentPointer}/${escapePointer(key)}`,
            message: `component "${component}" uses root keyword "${key}" outside the allowed component root keywords`,
          });
        }
      }
      if (Object.hasOwn(definition, "properties") && !isObject(definition.properties)) {
        findings.push({
          check: "prop-name",
          pointer: `${componentPointer}/properties`,
          message: `component "${component}" keyword "properties" must be an object of prop schemas`,
        });
        continue;
      }
      for (const [prop, schema] of Object.entries(propertiesOf(definition))) {
        if (prop === "component") continue;
        const where = `${componentPointer}/properties/${escapePointer(prop)}`;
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
