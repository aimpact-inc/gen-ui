import type { BlockStatus, EvidenceNumber, SnapshotValidationResult } from "../fin-ui/snapshot.ts";

export interface BaziHiddenStem {
  stem: string;
  tenGod: string;
  element: string | null;
}

export interface BaziPillarColumn {
  stem: string;
  branch: string;
  stemElement: string | null;
  branchElement: string | null;
  mainStar: string;
  hiddenStems: BaziHiddenStem[];
  lifeStage: string;
  strength: string;
  naYin: string;
}

export interface BaziPaipanSelectionSnapshot {
  year: {
    year: number;
    age: number;
    ganZhi: { stem: string; branch: string };
    [key: string]: unknown;
  };
  columns: {
    liunian: BaziPillarColumn;
    dayun: BaziPillarColumn;
    year: BaziPillarColumn;
    month: BaziPillarColumn;
    day: BaziPillarColumn;
    hour: BaziPillarColumn;
  };
  shenSha: {
    liunian: string[];
    dayun: string[];
    year: string[];
    month: string[];
    day: string[];
    hour: string[];
  };
  qiyun: {
    years: number;
    months: number;
    changeYearDigit: number;
    changeMonth: number;
    ageText: string;
    changeText: string;
  };
  interactions?: unknown;
}

const COLUMN_KEYS = ["liunian", "dayun", "year", "month", "day", "hour"] as const;
const ALLOWED_TOP_KEYS = new Set(["year", "columns", "shenSha", "qiyun", "interactions"]);
const ALLOWED_COLUMN_KEYS = new Set([
  "stem",
  "branch",
  "stemElement",
  "branchElement",
  "mainStar",
  "hiddenStems",
  "lifeStage",
  "strength",
  "naYin",
]);
const ALLOWED_QIYUN_KEYS = new Set([
  "years",
  "months",
  "changeYearDigit",
  "changeMonth",
  "ageText",
  "changeText",
]);
const VALID_ELEMENTS = new Set(["木", "火", "土", "金", "水"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Index loop, not `list.some`: the snapshot is app data, and an own `some` member on the array
// must neither replace the check nor make the validator throw.
function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

/** Closed snapshot validator for bazi-ui PaipanGrid (astrozi-ai/bazi@063e941). */
export function validatePaipanSelectionSnapshot(raw: unknown): SnapshotValidationResult {
  if (!isPlainRecord(raw)) return { ok: false, error: "PaipanSelection must be an object" };
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(key)) return { ok: false, error: `PaipanSelection has unexpected key: ${key}` };
  }
  if (!isPlainRecord(raw.year)) return { ok: false, error: "PaipanSelection.year must be an object" };
  if (typeof raw.year.year !== "number" || !Number.isInteger(raw.year.year)) {
    return { ok: false, error: "PaipanSelection.year.year must be an integer" };
  }
  if (typeof raw.year.age !== "number" || !Number.isInteger(raw.year.age)) {
    return { ok: false, error: "PaipanSelection.year.age must be an integer" };
  }
  if (!isPlainRecord(raw.columns)) return { ok: false, error: "PaipanSelection.columns must be an object" };
  for (const key of Object.keys(raw.columns)) {
    if (!(COLUMN_KEYS as readonly string[]).includes(key)) {
      return { ok: false, error: `PaipanSelection.columns has unexpected key: ${key}` };
    }
  }
  for (const colKey of COLUMN_KEYS) {
    const col = raw.columns[colKey];
    if (!isPlainRecord(col)) return { ok: false, error: `PaipanSelection.columns.${colKey} missing` };
    for (const k of Object.keys(col)) {
      if (!ALLOWED_COLUMN_KEYS.has(k)) {
        return { ok: false, error: `PaipanSelection.columns.${colKey} has unexpected key: ${k}` };
      }
    }
    for (const strKey of ["stem", "branch", "mainStar", "lifeStage", "strength", "naYin"]) {
      if (typeof col[strKey] !== "string" || (col[strKey] as string).length === 0) {
        return { ok: false, error: `PaipanSelection.columns.${colKey}.${strKey} must be non-empty string` };
      }
    }
    for (const elKey of ["stemElement", "branchElement"]) {
      if (col[elKey] !== null && (typeof col[elKey] !== "string" || !VALID_ELEMENTS.has(col[elKey] as string))) {
        return { ok: false, error: `PaipanSelection.columns.${colKey}.${elKey} invalid element` };
      }
    }
    if (!Array.isArray(col.hiddenStems)) {
      return { ok: false, error: `PaipanSelection.columns.${colKey}.hiddenStems must be an array` };
    }
  }
  if (!isPlainRecord(raw.shenSha)) return { ok: false, error: "PaipanSelection.shenSha must be an object" };
  for (const colKey of COLUMN_KEYS) {
    const list = raw.shenSha[colKey];
    if (!isStringArray(list)) {
      return { ok: false, error: `PaipanSelection.shenSha.${colKey} must be string[]` };
    }
  }
  if (!isPlainRecord(raw.qiyun)) return { ok: false, error: "PaipanSelection.qiyun must be an object" };
  for (const key of Object.keys(raw.qiyun)) {
    if (!ALLOWED_QIYUN_KEYS.has(key)) return { ok: false, error: `PaipanSelection.qiyun has unexpected key: ${key}` };
  }
  if (typeof raw.qiyun.ageText !== "string" || typeof raw.qiyun.changeText !== "string") {
    return { ok: false, error: "PaipanSelection.qiyun ageText and changeText must be strings" };
  }
  return { ok: true };
}

export function derivePaipanStatus(_snapshot: BaziPaipanSelectionSnapshot): BlockStatus {
  return "ready";
}

export function extractPaipanEvidence(snapshot: BaziPaipanSelectionSnapshot): EvidenceNumber[] {
  return [
    { value: snapshot.year.year, unit: "plain" },
    { value: snapshot.year.age, unit: "plain" },
  ];
}
