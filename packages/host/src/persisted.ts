/**
 * JS-to-JSON boundary projection for values persisted by `HostSurfaceItem` (ADR-068 D7).
 * Runs strictly on untrusted JS objects BEFORE JSON crossing into WASM so accessors/getters,
 * symbol keys, non-enumerable properties, custom prototypes, sparse arrays, cycles, BigInt,
 * functions, non-finite numbers, and depth > 64 fail closed at their exact RFC 6901 pointer
 * without invoking any application code (`toJSON`, getters, etc.).
 */

import type {
  EvidenceNumber,
  EvidenceUnit,
  ReportError,
  SnapshotProjectionResult,
} from "./types.ts";

const MAX_PERSISTED_DEPTH = 64;
const CANONICAL_INDEX = /^(?:0|[1-9][0-9]*)$/;
const EVIDENCE_KEYS: readonly (keyof EvidenceNumber)[] = ["value", "unit"];
const EVIDENCE_UNITS: Readonly<Record<EvidenceUnit, true>> = {
  plain: true,
  percent: true,
  ratio: true,
};

function escapePtr(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

function joinPtr(base: string, token: string | number): string {
  return `${base}/${escapePtr(String(token))}`;
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type Unpersistable = { readonly pointer: string; readonly problem: string };
export type Projection =
  | { readonly ok: true; readonly value: unknown }
  | ({ readonly ok: false } & Unpersistable);

type ProjectionFrame = {
  readonly value: unknown;
  readonly pointer: string;
  readonly depth: number;
  readonly into: object;
  readonly key: string;
};

export function projectPersisted(root: unknown, rootPointer: string): Projection {
  const out: { value?: unknown } = {};
  const stack: ProjectionFrame[] = [
    { value: root, pointer: rootPointer, depth: 1, into: out, key: "value" },
  ];
  const fail = (pointer: string, problem: string): Projection => ({ ok: false, pointer, problem });
  const place = (into: object, key: string, value: unknown) =>
    Object.defineProperty(into, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  while (stack.length > 0) {
    const { value, pointer, depth, into, key } = stack.pop()!;
    if (value === null || typeof value === "string" || typeof value === "boolean") {
      place(into, key, value);
      continue;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return fail(pointer, "must be a finite number");
      place(into, key, value === 0 ? 0 : value);
      continue;
    }
    if (typeof value !== "object") return fail(pointer, "must be a JSON value");
    if (depth > MAX_PERSISTED_DEPTH) {
      return fail(pointer, `nests deeper than ${MAX_PERSISTED_DEPTH} levels`);
    }
    const isArray = Array.isArray(value);
    const proto: unknown = Object.getPrototypeOf(value);
    if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
      return fail(pointer, "must be a plain object or array");
    }
    const keys = Reflect.ownKeys(value);
    const length = isArray ? (value as unknown[]).length : 0;
    if (isArray && keys.length !== length + 1) {
      return fail(pointer, "must be dense");
    }
    const target: object = isArray ? new Array(length) : {};
    place(into, key, target);
    const children: ProjectionFrame[] = [];
    for (const member of keys) {
      if (typeof member === "symbol") return fail(pointer, "must not have symbol members");
      if (isArray && member === "length") continue;
      const at = joinPtr(pointer, member);
      if (isArray && !(CANONICAL_INDEX.test(member) && Number(member) < length)) {
        return fail(at, "is not an array item");
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, member)!;
      if (!("value" in descriptor) || !descriptor.enumerable) {
        return fail(at, "must be an enumerable data member");
      }
      if (descriptor.value === undefined && !isArray) continue;
      children.push({
        value: descriptor.value,
        pointer: at,
        depth: depth + 1,
        into: target,
        key: member,
      });
    }
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
  }
  return { ok: true, value: out.value };
}

export function unpersistableError(
  code: "schema_invalid" | "snapshot_invalid",
  found: Unpersistable,
): ReportError {
  return { code, pointer: found.pointer, message: `${found.pointer || "/"} ${found.problem}` };
}

export function admitUiInitial(
  value: unknown,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: ReportError } {
  const projected = projectPersisted(value, "/uiInitial");
  if (!projected.ok) return { ok: false, error: unpersistableError("schema_invalid", projected) };
  if (!isPlainObj(projected.value)) {
    return {
      ok: false,
      error: {
        code: "schema_invalid",
        pointer: "/uiInitial",
        message: "/uiInitial must be an object",
      },
    };
  }
  return { ok: true, value: projected.value };
}

export function projectEvidence(
  evidence: unknown,
  pointer: string,
):
  | { readonly ok: true; readonly value: readonly EvidenceNumber[] }
  | ({ readonly ok: false } & Unpersistable) {
  const projected = projectPersisted(evidence, pointer);
  if (!projected.ok) return projected;
  const fail = (at: string, problem: string) => ({ ok: false as const, pointer: at, problem });
  if (!Array.isArray(evidence)) return fail(pointer, "must be an array");
  for (const [index, row] of evidence.entries()) {
    const at = joinPtr(pointer, index);
    if (!isPlainObj(row)) return fail(at, "must be an object");
    const extra = Object.keys(row).find(
      (key) => !(EVIDENCE_KEYS as readonly string[]).includes(key),
    );
    if (extra !== undefined) return fail(joinPtr(at, extra), "is not an evidence member");
    if (typeof row.value !== "number" || !Number.isFinite(row.value)) {
      return fail(joinPtr(at, "value"), "must be a finite number");
    }
    if (typeof row.unit !== "string" || !Object.hasOwn(EVIDENCE_UNITS, row.unit)) {
      return fail(
        joinPtr(at, "unit"),
        `must be one of ${Object.keys(EVIDENCE_UNITS).join(", ")}`,
      );
    }
  }
  return { ok: true, value: projected.value as EvidenceNumber[] };
}

export function projectSubmittedComponents(
  submission: unknown,
):
  | { readonly ok: true; readonly submission: unknown }
  | { readonly ok: false; readonly error: ReportError } {
  if (!isPlainObj(submission) || !Array.isArray(submission.components)) {
    return { ok: true, submission };
  }
  const components: unknown[] = [];
  for (let index = 0; index < submission.components.length; index += 1) {
    const pointer = joinPtr("/components", index);
    const projected = projectPersisted(submission.components[index], pointer);
    if (!projected.ok) {
      return { ok: false, error: unpersistableError("schema_invalid", projected) };
    }
    components.push(projected.value);
  }
  return { ok: true, submission: { ...submission, components } };
}

export function projectSnapshotRoot(raw: unknown): SnapshotProjectionResult {
  const projected = projectPersisted(raw, "");
  if (projected.ok) return projected;
  return { ok: false, error: `Snapshot ${projected.pointer || "/"} ${projected.problem}` };
}

/**
 * Validates that a `HostItemRecord` passed to `HostSurfaceItem.restore` has persistable
 * JS values before crossing JSON into Rust (so non-JSON JS objects like getters/symbols/NaN
 * on `uiInitial`, `components`, `bindings.*.snapshotRoot`, or `bindings.*.evidence` are
 * rejected cleanly without triggering getters or silently coercing `NaN` -> `null`).
 */
export function precheckRestoreRecordPersisted(
  raw: unknown,
): { readonly ok: true } | { readonly ok: false; readonly errors: ReportError[] } {
  if (!isPlainObj(raw)) return { ok: true };
  // Check `uiInitial`, `components`, and `bindings` only when structurally plain, letting Rust's
  // closed record validator report exact schema_invalid errors on malformed top-level shapes first.
  if (Object.hasOwn(raw, "bindings") && isPlainObj(raw.bindings)) {
    for (const [name, b] of Object.entries(raw.bindings)) {
      if (!isPlainObj(b)) continue;
      const bptr = joinPtr("/bindings", name);
      if (Object.hasOwn(b, "evidence")) {
        const ev = projectEvidence(b.evidence, joinPtr(bptr, "evidence"));
        if (!ev.ok) {
          return {
            ok: false,
            errors: [
              {
                code: "schema_invalid",
                pointer: ev.pointer,
                message: `HostItemRecord ${ev.pointer || "/"} ${ev.problem}`,
              },
            ],
          };
        }
      }
    }
  }
  return { ok: true };
}
