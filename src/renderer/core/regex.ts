import { ExpressionError } from "./expressions.ts";

const MAX_PATTERN_LENGTH = 256;
export const MAX_REGEX_VALUE_LENGTH = 4096;
const MAX_CODE_POINT = 0x10ffff;

type Range = readonly [start: number, end: number];
type CharacterSet = readonly Range[];

const DIGITS: CharacterSet = [[0x30, 0x39]];
const WORD: CharacterSet = [...DIGITS, [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
const SPACE: CharacterSet = [
  [0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a],
  [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff],
];
const DOT = complement([[0x0a, 0x0a], [0x0d, 0x0d], [0x2028, 0x2029]]);
const CLASS_ESCAPES: Readonly<Record<string, CharacterSet>> = {
  d: DIGITS, D: complement(DIGITS), w: WORD, W: complement(WORD), s: SPACE, S: complement(SPACE),
};
const CONTROL_ESCAPES: Readonly<Record<string, number>> = { b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "0": 0 };

function complement(ranges: CharacterSet): CharacterSet {
  const result: Range[] = [];
  let start = 0;
  for (const [lower, upper] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (lower > start) result.push([start, lower - 1]);
    start = Math.max(start, upper + 1);
  }
  if (start <= MAX_CODE_POINT) result.push([start, MAX_CODE_POINT]);
  return result;
}

function overlaps(a: CharacterSet, b: CharacterSet): boolean {
  return a.some(([lo, hi]) => b.some(([otherLo, otherHi]) => lo <= otherHi && otherLo <= hi));
}

interface Term {
  readonly first: CharacterSet;
  readonly characters: CharacterSet;
  readonly nullable: boolean;
  readonly containsUnbounded: boolean;
  readonly unboundedAtom?: CharacterSet;
  readonly overlappingAlternatives?: boolean;
}

const ASSERTION: Term = { first: [], characters: [], nullable: true, containsUnbounded: false };

function unsupported(message: string): never {
  throw new ExpressionError(`UNSUPPORTED_SYNTAX: ${message}`);
}

/** Native Unicode parsing checks ECMAScript syntax. The scanner applies the narrower portable dialect and safety rules. */
export function compileA2uiRegex(pattern: string): RegExp {
  const codePoints = Array.from(pattern);
  if (codePoints.length > MAX_PATTERN_LENGTH) unsupported(`regex exceeds ${MAX_PATTERN_LENGTH} code points`);
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, "u");
  } catch (error) {
    unsupported(error instanceof Error ? error.message : String(error));
  }
  new RegexScanner(codePoints).disjunction();
  return regex;
}

class RegexScanner {
  readonly source: readonly string[];
  #position = 0;

  constructor(source: readonly string[]) {
    this.source = source;
  }

  #peek(): string | undefined {
    return this.source[this.#position];
  }

  #take(): string {
    return this.source[this.#position++]!;
  }

  disjunction(): Term {
    const branches = [this.#sequence()];
    while (this.#peek() === "|") {
      this.#take();
      branches.push(this.#sequence());
    }
    if (branches.length === 1) return branches[0]!;
    return {
      first: branches.flatMap((branch) => branch.first),
      characters: branches.flatMap((branch) => branch.characters),
      nullable: branches.some((branch) => branch.nullable),
      containsUnbounded: branches.some((branch) => branch.containsUnbounded),
      overlappingAlternatives: branches.some((branch, index) =>
        branches.slice(0, index).some((prior) => overlaps(branch.first, prior.first))),
    };
  }

  #sequence(): Term {
    const terms: Term[] = [];
    const first: Range[] = [];
    const nearbyUnbounded: Range[] = [];
    let nullable = true;
    while (this.#peek() !== undefined && this.#peek() !== ")" && this.#peek() !== "|") {
      const term = this.#quantify(this.#atom());
      if (term.unboundedAtom && overlaps(term.unboundedAtom, nearbyUnbounded)) {
        unsupported("adjacent unbounded atoms have overlapping character sets");
      }
      if (nullable) first.push(...term.first);
      if (!term.nullable) {
        nullable = false;
        nearbyUnbounded.length = 0;
      }
      if (term.unboundedAtom) nearbyUnbounded.push(...term.unboundedAtom);
      terms.push(term);
    }
    if (terms.length === 1) return terms[0]!;
    return {
      first,
      characters: terms.flatMap((term) => term.characters),
      nullable,
      containsUnbounded: terms.some((term) => term.containsUnbounded),
    };
  }

  #atom(): Term {
    const token = this.#take();
    const next = this.#peek();
    if (token === "^" || token === "$" || (token === "\\" && (next === "b" || next === "B"))) {
      if (token === "\\") this.#take();
      return ASSERTION;
    }
    if (token === "(") {
      let assertion = false;
      if (next === "?") {
        this.#take();
        const kind = this.#take();
        assertion = kind === "=" || kind === "!";
        if (kind !== ":" && !assertion) unsupported("unsupported group syntax");
      }
      const child = this.disjunction();
      this.#take();
      return assertion ? { ...ASSERTION, containsUnbounded: child.containsUnbounded } : child;
    }
    const characters = token === "." ? DOT : token === "[" ? this.#characterClass() : this.#characters(token);
    return { first: characters, characters, nullable: false, containsUnbounded: false };
  }

  #characterClass(): CharacterSet {
    const negated = this.#peek() === "^";
    if (negated) this.#take();
    const ranges: Range[] = [];
    while (this.#peek() !== "]") {
      const chars = this.#characters(this.#take());
      if (this.#peek() === "-" && this.source[this.#position + 1] !== "]") {
        this.#take();
        const end = this.#characters(this.#take())[0]![0];
        ranges.push([chars[0]![0], end]);
      } else {
        ranges.push(...chars);
      }
    }
    this.#take();
    return negated ? complement(ranges) : ranges;
  }

  #characters(token: string): CharacterSet {
    let codePoint = token.codePointAt(0)!;
    if (token === "\\") {
      const escape = this.#take();
      const ranges = CLASS_ESCAPES[escape];
      if (ranges) return ranges;
      if ("cpPk123456789".includes(escape)) unsupported(`escape \\${escape} is outside the portable dialect`);
      if (escape === "0" && /^[0-9]$/.test(this.#peek() ?? "")) unsupported("legacy octal escapes are not allowed");
      if (escape === "x" || escape === "u") {
        codePoint = this.#hexEscape(escape);
      } else {
        codePoint = CONTROL_ESCAPES[escape] ?? escape.codePointAt(0)!;
      }
    }
    return [[codePoint, codePoint]];
  }

  #hexEscape(escape: string): number {
    const start = this.#position;
    if (escape === "u" && this.#peek() === "{") {
      this.#position = this.source.indexOf("}", start + 1) + 1;
      return parseInt(this.source.slice(start + 1, this.#position - 1).join(""), 16);
    }
    this.#position += escape === "x" ? 2 : 4;
    const code = parseInt(this.source.slice(start, this.#position).join(""), 16);
    if (code >= 0xd800 && code <= 0xdbff && this.#peek() === "\\" && this.source[this.#position + 1] === "u") {
      const low = parseInt(this.source.slice(this.#position + 2, this.#position + 6).join(""), 16);
      if (low >= 0xdc00 && low <= 0xdfff) {
        this.#position += 6;
        return 0x10000 + (code - 0xd800) * 0x400 + low - 0xdc00;
      }
    }
    return code;
  }

  #quantify(atom: Term): Term {
    const token = this.#peek();
    let min: number;
    let max: number;
    if (token === "{") {
      const end = this.source.indexOf("}", this.#position + 1);
      const [lower, upper] = this.source.slice(this.#position + 1, end).join("").split(",");
      min = Number(lower);
      max = upper === "" ? Infinity : Number(upper ?? lower);
      this.#position = end + 1;
    } else if (token === "?" || token === "*" || token === "+") {
      this.#take();
      min = token === "+" ? 1 : 0;
      max = token === "?" ? 1 : Infinity;
    } else {
      return atom;
    }
    if (this.#peek() === "?") this.#take();
    if (max > 1 && atom.containsUnbounded) unsupported("repeated subexpression contains an unbounded quantifier");
    if (max === Infinity && atom.overlappingAlternatives) unsupported("unbounded alternatives have overlapping first characters");
    return {
      first: max === 0 ? [] : atom.first,
      characters: max === 0 ? [] : atom.characters,
      nullable: min === 0 || atom.nullable,
      containsUnbounded: max === Infinity || atom.containsUnbounded,
      ...(max === Infinity ? { unboundedAtom: atom.characters } : {}),
    };
  }
}
