import { isPlainObject } from "./types.ts";

export class ExpressionError extends Error {
  readonly code: string;

  constructor(message: string, code = "EXPRESSION_ERROR") {
    super(message);
    this.name = "ExpressionError";
    this.code = code;
  }
}

export class ExpressionParseError extends ExpressionError {
  constructor(message: string) {
    super(message, "EXPRESSION_ERROR");
    this.name = "ExpressionParseError";
  }
}

export type ParsedExpressionPart =
  | string
  | number
  | boolean
  | null
  | { readonly path: string }
  | { readonly call: string; readonly args: Record<string, ParsedExpressionPart>; readonly returnType: "any" };

const XID_START_RE = /^[\p{XID_Start}_]/u;
const XID_CONTINUE_RE = /^[\p{XID_Continue}]/u;
const PATH_EXTRA_RE = /^[-./~]/;
const NUMBER_RE = /^-?(?:0|[0-9]+)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;

/** Coerces a resolved value to boolean per A2UI v1.0 `DynamicBoolean` semantics. */
export function coerceDynamicBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (isPlainObject(value) && typeof value.valid === "boolean") return value.valid;
  return false;
}

/** Formats an evaluated expression value for `formatString` interpolation. */
export function stringifyInterpolated(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** True when `value` is a canonical A2UI v1.0 `{ "@path": string }` data binding. */
export function isDataBinding(value: unknown): value is { readonly "@path": string } {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "@path" && typeof value["@path"] === "string";
}

/** True when `value` is a canonical A2UI v1.0 `{ "@call": string, args?, catalogId? }` call. */
export function isFunctionCall(
  value: unknown,
): value is { readonly "@call": string; readonly args?: Record<string, unknown>; readonly catalogId?: string } {
  return isPlainObject(value) && typeof value["@call"] === "string";
}

/** True when `value` is a canonical A2UI v1.0 Action (`{ event }` or `{ functionCall }`, single key). */
export function isActionObject(
  value: unknown,
): value is
  | { readonly event: Record<string, unknown> }
  | { readonly functionCall: { readonly "@call": string; readonly args?: Record<string, unknown>; readonly catalogId?: string } } {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const key = keys[0];
  if (key === "event") return isPlainObject(value.event);
  if (key === "functionCall") return isFunctionCall(value.functionCall);
  return false;
}

/** Unescapes a literal `@@...` key to `@...` per A2UI v1.0 prefix doubling. */
export function unescapeAtKey(key: string): string {
  return key.startsWith("@@") ? key.slice(1) : key;
}

/**
 * Parses an A2UI v1.0 `formatString` template (`${...}` interpolation, `\${` escape,
 * paths, literals, and nested named-argument function calls including `@index()`).
 */
export function parseExpressionTemplate(template: string): ParsedExpressionPart[] {
  if (template.length === 0) return [];
  const parts: ParsedExpressionPart[] = [];
  let literal = "";
  let i = 0;

  const flushLiteral = () => {
    if (literal.length > 0) {
      parts.push(literal);
      literal = "";
    }
  };

  while (i < template.length) {
    if (template[i] === "\\" && template[i + 1] === "$" && template[i + 2] === "{") {
      literal += "${";
      i += 3;
      continue;
    }
    if (template[i] === "$" && template[i + 1] === "{") {
      flushLiteral();
      const parser = new ExpressionCursor(template, i + 2);
      const expr = parser.parseInterpolationBody();
      parts.push(expr);
      i = parser.pos;
      continue;
    }
    literal += template[i]!;
    i += 1;
  }

  flushLiteral();
  return parts;
}

class ExpressionCursor {
  readonly #src: string;
  pos: number;

  constructor(src: string, start: number) {
    this.#src = src;
    this.pos = start;
  }

  parseInterpolationBody(): ParsedExpressionPart {
    this.#skipWs();
    if (this.pos >= this.#src.length) {
      throw new ExpressionParseError("Unclosed interpolation");
    }
    const expr = this.#parseExpr();
    this.#skipWs();
    if (this.pos >= this.#src.length) {
      throw new ExpressionParseError("Unclosed interpolation");
    }
    if (this.#src[this.pos] !== "}") {
      throw new ExpressionParseError(`Unexpected characters at offset ${this.pos}`);
    }
    this.pos += 1;
    return expr;
  }

  #parseExpr(): ParsedExpressionPart {
    this.#skipWs();
    if (this.pos >= this.#src.length) {
      throw new ExpressionParseError("Unexpected end of expression");
    }

    // Nested interpolation: ${${...}}
    if (this.#src[this.pos] === "$" && this.#src[this.pos + 1] === "{") {
      this.pos += 2;
      return this.parseInterpolationBody();
    }

    const ch = this.#src[this.pos]!;
    if (ch === "'" || ch === '"') return this.#parseString(ch);

    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const rest = this.#src.slice(this.pos);
      const match = NUMBER_RE.exec(rest);
      if (match) {
        const afterPos = this.pos + match[0].length;
        const nextCp = this.#peekCodePoint(afterPos);
        if (nextCp === null || !this.#isPathContinue(nextCp)) {
          this.pos = afterPos;
          return Number(match[0]);
        }
      }
    }

    return this.#parseIdentifierPathOrCall();
  }

  #parseString(quote: string): string {
    this.pos += 1;
    let out = "";
    while (this.pos < this.#src.length) {
      const ch = this.#src[this.pos]!;
      if (ch === "\\") {
        this.pos += 1;
        if (this.pos >= this.#src.length) throw new ExpressionParseError("Unterminated string escape");
        const esc = this.#src[this.pos]!;
        this.pos += 1;
        if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else out += esc;
        continue;
      }
      if (ch === quote) {
        this.pos += 1;
        return out;
      }
      out += ch;
      this.pos += 1;
    }
    throw new ExpressionParseError("Unterminated string literal");
  }

  #parseIdentifierPathOrCall(): ParsedExpressionPart {
    const start = this.pos;
    if (this.#src[this.pos] === "@") {
      this.pos += 1;
    }
    while (this.pos < this.#src.length) {
      const cp = this.#peekCodePoint(this.pos);
      if (cp === null || !this.#isPathContinue(cp)) break;
      this.pos += cp.length;
    }
    const token = this.#src.slice(start, this.pos);
    if (token.length === 0) {
      throw new ExpressionParseError(`Unexpected characters at offset ${this.pos}`);
    }

    const savedAfterToken = this.pos;
    this.#skipWs();
    if (this.#src[this.pos] === "(") {
      this.#assertValidFunctionName(token);
      this.pos += 1;
      const args = this.#parseArgs();
      return { call: token, args, returnType: "any" };
    }
    this.pos = savedAfterToken;

    if (token === "true") return true;
    if (token === "false") return false;
    if (token === "null") return null;

    return { path: token };
  }

  #parseArgs(): Record<string, ParsedExpressionPart> {
    const args: Record<string, ParsedExpressionPart> = {};
    this.#skipWs();
    if (this.#src[this.pos] === ")") {
      this.pos += 1;
      return args;
    }

    while (this.pos < this.#src.length) {
      this.#skipWs();
      if (this.#src[this.pos] === ":") {
        throw new ExpressionParseError("Expected argument name before ':'");
      }
      const argName = this.#parseArgName();
      this.#skipWs();
      if (this.#src[this.pos] !== ":") {
        throw new ExpressionParseError(`Expected ':' after argument name '${argName}'`);
      }
      this.pos += 1;
      const value = this.#parseExpr();
      args[argName] = value;
      this.#skipWs();
      if (this.#src[this.pos] === ",") {
        this.pos += 1;
        continue;
      }
      if (this.#src[this.pos] === ")") {
        this.pos += 1;
        return args;
      }
      throw new ExpressionParseError("Expected ')' or ',' after function arguments");
    }

    throw new ExpressionParseError("Expected ')' after function arguments");
  }

  #parseArgName(): string {
    const start = this.pos;
    const first = this.#peekCodePoint(this.pos);
    if (first === null || !XID_START_RE.test(first)) {
      throw new ExpressionParseError(`Expected valid identifier after argument name position ${this.pos}`);
    }
    this.pos += first.length;
    while (this.pos < this.#src.length) {
      const cp = this.#peekCodePoint(this.pos);
      if (cp === null || !XID_CONTINUE_RE.test(cp)) break;
      this.pos += cp.length;
    }
    return this.#src.slice(start, this.pos);
  }

  #assertValidFunctionName(name: string): void {
    const target = name.startsWith("@") ? name.slice(1) : name;
    if (target.length === 0) throw new ExpressionParseError(`Invalid function name '${name}'`);
    const chars = Array.from(target);
    if (!XID_START_RE.test(chars[0]!)) {
      throw new ExpressionParseError(`Invalid function name '${name}'`);
    }
    for (let i = 1; i < chars.length; i += 1) {
      if (!XID_CONTINUE_RE.test(chars[i]!)) {
        throw new ExpressionParseError(`Invalid function name '${name}'`);
      }
    }
  }

  #isPathContinue(cp: string): boolean {
    return XID_CONTINUE_RE.test(cp) || PATH_EXTRA_RE.test(cp);
  }

  #peekCodePoint(index: number): string | null {
    if (index >= this.#src.length) return null;
    const code = this.#src.codePointAt(index);
    return code === undefined ? null : String.fromCodePoint(code);
  }

  #skipWs(): void {
    while (this.pos < this.#src.length) {
      const ch = this.#src[this.pos]!;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") this.pos += 1;
      else break;
    }
  }
}
