export interface KpiChange {
  value: number | null;
  unit: "percent" | "pp" | "abs";
  vs?: string;
}

export interface KpiItem {
  id: string;
  label: string;
  kind: "amount" | "per_share" | "percent" | "ratio" | "count" | "days";
  value: number | null;
  change?: KpiChange;
}

export interface KpiSubject {
  code: string;
  name: string;
}

export interface KpiSnapshot {
  asOf: string;
  currency?: string;
  unit?: "one" | "thousand" | "ten_thousand" | "million" | "hundred_million" | "trillion";
  subject?: KpiSubject;
  items: KpiItem[];
  missingReasons?: Record<string, string>;
}

export interface SnapshotValidationResult {
  ok: boolean;
  error?: string;
}

export type BlockStatus = "ready" | "partial" | "empty" | "degraded";

export interface EvidenceNumber {
  value: number;
  unit: "plain" | "percent" | "ratio";
}

const VALID_UNITS = new Set(["one", "thousand", "ten_thousand", "million", "hundred_million", "trillion"]);
const VALID_KINDS = new Set(["amount", "per_share", "percent", "ratio", "count", "days"]);
const VALID_CHANGE_UNITS = new Set(["percent", "pp", "abs"]);
const ALLOWED_SNAPSHOT_KEYS = new Set(["asOf", "currency", "unit", "subject", "items", "missingReasons"]);
const ALLOWED_SUBJECT_KEYS = new Set(["code", "name"]);
const ALLOWED_KPI_KEYS = new Set(["id", "label", "kind", "value", "change"]);
const ALLOWED_CHANGE_KEYS = new Set(["value", "unit", "vs"]);

const UNIT_SCALE: Record<NonNullable<KpiSnapshot["unit"]>, number> = {
  one: 1,
  thousand: 1e3,
  ten_thousand: 1e4,
  million: 1e6,
  hundred_million: 1e8,
  trillion: 1e12,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

/** Closed snapshot validator for fin-ui KpiStrip (ADR-068 D3.3, D3.5, D5). */
export function validateKpiSnapshot(raw: unknown): SnapshotValidationResult {
  if (!isPlainRecord(raw)) return { ok: false, error: "KpiSnapshot must be an object" };
  const extraTop = hasOnlyKeys(raw, ALLOWED_SNAPSHOT_KEYS);
  if (extraTop) return { ok: false, error: `KpiSnapshot has unexpected key: ${extraTop}` };

  if (typeof raw.asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.asOf)) {
    return { ok: false, error: "KpiSnapshot.asOf must be an ISO YYYY-MM-DD date" };
  }
  if (raw.currency !== undefined && (typeof raw.currency !== "string" || !/^[A-Z]{3}$/.test(raw.currency))) {
    return { ok: false, error: "KpiSnapshot.currency must be a 3-letter ISO code" };
  }
  if (raw.unit !== undefined && (typeof raw.unit !== "string" || !VALID_UNITS.has(raw.unit))) {
    return { ok: false, error: "KpiSnapshot.unit is invalid" };
  }
  if (raw.subject !== undefined) {
    if (!isPlainRecord(raw.subject)) return { ok: false, error: "KpiSnapshot.subject must be an object" };
    const extraSubject = hasOnlyKeys(raw.subject, ALLOWED_SUBJECT_KEYS);
    if (extraSubject) return { ok: false, error: `KpiSnapshot.subject has unexpected key: ${extraSubject}` };
    if (typeof raw.subject.code !== "string" || raw.subject.code.length === 0) {
      return { ok: false, error: "KpiSnapshot.subject.code must be a non-empty string" };
    }
    if (typeof raw.subject.name !== "string" || raw.subject.name.length === 0) {
      return { ok: false, error: "KpiSnapshot.subject.name must be a non-empty string" };
    }
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > 6) {
    return { ok: false, error: "KpiSnapshot.items must contain 1 to 6 entries" };
  }

  const seenIds = new Set<string>();
  let needsUnit = false;
  let needsCurrency = false;

  for (let i = 0; i < raw.items.length; i += 1) {
    const item = raw.items[i];
    if (!isPlainRecord(item)) return { ok: false, error: `items[${i}] must be an object` };
    const extraItem = hasOnlyKeys(item, ALLOWED_KPI_KEYS);
    if (extraItem) return { ok: false, error: `items[${i}] has unexpected key: ${extraItem}` };
    if (typeof item.id !== "string" || item.id.length === 0) return { ok: false, error: `items[${i}].id invalid` };
    if (seenIds.has(item.id)) return { ok: false, error: `duplicate KPI id: ${item.id}` };
    seenIds.add(item.id);
    if (typeof item.label !== "string" || item.label.length === 0) return { ok: false, error: `items[${i}].label invalid` };
    if (typeof item.kind !== "string" || !VALID_KINDS.has(item.kind)) return { ok: false, error: `items[${i}].kind invalid` };
    if (item.value !== null && (typeof item.value !== "number" || !Number.isFinite(item.value))) {
      return { ok: false, error: `items[${i}].value must be finite number or null` };
    }
    if (item.kind === "amount") {
      needsUnit = true;
      needsCurrency = true;
    } else if (item.kind === "per_share") {
      needsCurrency = true;
    }
    if (item.change !== undefined) {
      if (!isPlainRecord(item.change)) return { ok: false, error: `items[${i}].change must be an object` };
      const extraChange = hasOnlyKeys(item.change, ALLOWED_CHANGE_KEYS);
      if (extraChange) return { ok: false, error: `items[${i}].change has unexpected key: ${extraChange}` };
      if (item.change.value !== null && (typeof item.change.value !== "number" || !Number.isFinite(item.change.value))) {
        return { ok: false, error: `items[${i}].change.value must be finite number or null` };
      }
      if (typeof item.change.unit !== "string" || !VALID_CHANGE_UNITS.has(item.change.unit)) {
        return { ok: false, error: `items[${i}].change.unit invalid` };
      }
      if (item.change.unit === "pp" && item.kind !== "percent") {
        return { ok: false, error: `items[${i}].change.unit 'pp' is only allowed for percent KPIs` };
      }
      if (item.change.vs !== undefined && typeof item.change.vs !== "string") {
        return { ok: false, error: `items[${i}].change.vs must be string` };
      }
    }
  }

  if (needsUnit && raw.unit === undefined) return { ok: false, error: "amount KPI requires KpiSnapshot.unit" };
  if (needsCurrency && raw.currency === undefined) {
    return { ok: false, error: "amount or per_share KPI requires KpiSnapshot.currency" };
  }
  return { ok: true };
}

// The intrinsic `forEach` and an index loop, not `items.filter` or `for...of`: the snapshot is app
// data, so an own `filter`, `Symbol.iterator` or species `constructor` on the items array must not
// replace the walk or make the adapter throw. `forEach` allocates nothing and, like `filter`, skips
// holes; the index loop visits them as `for...of` did.
export function deriveKpiStatus(snapshot: KpiSnapshot): BlockStatus {
  let nonNull = 0;
  Array.prototype.forEach.call(snapshot.items, (item: KpiItem) => {
    if (item.value !== null) nonNull += 1;
  });
  if (nonNull === 0) return "empty";
  if (nonNull < snapshot.items.length) return "partial";
  return "ready";
}

export function extractKpiEvidence(snapshot: KpiSnapshot): EvidenceNumber[] {
  const evidence: EvidenceNumber[] = [];
  const scale = snapshot.unit ? UNIT_SCALE[snapshot.unit] : 1;
  for (let i = 0; i < snapshot.items.length; i += 1) {
    const item = snapshot.items[i]!;
    if (item.value !== null) {
      if (item.kind === "percent") {
        evidence.push({ value: item.value, unit: "percent" });
      } else if (item.kind === "amount") {
        // Emit only the unit-normalized base amount (e.g. 125.5 in millions -> 125_500_000)
        // so scaled citations such as 125.5B are rejected against a million-unit snapshot.
        evidence.push({ value: item.value * scale, unit: "plain" });
      } else {
        evidence.push({ value: item.value, unit: "plain" });
      }
    }
    if (item.change && item.change.value !== null) {
      if (item.change.unit === "percent" || item.change.unit === "pp") {
        evidence.push({ value: item.change.value, unit: "percent" });
      } else {
        evidence.push({ value: item.change.value, unit: "plain" });
      }
    }
  }
  return evidence;
}

export function extractKpiSubjectCodes(snapshot: KpiSnapshot): string[] {
  return snapshot.subject ? [snapshot.subject.code] : [];
}

/**
 * Strips the S2 `subject` field when passing the verified snapshot into pinned fin-ui@cc032eb's
 * `KpiStrip` (`#[prop(exact)]`), without modifying fin-ui in S0.
 */
export function toFinUiKpiSnapshotProp(snapshot: KpiSnapshot): Omit<KpiSnapshot, "subject"> {
  const { subject: _subject, ...finUiProps } = snapshot;
  return finUiProps;
}
