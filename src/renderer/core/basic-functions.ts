import {
  coerceDynamicBoolean,
  ExpressionError,
  parseExpressionTemplate,
  stringifyInterpolated,
  type ParsedExpressionPart,
} from "./expressions.ts";
import type { FunctionContext, FunctionImplementation, ValidationResult } from "./types.ts";

const MAX_REGEX_CODE_POINTS = 256;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  CNY: "¥",
  HKD: "HK$",
};

export interface BasicFunctionsOptions {
  readonly locale?: string;
  readonly onOpenUrl?: (url: string) => void | Promise<unknown>;
}

/** Validates A2UI v1.0 portable regex dialect rules and rejects unsafe or unsupported syntax. */
export function compileA2uiRegex(pattern: string): RegExp {
  const codePoints = Array.from(pattern);
  if (codePoints.length > MAX_REGEX_CODE_POINTS) {
    throw new ExpressionError(`UNSUPPORTED_SYNTAX: regex exceeds ${MAX_REGEX_CODE_POINTS} code points`);
  }

  let inCharClass = false;
  let escaped = false;
  const groupStack: Array<{ hasQuantifier: boolean }> = [];

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) {
      escaped = false;
      if (!inCharClass) {
        if (ch >= "1" && ch <= "9") {
          throw new ExpressionError("UNSUPPORTED_SYNTAX: backreferences are not allowed");
        }
        if (ch === "p" || ch === "P") {
          throw new ExpressionError("UNSUPPORTED_SYNTAX: Unicode property escapes are not allowed");
        }
        if (ch === "k") {
          throw new ExpressionError("UNSUPPORTED_SYNTAX: named backreferences are not allowed");
        }
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const next = pattern[i + 2];
        if (next === "<") {
          const after = pattern[i + 3];
          if (after === "=" || after === "!") {
            throw new ExpressionError("UNSUPPORTED_SYNTAX: lookbehind assertions are not allowed");
          }
          throw new ExpressionError("UNSUPPORTED_SYNTAX: named capture groups are not allowed");
        }
      }
      groupStack.push({ hasQuantifier: false });
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const next = pattern[i + 1];
      const quantified = next === "+" || next === "*" || next === "{";
      if (closed?.hasQuantifier && quantified) {
        throw new ExpressionError("UNSUPPORTED_SYNTAX: nested quantifiers may backtrack catastrophically");
      }
      if (quantified && groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
    }
  }

  try {
    return new RegExp(pattern, "u");
  } catch (error) {
    throw new ExpressionError(error instanceof Error ? error.message : String(error));
  }
}

export function validateRequired(value: unknown): ValidationResult {
  if (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.length === 0) ||
    (Array.isArray(value) && value.length === 0)
  ) {
    return { valid: false, code: "REQUIRED", message: "This field is required.", severity: "error" };
  }
  return { valid: true };
}

export function validateRegex(value: unknown, pattern: unknown): ValidationResult {
  if (typeof pattern !== "string") {
    throw new ExpressionError("regex 'pattern' argument must be a string");
  }
  const re = compileA2uiRegex(pattern);
  if (typeof value !== "string" || !re.test(value)) {
    return { valid: false, code: "INVALID_FORMAT", message: "Value does not match the required pattern.", severity: "error" };
  }
  return { valid: true };
}

export function validateLength(value: unknown, min: unknown, max: unknown): ValidationResult {
  const len = typeof value === "string" ? Array.from(value).length : Array.isArray(value) ? value.length : -1;
  if (len < 0) {
    return { valid: false, code: "INVALID_LENGTH", message: "Value length is invalid.", severity: "error" };
  }
  if (typeof min === "number" && len < min) {
    return { valid: false, code: "MIN_LENGTH", message: `Must be at least ${min} characters.`, severity: "error" };
  }
  if (typeof max === "number" && len > max) {
    return { valid: false, code: "MAX_LENGTH", message: `Must be at most ${max} characters.`, severity: "error" };
  }
  return { valid: true };
}

export function validateNumeric(value: unknown, min: unknown, max: unknown): ValidationResult {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return { valid: false, code: "INVALID_NUMBER", message: "Value must be a number.", severity: "error" };
  }
  if (typeof min === "number" && value < min) {
    return { valid: false, code: "MIN_VALUE", message: `Must be at least ${min}.`, severity: "error" };
  }
  if (typeof max === "number" && value > max) {
    return { valid: false, code: "MAX_VALUE", message: `Must be at most ${max}.`, severity: "error" };
  }
  return { valid: true };
}

export function validateEmail(value: unknown): ValidationResult {
  if (typeof value !== "string" || !EMAIL_RE.test(value)) {
    return {
      valid: false,
      code: "INVALID_EMAIL",
      message: "Please enter a valid email address (e.g. user@example.com).",
      severity: "error",
    };
  }
  return { valid: true };
}

function evalParsedPart(part: ParsedExpressionPart, context: FunctionContext): unknown {
  if (part === null || typeof part !== "object") return part;
  if ("path" in part) {
    return context.dataModel.get(context.resolvePath(part.path));
  }
  const evaluatedArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(part.args)) {
    evaluatedArgs[k] = evalParsedPart(v, context);
  }
  return context.invokeFunction(part.call, evaluatedArgs);
}

export function evalFormatString(template: unknown, context: FunctionContext): string {
  if (typeof template !== "string") return "";
  const parts = parseExpressionTemplate(template);
  if (parts.length === 0) return "";
  let out = "";
  for (let i = 0; i < parts.length; i += 1) {
    out += stringifyInterpolated(evalParsedPart(parts[i]!, context));
  }
  return out;
}

function formatNumberValue(
  value: unknown,
  decimals: unknown,
  grouping: unknown,
  locale?: string,
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const useGrouping = grouping === undefined ? true : coerceDynamicBoolean(grouping);
  const fractionDigits = typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 ? decimals : undefined;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.NumberFormat === "function") {
      const opts: Intl.NumberFormatOptions = { useGrouping };
      if (fractionDigits !== undefined) {
        opts.minimumFractionDigits = fractionDigits;
        opts.maximumFractionDigits = fractionDigits;
      }
      return new Intl.NumberFormat(locale ?? "en-US", opts).format(value);
    }
  } catch {
    // Fallback below when runtime Intl lacks locale data.
  }
  return formatDecimalFallback(value, fractionDigits, useGrouping);
}

function formatCurrencyValue(
  value: unknown,
  currency: unknown,
  decimals: unknown,
  grouping: unknown,
  locale?: string,
): string {
  if (typeof value !== "number" || !Number.isFinite(value) || typeof currency !== "string" || currency.length === 0) {
    return "";
  }
  const useGrouping = grouping === undefined ? true : coerceDynamicBoolean(grouping);
  const fractionDigits = typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 ? decimals : 2;
  try {
    if (typeof Intl !== "undefined" && typeof Intl.NumberFormat === "function") {
      return new Intl.NumberFormat(locale ?? "en-US", {
        style: "currency",
        currency,
        useGrouping,
        minimumFractionDigits: fractionDigits,
        maximumFractionDigits: fractionDigits,
      }).format(value);
    }
  } catch {
    // Fallback below when runtime Intl lacks currency data.
  }
  const sign = value < 0 ? "-" : "";
  const sym = CURRENCY_SYMBOLS[currency.toUpperCase()] ?? `${currency} `;
  return `${sign}${sym}${formatDecimalFallback(Math.abs(value), fractionDigits, useGrouping)}`;
}

function formatDecimalFallback(value: number, fractionDigits: number | undefined, useGrouping: boolean): string {
  const fixed = fractionDigits !== undefined ? value.toFixed(fractionDigits) : String(value);
  if (!useGrouping) return fixed;
  const [intPart = "", fracPart] = fixed.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fracPart !== undefined ? `${grouped}.${fracPart}` : grouped;
}

function formatDateValue(value: unknown, pattern: unknown): string {
  if (typeof pattern !== "string") return "";
  const date = value instanceof Date ? value : typeof value === "string" || typeof value === "number" ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "";

  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const weekday = date.getUTCDay();
  const hours24 = date.getUTCHours();
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const minutes = date.getUTCMinutes();
  const seconds = date.getUTCSeconds();
  const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "'") {
      if (pattern[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      i += 1;
      while (i < pattern.length) {
        if (pattern[i] === "'") {
          if (pattern[i + 1] === "'") {
            out += "'";
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          out += pattern[i]!;
          i += 1;
        }
      }
      continue;
    }

    let end = i + 1;
    while (end < pattern.length && pattern[end] === ch) end += 1;
    const token = pattern.slice(i, end);
    i = end;

    switch (token) {
      case "yyyy":
        out += String(year).padStart(4, "0");
        break;
      case "yy":
        out += pad2(year % 100);
        break;
      case "MMMM":
        out += MONTH_LONG[month]!;
        break;
      case "MMM":
        out += MONTH_SHORT[month]!;
        break;
      case "MM":
        out += pad2(month + 1);
        break;
      case "M":
        out += String(month + 1);
        break;
      case "dd":
        out += pad2(day);
        break;
      case "d":
        out += String(day);
        break;
      case "EEEE":
        out += WEEKDAY_LONG[weekday]!;
        break;
      case "EEE":
      case "E":
        out += WEEKDAY_SHORT[weekday]!;
        break;
      case "HH":
        out += pad2(hours24);
        break;
      case "H":
        out += String(hours24);
        break;
      case "hh":
        out += pad2(hours12);
        break;
      case "h":
        out += String(hours12);
        break;
      case "mm":
        out += pad2(minutes);
        break;
      case "ss":
        out += pad2(seconds);
        break;
      case "a":
        out += hours24 < 12 ? "AM" : "PM";
        break;
      default:
        out += token;
        break;
    }
  }
  return out;
}

function evalPluralize(args: Record<string, unknown>, locale?: string): string {
  const count = args.value;
  const other = typeof args.other === "string" ? args.other : "";
  if (typeof count !== "number" || Number.isNaN(count)) return other;
  if (count === 0 && typeof args.zero === "string") return args.zero;
  let category = count === 1 ? "one" : "other";
  try {
    if (typeof Intl !== "undefined" && typeof Intl.PluralRules === "function") {
      category = new Intl.PluralRules(locale ?? "en-US").select(count);
    }
  } catch {
    // Default English rule already set.
  }
  const selected = args[category];
  return typeof selected === "string" ? selected : other;
}

/** Creates the A2UI v1.0 basic catalog function implementations (zero Zod / zero `@a2ui/web_core`). */
export function createBasicCatalogFunctions(options?: BasicFunctionsOptions): FunctionImplementation[] {
  const locale = options?.locale;
  const onOpenUrl = options?.onOpenUrl;

  return [
    {
      name: "required",
      returnType: "validationResult",
      execute: (args) => validateRequired(args.value),
    },
    {
      name: "regex",
      returnType: "validationResult",
      execute: (args) => validateRegex(args.value, args.pattern),
    },
    {
      name: "length",
      returnType: "validationResult",
      execute: (args) => validateLength(args.value, args.min, args.max),
    },
    {
      name: "numeric",
      returnType: "validationResult",
      execute: (args) => validateNumeric(args.value, args.min, args.max),
    },
    {
      name: "email",
      returnType: "validationResult",
      execute: (args) => validateEmail(args.value),
    },
    {
      name: "formatString",
      returnType: "string",
      execute: (args, context) => evalFormatString(args.value, context),
    },
    {
      name: "formatNumber",
      returnType: "string",
      execute: (args) => formatNumberValue(args.value, args.decimals, args.grouping, locale),
    },
    {
      name: "formatCurrency",
      returnType: "string",
      execute: (args) => formatCurrencyValue(args.value, args.currency, args.decimals, args.grouping, locale),
    },
    {
      name: "formatDate",
      returnType: "string",
      execute: (args) => formatDateValue(args.value, args.format),
    },
    {
      name: "pluralize",
      returnType: "string",
      execute: (args) => evalPluralize(args, locale),
    },
    {
      name: "openUrl",
      returnType: "void",
      requiresUserActivation: true,
      execute: (args) => {
        if (typeof args.url === "string" && onOpenUrl) {
          void onOpenUrl(args.url);
        }
      },
    },
    {
      name: "and",
      returnType: "boolean",
      execute: (args) => {
        const values = Array.isArray(args.values) ? args.values : [];
        return values.every((v) => coerceDynamicBoolean(v));
      },
    },
    {
      name: "or",
      returnType: "boolean",
      execute: (args) => {
        const values = Array.isArray(args.values) ? args.values : [];
        return values.some((v) => coerceDynamicBoolean(v));
      },
    },
    {
      name: "not",
      returnType: "boolean",
      execute: (args) => !coerceDynamicBoolean(args.value),
    },
  ];
}
