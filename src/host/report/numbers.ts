import type {
  EvidenceNumber,
  NumberCheckHook,
  NumberCheckScope,
} from "./types.ts";

/**
 * Generic narrative number comparator (ported from byok-sdk `report-layout-numbers.ts`).
 *
 * Every number the model writes in governed text must match a value present in the
 * allowed pinned evidence at the token's own display precision and unit. Domain-specific
 * units (e.g. financial `bn`, `mn`, multiples `倍`/`x`) and domain exemptions (e.g. security
 * codes, subject counts, trading sessions) stay outside `gen-ui` and are supplied through
 * `NumberComparatorConfig` hooks by domain packages such as `fin-ui`.
 */

export type NumberTokenUnit = "none" | "percent" | "multiple" | "scaled";

export interface ReportNumberToken {
  /** Token as written in the source text, e.g. `12.3%`, `1.2亿`, `-5`. */
  readonly text: string;
  readonly value: number;
  readonly decimals: number;
  readonly signed: boolean;
  readonly unit: NumberTokenUnit;
  /** Multiplier for `scaled` tokens (e.g. `亿` = 1e8, `million` = 1e6); `1` otherwise. */
  readonly scale: number;
}

/** Unit definition for the generic base table or domain-supplied `extraUnits`. */
export interface NumberUnitExtension {
  readonly token: string;
  readonly kind: Exclude<NumberTokenUnit, "none">;
  /** Scale multiplier when `kind === "scaled"` (defaults to 1). */
  readonly scale?: number;
  /** Match only when not immediately followed by an ASCII letter (`million` vs `millions`). */
  readonly wholeWord?: boolean;
  /**
   * For short ASCII letter units (e.g. `m`, `b`, `k`, `mn`, `x`), if immediately followed by
   * `[A-Za-z_]`, retract the unit when spaced (`5 months` -> bare `5`) or skip when attached
   * (`5months` -> identifier).
   */
  readonly letterBoundary?: boolean;
}

/** Context handed to domain-supplied token exemption hooks (`isExempt`). */
export interface NumberExemptionInput {
  readonly text: string;
  readonly digits: string;
  readonly value: number;
  readonly decimals: number;
  readonly signed: boolean;
  readonly integer: boolean;
  readonly unit: NumberTokenUnit;
  readonly rawUnit: string | undefined;
  readonly before: string;
  readonly after: string;
  readonly cited: boolean;
}

export type NumberExemptionPredicate = (input: NumberExemptionInput) => boolean;

export interface NumberComparatorConfig {
  /** Extra domain-supplied units (e.g. fin-ui supplies `bn`, `mn`, `倍`, `x`, `X`). */
  readonly extraUnits?: readonly NumberUnitExtension[];
  /** Extra patterns scrubbed before scanning (replaced with spaces to preserve offsets). */
  readonly extraScrubPatterns?: readonly RegExp[];
  /** Domain-supplied token exemption predicate (e.g. subject codes, counts, domain periods). */
  readonly isExempt?: NumberExemptionPredicate;
}

export interface NumberScanOptions {
  readonly cited: boolean;
  /** Optional per-call exemption hook combined with `config.isExempt`. */
  readonly isExempt?: NumberExemptionPredicate;
}

export interface NumberCheckOptions extends NumberScanOptions {
  readonly evidence: readonly EvidenceNumber[];
}

export interface NumberComparator {
  readonly extractNumbers: (text: string, options: NumberScanOptions) => ReportNumberToken[];
  readonly findUnsupportedNumber: (
    text: string,
    options: NumberCheckOptions,
  ) => ReportNumberToken | null;
}

/** Generic magnitude and percentage units; domain-specific units are added via `extraUnits`. */
export const GENERIC_NUMBER_UNITS: readonly NumberUnitExtension[] = Object.freeze([
  { token: "万亿", kind: "scaled", scale: 1e12 },
  { token: "兆", kind: "scaled", scale: 1e12 },
  { token: "亿", kind: "scaled", scale: 1e8 },
  { token: "百万", kind: "scaled", scale: 1e6 },
  { token: "万", kind: "scaled", scale: 1e4 },
  { token: "千", kind: "scaled", scale: 1e3 },
  { token: "trillion", kind: "scaled", scale: 1e12, wholeWord: true },
  { token: "billion", kind: "scaled", scale: 1e9, wholeWord: true },
  { token: "million", kind: "scaled", scale: 1e6, wholeWord: true },
  { token: "thousand", kind: "scaled", scale: 1e3, wholeWord: true },
  { token: "%", kind: "percent" },
  { token: "T", kind: "scaled", scale: 1e12, letterBoundary: true },
  { token: "B", kind: "scaled", scale: 1e9, letterBoundary: true },
  { token: "b", kind: "scaled", scale: 1e9, letterBoundary: true },
  { token: "M", kind: "scaled", scale: 1e6, letterBoundary: true },
  { token: "m", kind: "scaled", scale: 1e6, letterBoundary: true },
  { token: "K", kind: "scaled", scale: 1e3, letterBoundary: true },
  { token: "k", kind: "scaled", scale: 1e3, letterBoundary: true },
]);

// Chinese month 1-12, optionally followed by a day 1-31, a day range, or a part of the month.
const ZH_MONTH = String.raw`(?:1[0-2]|0?[1-9])\s*月`;
const ZH_DAY_RANGE_SEPARATOR = String.raw`\s*日?\s*[-–—~～至到]\s*`;
const ZH_DAYS = String.raw`(?:3[01]|[12]\d|0?[1-9])(?:${ZH_DAY_RANGE_SEPARATOR}(?:3[01]|[12]\d|0?[1-9]))?\s*日`;
const ZH_MONTH_DETAIL = String.raw`(?:${ZH_DAYS}|(?:[上中下]旬|[初底末]))`;
// Preserve the whole numeric expression when a month-day form has an invalid day or range.
const ZH_BARE_MONTH_END = String.raw`(?!\s*\d+(?:${ZH_DAY_RANGE_SEPARATOR}\d+)?\s*日)`;

// English month names, full or abbreviated (`Oct`, `Oct.`, `October`, `Sept`).
const EN_MONTH = String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?`;
// English day 1-31, optionally a range (`18–19`, `18-19`, `18 to 19`), not followed by more digits.
const EN_DAYS = String.raw`(?:3[01]|[12]\d|0?[1-9])(?:\s*(?:[-–—~]|to)\s*(?:3[01]|[12]\d|0?[1-9]))?(?!\d)`;

// Scrubbed before scanning (replaced with spaces to preserve offsets): ISO/slash dates, Chinese
// dates, English month-name dates, and `<0.01%` display floors.
const GENERIC_SCRUB_PATTERNS: readonly RegExp[] = [
  /\d{4}-\d{1,2}-\d{1,2}/g,
  /\d{4}\/\d{1,2}(?:\/\d{1,2})?/g,
  /(?<![\d/.,])(?:1[0-2]|0?[1-9])\/(?:3[01]|[12]\d|0?[1-9])(?![\d/.,%])/g,
  new RegExp(String.raw`\d{4}\s*年(?:\s*${ZH_MONTH}(?:\s*${ZH_MONTH_DETAIL})?)?`, "g"),
  new RegExp(String.raw`(?<!\d\.?)${ZH_MONTH}(?:\s*${ZH_MONTH_DETAIL}|${ZH_BARE_MONTH_END})`, "g"),
  new RegExp(String.raw`\b${EN_MONTH}\s+${EN_DAYS}`, "g"),
  new RegExp(String.raw`(?<![\d.,])${EN_DAYS}\s+${EN_MONTH}(?![A-Za-z])`, "g"),
  /<0\.0*1%/g,
];

const ORDINAL_BEFORE = /(?:第|前|Top\s?|TOP\s?|No\.\s?|#)$/;
// Generic calendar period counts exempt only in uncited text (`30 days`, `12 个月`, `4 quarters`, `5 years`, `2 周`).
// Domain-specific periods (e.g. `trading days`, `sessions`, `交易日`) are supplied via `isExempt`.
const GENERIC_PERIOD_AFTER =
  /^(?:\s*|-)(?:(?:days?|weeks?|months?|quarters?|years?)(?![A-Za-z])|个季度|季度|个月|日|天|周|月|年)/;
const LIST_MARKER_LINE = /^\s*$/;

// Shared-scale list/chain separators (`13,900、14,870`, `14.87 → 15.42`, `13.9 to 17.5`,
// `980 增至 1,520`, `13,900 逐年增至 17,480`). Any intervening subject ends the chain.
const TREND_ADVERBS = [
  "逐年",
  "逐步",
  "逐季",
  "逐月",
  "大幅",
  "小幅",
  "稳步",
  "持续",
  "进一步",
  "一路",
  "再",
  "续",
  "回",
] as const;
const RUN_SEPARATOR = new RegExp(
  `^\\s*(?:[、,，→~～–—]|to|(?:(?:${TREND_ADVERBS.join("|")})?[增降升减涨跌抬])?[至到])\\s*$`,
  "u",
);

// Markdown emphasis around a number (`**13,900**`, `*5%*`, `__7__`) is not part of the token.
const EMPHASIS = /\*{1,3}|_{2,3}/g;

const UNICODE_DECIMAL_DIGIT = /^\p{Nd}$/u;
const unicodeDigitCache = new Map<number, string>();

function unicodeDecimalDigitToAscii(cp: number): string | null {
  if (cp >= 0x30 && cp <= 0x39) return String.fromCharCode(cp);
  if (cp >= 0xff10 && cp <= 0xff19) return String.fromCharCode(0x30 + (cp - 0xff10));
  if (cp < 0x80) return null;
  const cached = unicodeDigitCache.get(cp);
  if (cached !== undefined) return cached;
  if (!UNICODE_DECIMAL_DIGIT.test(String.fromCodePoint(cp))) return null;
  // Unicode General Category Nd blocks are contiguous 10-code-point runs (0..9);
  // adjacent Nd blocks (e.g. U+1D7CE..U+1D7FF) stay aligned modulo 10.
  let offset = 0;
  while (cp - offset - 1 >= 0 && UNICODE_DECIMAL_DIGIT.test(String.fromCodePoint(cp - offset - 1))) {
    offset += 1;
  }
  const digit = String(offset % 10);
  unicodeDigitCache.set(cp, digit);
  return digit;
}

/**
 * Normalizes Unicode decimal digits (`\p{Nd}`) and full-width/Arabic numeric punctuation
 * to ASCII for scanning while preserving an exact UTF-16 index map back to `text`.
 */
function normalizeForScan(text: string): {
  readonly normalized: string;
  readonly normToOrig: readonly number[];
} {
  let normalized = "";
  const normToOrig: number[] = [];
  for (let origIdx = 0; origIdx < text.length; ) {
    const cp = text.codePointAt(origIdx)!;
    const step = cp > 0xffff ? 2 : 1;
    const asciiDigit = unicodeDecimalDigitToAscii(cp);
    if (asciiDigit !== null) {
      normalized += asciiDigit;
      normToOrig.push(origIdx);
    } else if (cp === 0xff0b) {
      normalized += "+";
      normToOrig.push(origIdx);
    } else if (cp === 0xff0d) {
      normalized += "-";
      normToOrig.push(origIdx);
    } else if (cp === 0xff0e || cp === 0x066b) {
      normalized += ".";
      normToOrig.push(origIdx);
    } else if (cp === 0xff05) {
      normalized += "%";
      normToOrig.push(origIdx);
    } else if (step === 2) {
      normalized += text.slice(origIdx, origIdx + 2);
      normToOrig.push(origIdx, origIdx + 1);
    } else {
      normalized += text[origIdx]!;
      normToOrig.push(origIdx);
    }
    origIdx += step;
  }
  normToOrig.push(text.length);
  return { normalized, normToOrig };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ensureGlobalRegExp(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function buildTokenPattern(units: readonly NumberUnitExtension[]): {
  readonly regex: RegExp;
  readonly unitMap: ReadonlyMap<string, NumberUnitExtension>;
} {
  const deduped = new Map<string, NumberUnitExtension>();
  for (const unit of units) {
    deduped.set(unit.token, unit);
  }
  // Longer tokens come first so `万亿` precedes `万`, `million` precedes `m`, `bn` precedes `b`.
  const sorted = Array.from(deduped.values()).sort((a, b) => b.token.length - a.token.length);
  const unitBranches = sorted.map((u) => {
    const escaped = escapeRegExp(u.token);
    return u.wholeWord ? `(?:${escaped})(?![A-Za-z])` : escaped;
  });
  const unitGroup = unitBranches.length > 0 ? `(?:\\s*(${unitBranches.join("|")}))?` : "";
  const regex = new RegExp(
    `([+\\-−]?)(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?(?:([eEｅＥ])([+\\-−]?)(\\d+))?${unitGroup}`,
    "g",
  );
  return { regex, unitMap: deduped };
}

function displayedValues(token: ReportNumberToken, evidence: EvidenceNumber): number[] {
  const { value, unit } = evidence;
  switch (token.unit) {
    case "percent":
      return unit === "percent" ? [value] : unit === "ratio" ? [value * 100] : [];
    case "multiple":
      return unit === "plain" ? [value] : [];
    case "scaled":
      return unit === "plain" ? [value / token.scale] : [];
    case "none":
      return unit === "plain" || unit === "percent" ? [value] : [];
  }
}

/**
 * Whether one evidence value, displayed in `token`'s unit and decimal precision,
 * rounds to `token.value`.
 */
export function reportNumberMatches(
  token: ReportNumberToken,
  evidence: EvidenceNumber,
): boolean {
  if (!Number.isFinite(token.value) || !Number.isFinite(evidence.value)) {
    return false;
  }
  const candidates = displayedValues(token, evidence);
  const tolerance = 0.5 * 10 ** -token.decimals;
  if (!Number.isFinite(tolerance)) return false;
  return candidates.some((candidate) => {
    if (!Number.isFinite(candidate)) return false;
    const compared = token.signed ? candidate : Math.abs(candidate);
    const target = token.signed ? token.value : Math.abs(token.value);
    const eps = 1e-9 * Math.max(tolerance, Math.abs(target));
    return Math.abs(compared - target) <= tolerance + eps;
  });
}

/**
 * Creates a reusable narrative number comparator configured with optional domain-supplied
 * units, scrub patterns, and exemption hooks (ADR-068 O3 (b)).
 */
export function createNumberComparator(config: NumberComparatorConfig = {}): NumberComparator {
  const allUnits = config.extraUnits
    ? [...GENERIC_NUMBER_UNITS, ...config.extraUnits]
    : GENERIC_NUMBER_UNITS;
  const { regex: tokenRegex, unitMap } = buildTokenPattern(allUnits);
  const scrubPatterns: readonly RegExp[] = config.extraScrubPatterns
    ? [...GENERIC_SCRUB_PATTERNS, ...config.extraScrubPatterns.map(ensureGlobalRegExp)]
    : GENERIC_SCRUB_PATTERNS;

  function extractNumbers(text: string, options: NumberScanOptions): ReportNumberToken[] {
    const { normalized, normToOrig } = normalizeForScan(text);
    let scrubbed = normalized.replace(EMPHASIS, (match) => " ".repeat(match.length));
    for (const pattern of scrubPatterns) {
      scrubbed = scrubbed.replace(pattern, (match) => " ".repeat(match.length));
    }

    const found: { token: ReportNumberToken; start: number; end: number }[] = [];
    for (const match of scrubbed.matchAll(tokenRegex)) {
      const start = match.index;
      const [, sign = "", whole = "", fraction, expMarker, expSign = "", expDigits] = match;
      let rawUnit: string | undefined = match[7];
      let end = start + match[0].length;
      const hasExponent = expMarker !== undefined;
      const coreEnd =
        start +
        sign.length +
        whole.length +
        (fraction !== undefined ? 1 + fraction.length : 0);
      const hasNonAsciiDigit = /[^0-9+\-−,.]/.test(
        text.slice(normToOrig[start]!, normToOrig[coreEnd]!),
      );

      // A short letter unit that runs into a word (`5 months`, `5 mnemonic`) is the word's prefix.
      const isPlainIdentifierDigits =
        sign === "" &&
        fraction === undefined &&
        !hasExponent &&
        !hasNonAsciiDigit &&
        !whole.includes(",");
      if (rawUnit !== undefined) {
        const matchedUnit = unitMap.get(rawUnit);
        if (matchedUnit?.letterBoundary && /^[A-Za-z_]/.test(scrubbed.slice(end))) {
          const spaced = /\s$/.test(match[0].slice(0, -rawUnit.length));
          end = start + match[0].length - rawUnit.length;
          rawUnit = undefined;
          while (spaced && /\s/.test(scrubbed[end - 1] ?? "")) end -= 1;
          // Attached directly to a word (`5months`, `3kinds`): identifier only for plain unsigned
          // integers; decimals, exponents, or comma-grouped numbers still need evidence.
          if (!spaced && isPlainIdentifierDigits) continue;
        }
      }

      const before = scrubbed.slice(0, start);
      const after = scrubbed.slice(end);

      // Part of an identifier (`FY25`, `H1`, `1H25`, `Q3`, `b_xxx`, `0700.HK`, `v2`).
      if (/[A-Za-z_]$/.test(before) && isPlainIdentifierDigits) continue;
      if (rawUnit === undefined && /^[A-Za-z_]/.test(after) && isPlainIdentifierDigits) continue;
      if (/^\.[A-Za-z]/.test(after) && isPlainIdentifierDigits) continue;

      const digits = whole.replace(/,/g, "");
      const fractionDecimals = fraction?.length ?? 0;
      const mantissaExpr = `${digits}${fraction === undefined ? "" : `.${fraction}`}`;
      const mantissaHasNonZero =
        /[1-9]/.test(digits) || (fraction !== undefined && /[1-9]/.test(fraction));

      let value: number;
      let decimals: number;
      let validNotation = true;

      if (hasExponent) {
        if (whole.includes(",")) {
          // Comma-grouped mantissa with exponent fails closed as unsupported notation.
          validNotation = false;
          value = Number.NaN;
          decimals = 0;
        } else {
          const normalizedExpSign = expSign === "-" || expSign === "−" ? "-" : "+";
          const expValue = Number(`${normalizedExpSign}${expDigits}`);
          if (!Number.isFinite(expValue) || Math.abs(expValue) > 308) {
            validNotation = false;
            value = Number.NaN;
            decimals = 0;
          } else {
            value = Number(`${mantissaExpr}e${normalizedExpSign}${expDigits}`);
            if (!Number.isFinite(value) || (mantissaHasNonZero && value === 0)) {
              validNotation = false;
              value = Number.NaN;
              decimals = 0;
            } else {
              const effectiveDecimals = fractionDecimals - expValue;
              decimals = mantissaHasNonZero ? effectiveDecimals : Math.max(0, effectiveDecimals);
            }
          }
        }
      } else {
        value = Number(mantissaExpr);
        decimals = fractionDecimals;
        if (!Number.isFinite(value)) {
          validNotation = false;
          value = Number.NaN;
        }
      }

      const unitDef = rawUnit !== undefined ? unitMap.get(rawUnit) : undefined;
      const unit: NumberTokenUnit = unitDef?.kind ?? "none";
      const scale = unit === "scaled" ? (unitDef?.scale ?? 1) : 1;
      const integer = validNotation && decimals === 0 && unit === "none" && !hasExponent;
      const signed = sign !== "";
      const signedValue = validNotation ? (sign === "-" || sign === "−" ? -value : value) : Number.NaN;
      const rawText = text.slice(normToOrig[start]!, normToOrig[end]!).trim();

      // Standalone calendar years (`1900`-`2099`).
      if (integer && !signed && /^(19|20)\d{2}$/.test(digits)) continue;
      // Ordinals and markdown list markers.
      if (integer && ORDINAL_BEFORE.test(before)) continue;
      const lineStart = before.slice(before.lastIndexOf("\n") + 1);
      if (integer && LIST_MARKER_LINE.test(lineStart) && /^[.)、]/.test(after)) continue;
      // Generic calendar period counts in uncited text (titles, headings, labels).
      if (integer && !signed && !options.cited && GENERIC_PERIOD_AFTER.test(after)) continue;

      if (validNotation && (config.isExempt || options.isExempt)) {
        const exemptionInput: NumberExemptionInput = {
          text: rawText,
          digits,
          value: signedValue,
          decimals,
          signed,
          integer,
          unit,
          rawUnit,
          before,
          after,
          cited: options.cited,
        };
        if (config.isExempt?.(exemptionInput) || options.isExempt?.(exemptionInput)) {
          continue;
        }
      }

      found.push({
        token: {
          text: rawText,
          value: signedValue,
          decimals,
          signed,
          unit,
          scale,
        },
        start,
        end,
      });
    }

    // A scale word written once after a list or trend chain applies to every bare number in it:
    // `13,900、14,870、17,480 百万` and `13.90 → 14.87 → 17.48bn` are all scaled.
    for (let i = found.length - 2; i >= 0; i -= 1) {
      const current = found[i]!;
      const next = found[i + 1]!;
      if (current.token.unit !== "none" || next.token.unit !== "scaled") continue;
      if (!RUN_SEPARATOR.test(scrubbed.slice(current.end, next.start))) continue;
      current.token = { ...current.token, unit: "scaled", scale: next.token.scale };
    }

    return found.map(({ token }) => token);
  }

  function findUnsupportedNumber(
    text: string,
    options: NumberCheckOptions,
  ): ReportNumberToken | null {
    for (const token of extractNumbers(text, options)) {
      if (!options.evidence.some((evidence) => reportNumberMatches(token, evidence))) {
        return token;
      }
    }
    return null;
  }

  return { extractNumbers, findUnsupportedNumber };
}

/** Default generic comparator instance (no domain-specific units or exemptions). */
export const DEFAULT_NUMBER_COMPARATOR: NumberComparator = createNumberComparator();

/**
 * Wraps a `NumberComparator` (plus optional per-scope exemption builder) as a
 * `NumberCheckHook` for `admitReportSubmission` / `HostSurfaceItem`.
 */
export function createReportNumberCheckHook(options: {
  readonly comparator?: NumberComparator;
  readonly exemptionForScope?: (scope: NumberCheckScope) => NumberExemptionPredicate | undefined;
} = {}): NumberCheckHook {
  const comparator = options.comparator ?? DEFAULT_NUMBER_COMPARATOR;
  return (scope) => {
    const isExempt = options.exemptionForScope?.(scope);
    const bad = comparator.findUnsupportedNumber(scope.text, {
      evidence: scope.evidence,
      cited: scope.cited,
      ...(isExempt ? { isExempt } : {}),
    });
    if (bad === null) return { ok: true };
    const subjectLabel =
      scope.scope === "own_binding"
        ? `Host-bound component "${scope.componentId}" text`
        : scope.scope === "cited"
          ? `Report ${scope.componentType} "${scope.componentId}"`
          : `Report ${scope.componentType} "${scope.componentId}" text`;
    return {
      ok: false,
      token: bad.text,
      reason: `${subjectLabel} contains unsupported number "${bad.text}"`,
    };
  };
}
