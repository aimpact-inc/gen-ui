import {
  isPlainObject,
  joinPointer,
  snapshotDigest,
  unescapePointerToken,
  type ComponentInstance,
} from "../admission/index.ts";
import {
  resolveReportRoleSets,
  type TurnQuotaTracker,
} from "../presentation/index.ts";
import {
  admitSnapshotValue,
  lookupComponentCatalog,
  snapshotValidatorKey,
  type HostBoundIdentity,
  type SnapshotProjectionResult,
} from "../profile/index.ts";
import {
  DEFAULT_STANDARD_CATALOG_ID,
  projectSurfaceForRenderer,
  type BlockStatus,
  type RendererReadEnvelope,
} from "../upgrade/index.ts";
import { admitReportSubmission } from "./admit.ts";
import { collectMountedComponentIds } from "./citations.ts";
import type {
  BlockAttemptRecord,
  EditResult,
  EvidenceNumber,
  EvidenceUnit,
  HostItemConfig,
  HostItemRecord,
  Presentation,
  PriorReportSurfaceState,
  ReportAdmitOptions,
  ReportBindingRecord,
  ReportError,
  RerunHandler,
  RetryErrorCode,
  RetryResult,
  SurfaceSummaryEnvelope,
} from "./types.ts";

function copyStatusMap(
  src: Readonly<Record<string, BlockStatus>>,
): Record<string, BlockStatus> {
  const out: Record<string, BlockStatus> = Object.create(null);
  for (const key of Object.keys(src)) {
    out[key] = src[key]!;
  }
  return out;
}

function withStatusEntry(
  src: Readonly<Record<string, BlockStatus>>,
  componentId: string,
  status: BlockStatus,
): Record<string, BlockStatus> {
  const out = copyStatusMap(src);
  out[componentId] = status;
  return out;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneBindingRecord(rec: ReportBindingRecord): ReportBindingRecord {
  return {
    bindingName: rec.bindingName,
    componentType: rec.componentType,
    catalogId: rec.catalogId,
    sourceId: rec.sourceId,
    snapshotRoot: cloneJson(rec.snapshotRoot),
    digest: rec.digest,
    status: rec.status,
    attempts: rec.attempts.map((a) => ({ ...a })),
    evidence: rec.evidence.map((e) => ({ ...e })),
  };
}

const PRESENTATIONS: Readonly<Record<Presentation, true>> = { card: true, report: true };
const BLOCK_STATUSES: Readonly<Record<BlockStatus, true>> = {
  ready: true,
  partial: true,
  empty: true,
  degraded: true,
  failed: true,
};
const EVIDENCE_UNITS: Readonly<Record<EvidenceUnit, true>> = { plain: true, percent: true, ratio: true };

const RECORD_KEYS: readonly (keyof HostItemRecord)[] = [
  "recordVersion",
  "itemId",
  "presentation",
  "defaultCatalogId",
  "rev",
  "editsUsed",
  "turnsOpened",
  "modelCalls",
  "components",
  "bindings",
  "hostBoundByComponentId",
  "retiredHostBoundIds",
  "statusByComponentId",
  "uiInitial",
];
const BINDING_KEYS: readonly (keyof ReportBindingRecord)[] = [
  "bindingName",
  "componentType",
  "catalogId",
  "sourceId",
  "snapshotRoot",
  "digest",
  "status",
  "attempts",
  "evidence",
];
const ATTEMPT_KEYS: readonly (keyof BlockAttemptRecord)[] = ["attemptId", "status"];
const ATTEMPT_OPTIONAL_KEYS: readonly (keyof BlockAttemptRecord)[] = ["digest", "failureCode"];
const EVIDENCE_KEYS: readonly (keyof EvidenceNumber)[] = ["value", "unit"];
const IDENTITY_KEYS: readonly (keyof HostBoundIdentity)[] = ["component", "catalogId", "bindingName"];
/** The format `snapshotDigest` writes. */
const SNAPSHOT_DIGEST_FORMAT = /^fnv1a64:[0-9a-f]{16}$/;

/**
 * Maximum JSON nesting depth (containers, root = 1) of a value the Host persists: `uiInitial`,
 * a binding's `snapshotRoot` and, inside a record, each component. Fixtures, goldens and catalogs
 * nest at most 9 levels.
 */
const MAX_PERSISTED_DEPTH = 64;

const CANONICAL_INDEX = /^(?:0|[1-9][0-9]*)$/;

type Unpersistable = { readonly pointer: string; readonly problem: string };
type Projection =
  | { readonly ok: true; readonly value: unknown }
  | ({ readonly ok: false } & Unpersistable);
type ProjectionFrame = {
  readonly value: unknown;
  readonly pointer: string;
  readonly depth: number;
  readonly into: object;
  readonly key: string;
};

/**
 * The persisted form of `root`, built by one iterative walk that runs no app code (no `toJSON`, no
 * getter). It accepts only plain JSON data: `null`, booleans, strings, finite numbers, dense arrays
 * and objects whose prototype is `Object.prototype` or `null`, nested at most
 * `MAX_PERSISTED_DEPTH` deep (which also ends a cycle). An own `undefined` member is dropped and
 * `-0` becomes `0`, so the result is exactly what `JSON.parse(JSON.stringify(...))` reads back.
 * Anything else (accessors, non-enumerable or symbol members, functions, bigint, non-finite
 * numbers, other prototypes) is rejected at its pointer.
 */
function projectPersisted(root: unknown, rootPointer: string): Projection {
  const out: { value?: unknown } = {};
  const stack: ProjectionFrame[] = [
    { value: root, pointer: rootPointer, depth: 1, into: out, key: "value" },
  ];
  const fail = (pointer: string, problem: string): Projection => ({ ok: false, pointer, problem });
  const place = (into: object, key: string, value: unknown) =>
    Object.defineProperty(into, key, { value, writable: true, enumerable: true, configurable: true });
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
    // An array's own length is a number; a plain object's `length` is an ordinary member and is
    // never read here, so nothing from the input is coerced.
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
      const at = joinPointer(pointer, member);
      // With the key count checked above, distinct canonical indices below length are exactly
      // 0..length-1, so a hole cannot hide behind another own key such as "-1".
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
    // Reverse so members are placed, and the first offending one reported, in document order.
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
  }
  return { ok: true, value: out.value };
}

function unpersistableError(
  code: "schema_invalid" | "snapshot_invalid",
  found: Unpersistable,
): ReportError {
  return { code, pointer: found.pointer, message: `${found.pointer || "/"} ${found.problem}` };
}

/**
 * `uiInitial` as a revision commits it, at create, edit and restore alike: a plain JSON object the
 * record round trips, or the first way it departs from one.
 */
function admitUiInitial(
  value: unknown,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly error: ReportError } {
  const projected = projectPersisted(value, "/uiInitial");
  if (!projected.ok) return { ok: false, error: unpersistableError("schema_invalid", projected) };
  if (!isPlainObject(projected.value)) {
    return { ok: false, error: { code: "schema_invalid", pointer: "/uiInitial", message: "/uiInitial must be an object" } };
  }
  return { ok: true, value: projected.value };
}

/**
 * The persisted form of `evidence`, or the first way it departs from the closed v1 row shape
 * (`value` a finite number, `unit` a known unit, no other member). An adapter's extractor can
 * scale a finite snapshot value past `Number.MAX_VALUE` or add members; `record()` would then
 * write rows `restore` rejects.
 */
function projectEvidence(
  evidence: unknown,
  pointer: string,
):
  | { readonly ok: true; readonly value: readonly EvidenceNumber[] }
  | ({ readonly ok: false } & Unpersistable) {
  // The walk first proves every member is a plain data member, so the row checks below read the
  // rows as returned (an own `undefined` member still counts) without running app code.
  const projected = projectPersisted(evidence, pointer);
  if (!projected.ok) return projected;
  const fail = (at: string, problem: string) => ({ ok: false as const, pointer: at, problem });
  if (!Array.isArray(evidence)) return fail(pointer, "must be an array");
  for (const [index, row] of evidence.entries()) {
    const at = joinPointer(pointer, index);
    if (!isPlainObject(row)) return fail(at, "must be an object");
    const extra = Object.keys(row).find((key) => !(EVIDENCE_KEYS as readonly string[]).includes(key));
    if (extra !== undefined) return fail(joinPointer(at, extra), "is not an evidence member");
    if (typeof row.value !== "number" || !Number.isFinite(row.value)) {
      return fail(joinPointer(at, "value"), "must be a finite number");
    }
    if (typeof row.unit !== "string" || !Object.hasOwn(EVIDENCE_UNITS, row.unit)) {
      return fail(joinPointer(at, "unit"), `must be one of ${Object.keys(EVIDENCE_UNITS).join(", ")}`);
    }
  }
  return { ok: true, value: projected.value as EvidenceNumber[] };
}

/**
 * The submission with each component replaced by its persisted projection, so create and edit
 * admit and commit exactly what `record()` writes and `restore` reads back. A component the walk
 * rejects fails the submission with `schema_invalid`. A malformed submission passes through
 * unchanged for admission to reject.
 */
function projectSubmittedComponents(
  submission: unknown,
):
  | { readonly ok: true; readonly submission: unknown }
  | { readonly ok: false; readonly error: ReportError } {
  if (!isPlainObject(submission) || !Array.isArray(submission.components)) {
    return { ok: true, submission };
  }
  const components: unknown[] = [];
  for (let index = 0; index < submission.components.length; index += 1) {
    const pointer = joinPointer("/components", index);
    const projected = projectPersisted(submission.components[index], pointer);
    if (!projected.ok) return { ok: false, error: unpersistableError("schema_invalid", projected) };
    components.push(projected.value);
  }
  return { ok: true, submission: { ...submission, components } };
}

/**
 * `schema_invalid` when admission kept no component: with unknown elements allowed it drops every
 * unrecognized one, and an empty component list cannot be restored.
 */
function emptyAdmittedList(components: readonly unknown[]): ReportError | null {
  if (components.length > 0) return null;
  return {
    code: "schema_invalid",
    pointer: "/components",
    message: "Admission kept no component; an item needs at least one recognized component",
  };
}

/** `AdmitOptions.projectSnapshot` for an item: the persisted projection, or why there is none. */
function projectSnapshotRoot(raw: unknown): SnapshotProjectionResult {
  const projected = projectPersisted(raw, "");
  if (projected.ok) return projected;
  return { ok: false, error: `Snapshot ${projected.pointer || "/"} ${projected.problem}` };
}

/**
 * The commit point create, edit and retry share. A snapshot commits only when `projectPersisted`
 * accepts it and the adapter validator accepts both the value as returned and that projection
 * (else `snapshot_invalid`); the projection, computed once, is what is hashed, checked and
 * committed. Admission (create, edit) does this through `projectSnapshot`; retry does it itself.
 * Extracted evidence is checked against the closed row shape and committed as its projection;
 * rows that fail reject the binding, so the comparator only sees what would be committed.
 */
function withCommittedProjection(
  config: HostItemConfig,
): HostItemConfig & Pick<ReportAdmitOptions, "projectSnapshot" | "projectEvidence"> {
  return {
    ...config,
    projectSnapshot: projectSnapshotRoot,
    projectEvidence: (rows) => {
      const projected = projectEvidence(rows, "");
      if (projected.ok) return projected;
      return { ok: false, error: `${projected.pointer || "/"} ${projected.problem}` };
    },
  };
}

/** Closed `recordVersion: 1` shape check; every failure is `schema_invalid` at the offending pointer. */
function parseHostItemRecord(
  raw: unknown,
): { readonly ok: true; readonly record: HostItemRecord } | { readonly ok: false; readonly errors: ReportError[] } {
  const errors: ReportError[] = [];
  const fail = (pointer: string, message: string): void => {
    errors.push({ code: "schema_invalid", pointer, message: `HostItemRecord ${pointer || "/"} ${message}` });
  };
  const closedObject = (
    value: unknown,
    pointer: string,
    required: readonly string[],
    optional: readonly string[] = [],
  ): value is Record<string, unknown> => {
    if (!isPlainObject(value)) {
      fail(pointer, "must be an object");
      return false;
    }
    const before = errors.length;
    for (const key of required) {
      if (!Object.hasOwn(value, key)) fail(joinPointer(pointer, key), "is required");
    }
    for (const key of Object.keys(value)) {
      if (!required.includes(key) && !optional.includes(key)) {
        fail(joinPointer(pointer, key), "is not a recordVersion 1 member");
      }
    }
    return errors.length === before;
  };
  const string = (value: unknown, pointer: string): void => {
    if (typeof value !== "string") fail(pointer, "must be a string");
  };
  const integer = (value: unknown, pointer: string, min: number): void => {
    if (!Number.isSafeInteger(value) || (value as number) < min) {
      fail(pointer, `must be an integer >= ${min}`);
    }
  };
  const member = (value: unknown, pointer: string, allowed: Readonly<Record<string, true>>): void => {
    if (typeof value !== "string" || !Object.hasOwn(allowed, value)) {
      fail(pointer, `must be one of ${Object.keys(allowed).join(", ")}`);
    }
  };
  const eachEntry = (
    value: unknown,
    pointer: string,
    visit: (entry: unknown, entryPointer: string, key: string) => void,
  ): void => {
    if (!isPlainObject(value)) {
      fail(pointer, "must be an object");
      return;
    }
    for (const key of Object.keys(value)) visit(value[key], joinPointer(pointer, key), key);
  };
  const eachItem = (
    value: unknown,
    pointer: string,
    visit: (entry: unknown, entryPointer: string) => void,
  ): void => {
    if (!Array.isArray(value)) {
      fail(pointer, "must be an array");
      return;
    }
    value.forEach((entry, index) => visit(entry, joinPointer(pointer, index)));
  };

  // Retry numbering and the attempt cap read this history, and the binding's status, digest and
  // evidence are the outcome of its latest attempts; a record that disagrees with itself is rejected.
  // A committed attempt either pins a snapshot (`digest`, with the status the adapter derived,
  // which may be `failed`) or records a failed rerun (`failureCode`, status `failed`). The
  // initial attempt pins the snapshot, and a ready block takes no further attempt.
  const checkAttemptHistory = (binding: Record<string, unknown>, pointer: string): void => {
    const attempts = binding.attempts;
    if (!Array.isArray(attempts) || !attempts.every(isPlainObject)) return;
    const attemptsPointer = joinPointer(pointer, "attempts");
    if (attempts.length === 0) {
      fail(attemptsPointer, "must hold at least the initial attempt");
      return;
    }
    attempts.forEach((attempt, index) => {
      const at = joinPointer(attemptsPointer, index);
      if (attempt.attemptId !== `a${index + 1}`) fail(joinPointer(at, "attemptId"), `must be "a${index + 1}"`);
      const pinned = Object.hasOwn(attempt, "digest");
      if (pinned === Object.hasOwn(attempt, "failureCode")) {
        fail(at, "must hold exactly one of digest and failureCode");
      } else if (!pinned && attempt.status !== "failed") {
        fail(joinPointer(at, "status"), "must be failed on an attempt with a failureCode");
      }
      if (index === 0 && !pinned) fail(joinPointer(at, "digest"), "is required on the initial attempt");
      if (pinned && (typeof attempt.digest !== "string" || !SNAPSHOT_DIGEST_FORMAT.test(attempt.digest))) {
        fail(joinPointer(at, "digest"), "must be a snapshotDigest value");
      }
      if (index > 0 && attempts[index - 1]!.status === "ready") fail(at, "must not follow a ready attempt");
    });
    const lastIndex = attempts.length - 1;
    if (attempts[lastIndex]!.status !== binding.status) {
      fail(joinPointer(joinPointer(attemptsPointer, lastIndex), "status"), "must equal the binding status");
    }
    // A failed rerun keeps the previous snapshot, so the binding digest is the latest pinned one.
    const pinnedIndex = attempts.findLastIndex((attempt) => Object.hasOwn(attempt, "digest"));
    if (pinnedIndex >= 0 && attempts[pinnedIndex]!.digest !== binding.digest) {
      fail(joinPointer(joinPointer(attemptsPointer, pinnedIndex), "digest"), "must equal the binding digest");
    }
    if (binding.status !== "ready" && Array.isArray(binding.evidence) && binding.evidence.length > 0) {
      fail(joinPointer(pointer, "evidence"), "must be empty unless the binding is ready");
    }
  };

  if (!closedObject(raw, "", RECORD_KEYS)) return { ok: false, errors };
  if (raw.recordVersion !== 1) fail("/recordVersion", "must be 1");
  string(raw.itemId, "/itemId");
  member(raw.presentation, "/presentation", PRESENTATIONS);
  string(raw.defaultCatalogId, "/defaultCatalogId");
  integer(raw.rev, "/rev", 1);
  integer(raw.editsUsed, "/editsUsed", 0);
  integer(raw.turnsOpened, "/turnsOpened", 0);
  integer(raw.modelCalls, "/modelCalls", 0);
  eachItem(raw.components, "/components", (component, pointer) => {
    if (!isPlainObject(component)) fail(pointer, "must be an object");
  });
  eachEntry(raw.bindings, "/bindings", (binding, pointer, name) => {
    if (!closedObject(binding, pointer, BINDING_KEYS)) return;
    if (binding.bindingName !== name) fail(joinPointer(pointer, "bindingName"), "must equal its key");
    for (const key of ["componentType", "catalogId", "sourceId", "digest"] as const) {
      string(binding[key], joinPointer(pointer, key));
    }
    member(binding.status, joinPointer(pointer, "status"), BLOCK_STATUSES);
    eachItem(binding.attempts, joinPointer(pointer, "attempts"), (attempt, attemptPointer) => {
      if (!closedObject(attempt, attemptPointer, ATTEMPT_KEYS, ATTEMPT_OPTIONAL_KEYS)) return;
      string(attempt.attemptId, joinPointer(attemptPointer, "attemptId"));
      member(attempt.status, joinPointer(attemptPointer, "status"), BLOCK_STATUSES);
      for (const key of ATTEMPT_OPTIONAL_KEYS) {
        if (Object.hasOwn(attempt, key)) string(attempt[key], joinPointer(attemptPointer, key));
      }
    });
    const evidence = projectEvidence(binding.evidence, joinPointer(pointer, "evidence"));
    if (!evidence.ok) fail(evidence.pointer, evidence.problem);
    checkAttemptHistory(binding, pointer);
  });
  eachEntry(raw.hostBoundByComponentId, "/hostBoundByComponentId", (identity, pointer) => {
    if (!closedObject(identity, pointer, IDENTITY_KEYS)) return;
    for (const key of IDENTITY_KEYS) string(identity[key], joinPointer(pointer, key));
  });
  eachItem(raw.retiredHostBoundIds, "/retiredHostBoundIds", (id, pointer) => string(id, pointer));
  const retired = raw.retiredHostBoundIds;
  if (Array.isArray(retired) && retired.every((id): id is string => typeof id === "string")) {
    retired.forEach((id, index) => {
      if (index > 0 && !(retired[index - 1]! < id)) {
        fail(joinPointer("/retiredHostBoundIds", index), "must be sorted ascending without duplicates");
      }
    });
  }
  eachEntry(raw.statusByComponentId, "/statusByComponentId", (status, pointer) => {
    member(status, pointer, BLOCK_STATUSES);
  });
  if (!isPlainObject(raw.uiInitial)) fail("/uiInitial", "must be an object");

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, record: raw as unknown as HostItemRecord };
}

/**
 * Re-admits a committed surface with every binding as prior state: no resolver runs, no Turn
 * quota is charged, and the text, citation and evidence checks see the same state a renderer
 * reads. Every committed revision (create, edit, retry) must pass it so `restore` accepts it.
 */
function readmitCommittedState(config: HostItemConfig, state: PriorReportSurfaceState) {
  return admitReportSubmission(
    { components: state.components, bindings: {} },
    { ...config, resolver: undefined, prior: state },
  );
}

/**
 * The recorded binding as committed state (its snapshot and evidence replaced by their
 * projections, as create, edit and retry commit them), or the first check it fails.
 */
function admitRecordedBinding(
  config: HostItemConfig,
  name: string,
  binding: ReportBindingRecord,
  owner: HostBoundIdentity | undefined,
):
  | { readonly ok: true; readonly binding: ReportBindingRecord }
  | { readonly ok: false; readonly error: ReportError } {
  const reject = (error: ReportError) => ({ ok: false as const, error });
  const pointer = joinPointer("/bindings", name);
  const snapshot = projectPersisted(binding.snapshotRoot, joinPointer(pointer, "snapshotRoot"));
  if (!snapshot.ok) return reject(unpersistableError("snapshot_invalid", snapshot));
  const evidence = projectEvidence(binding.evidence, joinPointer(pointer, "evidence"));
  if (!evidence.ok) return reject(unpersistableError("schema_invalid", evidence));
  if (binding.digest !== snapshotDigest(snapshot.value)) {
    return reject({
      code: "snapshot_invalid",
      pointer: joinPointer(pointer, "digest"),
      message: `Binding "${name}" digest does not match its recorded snapshotRoot`,
    });
  }
  if (owner && (owner.component !== binding.componentType || owner.catalogId !== binding.catalogId)) {
    return reject({
      code: "schema_invalid",
      pointer: joinPointer(pointer, owner.component !== binding.componentType ? "componentType" : "catalogId"),
      message: `Binding "${name}" type ${binding.catalogId}#${binding.componentType} differs from its owner ${owner.catalogId}#${owner.component}`,
    });
  }
  if (!config.trustedSources?.has(binding.sourceId)) {
    return reject({
      code: "source_untrusted",
      pointer: joinPointer(pointer, "sourceId"),
      message: `Source "${binding.sourceId}" is not in the application's trust policy`,
    });
  }
  const key = snapshotValidatorKey(binding.catalogId, binding.componentType);
  const adapter = config.adapters.get(key);
  if (!adapter) {
    const message = `No domain adapter registered for ${key}`;
    return reject({ code: "snapshot_invalid", pointer, message });
  }
  const valid = adapter.validateSnapshot(snapshot.value);
  if (!valid.ok) {
    return reject({
      code: "snapshot_invalid",
      pointer: joinPointer(pointer, "snapshotRoot"),
      message: valid.error ?? `Recorded snapshot failed closed validation for ${key}`,
    });
  }
  return { ok: true, binding: { ...binding, snapshotRoot: snapshot.value, evidence: evidence.value } };
}

function sameIdentity(a: HostBoundIdentity | undefined, b: HostBoundIdentity): boolean {
  return (
    a !== undefined &&
    a.component === b.component &&
    a.catalogId === b.catalogId &&
    a.bindingName === b.bindingName
  );
}

function getJsonPointerValue(root: unknown, pointer: string): unknown {
  if (pointer === "") return root;
  if (!pointer.startsWith("/")) return undefined;
  let current: unknown = root;
  const segments = pointer.slice(1).split("/").map(unescapePointerToken);
  for (const seg of segments) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(seg)) return undefined;
      current = current[Number(seg)];
    } else if (isPlainObject(current)) {
      if (!Object.hasOwn(current, seg)) return undefined;
      current = current[seg];
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Authoritative in-memory Host item state machine (ADR-068 D2, D3.6, D3.7, D4, D6).
 *
 * Invariants:
 * - Edits and single-block retries share one monotonically increasing `rev`.
 * - Edits require matching `baseRev` (`stale_base_rev` returns `currentRev`).
 * - Rejected edits change no content, bindings, `rev`, or quota.
 * - Untouched bindings preserve their pinned `snapshotRoot`, `digest`, `attempts`, and `evidence`.
 * - Snapshot digests, attempts, and evidence are keyed by `bindingName`.
 * - Reused Host-bound component ids are rejected (`identity_immutable`).
 * - Single-block retry is a Host action that calls no model, opens no Turn, consumes no Turn
 *   quota, coalesces concurrent retries for the same block, and discards results if the block
 *   was deleted or replaced while the retry was in flight (`block_replaced`).
 */
export class HostSurfaceItem {
  readonly #config: HostItemConfig;
  readonly #standardCatalogId: string;

  #rev = 0;
  #editsUsed = 0;
  #turnsOpened = 0;
  #modelCalls = 0;
  #components: ComponentInstance[] = [];
  #bindings = new Map<string, ReportBindingRecord>();
  #hostBoundByComponentId = new Map<string, HostBoundIdentity>();
  #retiredHostBoundIds = new Set<string>();
  #statusByComponentId: Record<string, BlockStatus> = Object.create(null);
  #uiInitial: Record<string, unknown> = {};
  #editInFlight = false;
  readonly #inFlightRetries = new Map<string, Promise<RetryResult>>();

  private constructor(config: HostItemConfig) {
    this.#config = config;
    this.#standardCatalogId = config.standardCatalogId ?? DEFAULT_STANDARD_CATALOG_ID;
  }

  static create(
    config: HostItemConfig,
    submission: unknown,
    options: {
      readonly uiInitial?: Readonly<Record<string, unknown>>;
      readonly turnQuota?: TurnQuotaTracker;
    } = {},
  ): { readonly ok: true; readonly item: HostSurfaceItem } | { readonly ok: false; readonly errors: ReportError[] } {
    const uiInitial = admitUiInitial(options.uiInitial ?? {});
    if (!uiInitial.ok) return { ok: false, errors: [uiInitial.error] };
    const projectedSubmission = projectSubmittedComponents(submission);
    if (!projectedSubmission.ok) return { ok: false, errors: [projectedSubmission.error] };
    const bounded = withCommittedProjection(config);
    const admitted = admitReportSubmission(projectedSubmission.submission, {
      ...bounded,
      turnQuota: options.turnQuota,
      quotaMode: "create",
    });
    if (!admitted.ok) return admitted;
    const empty = emptyAdmittedList(admitted.components);
    if (empty !== null) return { ok: false, errors: [empty] };

    const item = new HostSurfaceItem(bounded);
    item.#rev = 1;
    item.#turnsOpened = 1;
    item.#modelCalls = 1;
    item.#components = cloneJson([...admitted.components]);
    item.#bindings = new Map(
      Array.from(admitted.bindings.entries()).map(([k, v]) => [k, cloneBindingRecord(v)]),
    );
    item.#hostBoundByComponentId = new Map(
      Array.from(admitted.hostBoundByComponentId.entries()).map(([k, v]) => [k, { ...v }]),
    );
    item.#statusByComponentId = copyStatusMap(admitted.statusByComponentId);
    item.#uiInitial = uiInitial.value;

    // Quota is charged ONLY once create commits.
    options.turnQuota?.recordCreate(config.policy.presentation, admitted.newBindingCount);

    return { ok: true, item };
  }

  /**
   * Rebuilds an item from a `record()` (ADR-068 D7). `record` is the app's own storage: the
   * `JSON.parse` output of text that `JSON.stringify(item.record())` wrote. Shapes `JSON.parse`
   * cannot produce (cycles, accessors, symbol keys, array subclasses) are outside the contract;
   * every value it can produce that is not a valid record returns `{ ok: false }`. Fails closed on
   * a record that is not the `recordVersion: 1` shape, belongs to another item config, carries a
   * digest that does not match its `snapshotRoot`, nests deeper than `MAX_PERSISTED_DEPTH`, or
   * holds components that admission rejects today. Re-admission reuses every recorded binding as
   * prior state, so no resolver runs and no Turn quota is charged; `rev`, `editsUsed`,
   * `turnsOpened` and `modelCalls` keep their recorded values.
   */
  static restore(
    config: HostItemConfig,
    record: unknown,
  ): { readonly ok: true; readonly item: HostSurfaceItem } | { readonly ok: false; readonly errors: ReportError[] } {
    const parsed = parseHostItemRecord(record);
    if (!parsed.ok) return parsed;
    const rec = parsed.record;
    const uiInitial = admitUiInitial(rec.uiInitial);
    if (!uiInitial.ok) return { ok: false, errors: [uiInitial.error] };
    for (const [index, component] of rec.components.entries()) {
      const found = projectPersisted(component, joinPointer("/components", index));
      if (!found.ok) return { ok: false, errors: [unpersistableError("schema_invalid", found)] };
    }
    const bounded = withCommittedProjection(config);

    const configErrors: ReportError[] = [];
    const expected = [
      ["itemId", rec.itemId, config.itemId],
      ["presentation", rec.presentation, config.policy.presentation],
      ["defaultCatalogId", rec.defaultCatalogId, config.defaultCatalogId],
    ] as const;
    for (const [key, recorded, configured] of expected) {
      if (recorded !== configured) {
        configErrors.push({
          code: "schema_invalid",
          pointer: `/${key}`,
          message: `Recorded ${key} "${recorded}" does not match the item config ("${configured}")`,
        });
      }
    }
    if (configErrors.length > 0) return { ok: false, errors: configErrors };

    // A component whose catalog the config no longer installs fails as admission reports it,
    // before the binding checks read that catalog's adapters.
    const catalogErrors: ReportError[] = [];
    for (let index = 0; index < rec.components.length; index += 1) {
      const component = rec.components[index] as ComponentInstance;
      const pointer = joinPointer("/components", index);
      const lookup = lookupComponentCatalog(
        component,
        pointer,
        config.catalogs,
        config.defaultCatalogId,
      );
      if (!lookup.ok) catalogErrors.push(lookup.error);
    }
    if (catalogErrors.length > 0) return { ok: false, errors: catalogErrors };

    // Recorded bindings become prior state, which admission never re-resolves; hold each one to
    // the checks a resolved binding passes under the current config before it is reused.
    const ownerByBinding = new Map(
      Object.values(rec.hostBoundByComponentId).map((ident) => [ident.bindingName, ident]),
    );
    const bindingErrors: ReportError[] = [];
    const recordedBindings = new Map<string, ReportBindingRecord>();
    for (const [name, binding] of Object.entries(rec.bindings)) {
      const admittedBinding = admitRecordedBinding(bounded, name, binding, ownerByBinding.get(name));
      if (admittedBinding.ok) recordedBindings.set(name, admittedBinding.binding);
      else bindingErrors.push(admittedBinding.error);
    }
    if (bindingErrors.length > 0) return { ok: false, errors: bindingErrors };

    const recordedIdentities = new Map(Object.entries(rec.hostBoundByComponentId));
    const admitted = readmitCommittedState(bounded, {
      components: rec.components,
      bindings: recordedBindings,
      hostBoundIdentities: recordedIdentities,
      retiredHostBoundIds: new Set(rec.retiredHostBoundIds),
    });
    if (!admitted.ok) return admitted;

    // Admission drops unrecognized components when unknown elements are allowed; restoring would
    // then silently shrink the recorded list, so a recorded component it omits is rejected.
    const admittedIds = new Set(admitted.components.map((component) => component.id));
    for (let index = 0; index < rec.components.length; index += 1) {
      const recorded = rec.components[index] as { readonly id?: unknown };
      if (!admittedIds.has(recorded.id as string)) {
        return {
          ok: false,
          errors: [
            {
              code: "schema_invalid",
              pointer: joinPointer("/components", index),
              message: "Recorded component is not admitted under the current config",
            },
          ],
        };
      }
    }

    // Admission drops unreferenced bindings and re-derives identities and statuses; a record whose
    // stored projections differ from that result is inconsistent and is rejected, not repaired.
    const projectionMismatch = (pointer: string, message: string) => ({
      ok: false as const,
      errors: [{ code: "schema_invalid" as const, pointer, message }],
    });
    if (
      admitted.hostBoundByComponentId.size !== recordedIdentities.size ||
      Array.from(admitted.hostBoundByComponentId).some(
        ([id, ident]) => !sameIdentity(recordedIdentities.get(id), ident),
      )
    ) {
      return projectionMismatch(
        "/hostBoundByComponentId",
        "Recorded Host-bound identities do not match the admitted components",
      );
    }
    if (admitted.bindings.size !== recordedBindings.size) {
      return projectionMismatch("/bindings", "Record holds bindings that no Host-bound component references");
    }
    const recordedStatusIds = Object.keys(rec.statusByComponentId);
    const admittedStatusIds = Object.keys(admitted.statusByComponentId);
    if (
      recordedStatusIds.length !== admittedStatusIds.length ||
      admittedStatusIds.some(
        (id) =>
          !Object.hasOwn(rec.statusByComponentId, id) ||
          rec.statusByComponentId[id] !== admitted.statusByComponentId[id],
      )
    ) {
      return projectionMismatch(
        "/statusByComponentId",
        "Recorded block statuses do not match the recorded binding statuses",
      );
    }

    const item = new HostSurfaceItem(bounded);
    item.#rev = rec.rev;
    item.#editsUsed = rec.editsUsed;
    item.#turnsOpened = rec.turnsOpened;
    item.#modelCalls = rec.modelCalls;
    item.#components = cloneJson([...admitted.components]);
    item.#bindings = new Map(
      Array.from(admitted.bindings.entries()).map(([k, v]) => [k, cloneBindingRecord(v)]),
    );
    item.#hostBoundByComponentId = new Map(
      Array.from(admitted.hostBoundByComponentId.entries()).map(([k, v]) => [k, { ...v }]),
    );
    item.#retiredHostBoundIds = new Set(rec.retiredHostBoundIds);
    item.#statusByComponentId = copyStatusMap(admitted.statusByComponentId);
    item.#uiInitial = uiInitial.value;
    return { ok: true, item };
  }

  /** JSON-serializable committed state; `restore` takes it back after `JSON.stringify` and `JSON.parse`. */
  record(): HostItemRecord {
    const bindings: Record<string, ReportBindingRecord> = Object.create(null);
    for (const [name, rec] of this.#bindings) bindings[name] = rec;
    const hostBoundByComponentId: Record<string, HostBoundIdentity> = Object.create(null);
    for (const [compId, ident] of this.#hostBoundByComponentId) hostBoundByComponentId[compId] = ident;
    return cloneJson({
      recordVersion: 1,
      itemId: this.#config.itemId,
      presentation: this.#config.policy.presentation,
      defaultCatalogId: this.#config.defaultCatalogId,
      rev: this.#rev,
      editsUsed: this.#editsUsed,
      turnsOpened: this.#turnsOpened,
      modelCalls: this.#modelCalls,
      components: this.#components,
      bindings,
      hostBoundByComponentId,
      retiredHostBoundIds: Array.from(this.#retiredHostBoundIds).sort(),
      statusByComponentId: this.#statusByComponentId,
      uiInitial: this.#uiInitial,
    });
  }

  /**
   * Commits the next revision from `submission`. `uiInitial` is the initial reader state (`/ui`) of
   * that revision, admitted as `create` admits it; omitted, the revision starts with none. The
   * previous revision's `uiInitial` never carries over: it described the components being replaced.
   */
  edit(params: {
    readonly baseRev: number;
    readonly submission: unknown;
    readonly uiInitial?: Readonly<Record<string, unknown>>;
    readonly turnQuota?: TurnQuotaTracker;
  }): EditResult {
    if (this.#editInFlight) {
      return {
        ok: false,
        code: "stale_base_rev",
        currentRev: this.#rev,
        errors: [
          {
            code: "stale_base_rev",
            pointer: "/baseRev",
            message: "Reentrant edit call rejected while another edit is in flight",
          },
        ],
      };
    }

    if (params.baseRev !== this.#rev) {
      return {
        ok: false,
        code: "stale_base_rev",
        currentRev: this.#rev,
        errors: [
          {
            code: "stale_base_rev",
            pointer: "/baseRev",
            message: `Stale baseRev ${params.baseRev}; current rev is ${this.#rev}`,
          },
        ],
      };
    }

    const { maxEditsPerItem, maxRevsPerItem } = this.#config.policy.limits;
    if (maxEditsPerItem !== undefined && this.#editsUsed >= maxEditsPerItem) {
      return {
        ok: false,
        code: "quota_exceeded",
        currentRev: this.#rev,
        errors: [
          {
            code: "quota_exceeded",
            pointer: "",
            message: `Item edit quota (${maxEditsPerItem}) exhausted`,
          },
        ],
      };
    }

    if (maxRevsPerItem !== undefined && this.#rev >= maxRevsPerItem) {
      return {
        ok: false,
        code: "quota_exceeded",
        currentRev: this.#rev,
        errors: [
          {
            code: "quota_exceeded",
            pointer: "",
            message: `Item revision quota (${maxRevsPerItem}) exhausted`,
          },
        ],
      };
    }

    if (params.turnQuota) {
      const preQuotaErr = params.turnQuota.checkEdit(this.#config.policy, 0);
      if (preQuotaErr) {
        return {
          ok: false,
          code: preQuotaErr.code,
          currentRev: this.#rev,
          errors: [preQuotaErr],
        };
      }
    }

    const projectedSubmission = projectSubmittedComponents(params.submission);
    if (!projectedSubmission.ok) {
      const error = projectedSubmission.error;
      return { ok: false, code: error.code, currentRev: this.#rev, errors: [error] };
    }
    const uiInitial = admitUiInitial(params.uiInitial ?? {});
    if (!uiInitial.ok) {
      return { ok: false, code: uiInitial.error.code, currentRev: this.#rev, errors: [uiInitial.error] };
    }

    const prior: PriorReportSurfaceState = {
      components: this.#components,
      bindings: this.#bindings,
      hostBoundIdentities: this.#hostBoundByComponentId,
      retiredHostBoundIds: this.#retiredHostBoundIds,
    };

    this.#editInFlight = true;
    let admitted;
    try {
      admitted = admitReportSubmission(projectedSubmission.submission, {
        ...this.#config,
        prior,
        turnQuota: params.turnQuota,
        quotaMode: "edit",
      });
    } finally {
      this.#editInFlight = false;
    }

    if (!admitted.ok) {
      return {
        ok: false,
        code: admitted.errors[0]!.code,
        currentRev: this.#rev,
        errors: admitted.errors,
      };
    }
    const empty = emptyAdmittedList(admitted.components);
    if (empty !== null) return { ok: false, code: empty.code, currentRev: this.#rev, errors: [empty] };

    const nextRetired = new Set(this.#retiredHostBoundIds);
    for (const prevId of this.#hostBoundByComponentId.keys()) {
      if (!admitted.hostBoundByComponentId.has(prevId)) {
        nextRetired.add(prevId);
      }
    }

    this.#components = cloneJson([...admitted.components]);
    this.#bindings = new Map(
      Array.from(admitted.bindings.entries()).map(([k, v]) => [k, cloneBindingRecord(v)]),
    );
    this.#hostBoundByComponentId = new Map(
      Array.from(admitted.hostBoundByComponentId.entries()).map(([k, v]) => [k, { ...v }]),
    );
    this.#retiredHostBoundIds = nextRetired;
    this.#statusByComponentId = copyStatusMap(admitted.statusByComponentId);
    this.#uiInitial = uiInitial.value;
    this.#rev += 1;
    this.#editsUsed += 1;

    // Quota is charged ONLY once the edit commits.
    params.turnQuota?.recordEdit(this.#config.policy.presentation, admitted.newBindingCount);

    return { ok: true, rev: this.#rev, editsUsed: this.#editsUsed };
  }

  /**
   * Pure pre-check answering whether a block is eligible for retry before invoking `rerun`.
   * Returns `null` when eligible, or the blocking `RetryErrorCode`.
   */
  canRetryBlock(componentId: string): RetryErrorCode | null {
    const identity = this.#hostBoundByComponentId.get(componentId);
    if (!identity) return "unknown_block";
    const binding = this.#bindings.get(identity.bindingName);
    if (!binding) return "unknown_block";
    const maxAttempts = this.#config.policy.limits.maxAttemptsPerBlock;
    if (maxAttempts !== undefined && binding.attempts.length >= maxAttempts) {
      return "attempt_limit";
    }
    if (binding.status === "ready") return "block_ready";
    return null;
  }

  /**
   * Host-driven single-block retry (ADR-068 D2, D3.7).
   * Calls no model, opens no Turn, consumes no Turn quota, and coalesces concurrent
   * retries targeting the same block.
   */
  retryBlock(componentId: string, rerun: RerunHandler): Promise<RetryResult> {
    const inFlight = this.#inFlightRetries.get(componentId);
    if (inFlight) return inFlight;

    const task = this.#executeRetryBlock(componentId, rerun).finally(() => {
      if (this.#inFlightRetries.get(componentId) === task) {
        this.#inFlightRetries.delete(componentId);
      }
    });
    this.#inFlightRetries.set(componentId, task);
    return task;
  }

  async #executeRetryBlock(componentId: string, rerun: RerunHandler): Promise<RetryResult> {
    const preCheck = this.canRetryBlock(componentId);
    if (preCheck !== null) {
      return this.#retryFailure(preCheck, componentId);
    }

    const identity = this.#hostBoundByComponentId.get(componentId)!;
    const existingBinding = this.#bindings.get(identity.bindingName)!;
    const attemptId = `a${existingBinding.attempts.length + 1}`;
    const originalIdentity: HostBoundIdentity = { ...identity };

    const rerunResult = await rerun(
      {
        componentId,
        component: originalIdentity.component,
        catalogId: originalIdentity.catalogId,
        bindingName: originalIdentity.bindingName,
      },
      attemptId,
    );
    // Every app callback from here to the commit (adapter, `checkText`, `numberComparator`) runs
    // synchronously; an edit committed by one of them leaves the candidate on a stale revision.
    const resumedRev = this.#rev;

    // Re-check live identity after await: discard if the block was deleted or replaced meanwhile.
    const liveIdentity = this.#hostBoundByComponentId.get(componentId);
    if (
      !liveIdentity ||
      liveIdentity.component !== originalIdentity.component ||
      liveIdentity.catalogId !== originalIdentity.catalogId ||
      liveIdentity.bindingName !== originalIdentity.bindingName
    ) {
      return {
        ok: false,
        code: "block_replaced",
        currentRev: this.#rev,
        message: `Block "${componentId}" was deleted or replaced while retry ${attemptId} was in flight; result discarded`,
      };
    }

    const liveBinding = this.#bindings.get(liveIdentity.bindingName);
    if (!liveBinding) {
      return {
        ok: false,
        code: "block_replaced",
        currentRev: this.#rev,
        message: `Binding "${liveIdentity.bindingName}" disappeared while retry ${attemptId} was in flight`,
      };
    }

    const maxAttempts = this.#config.policy.limits.maxAttemptsPerBlock;
    if (maxAttempts !== undefined && liveBinding.attempts.length >= maxAttempts) {
      return this.#retryFailure("attempt_limit", componentId);
    }
    if (liveBinding.status === "ready") {
      return this.#retryFailure("block_ready", componentId);
    }

    if (rerunResult.kind === "unavailable") {
      return {
        ok: false,
        code: "binding_unavailable",
        currentRev: this.#rev,
        message:
          rerunResult.reason ??
          `Block "${componentId}" binding "${liveIdentity.bindingName}" cannot be fetched again`,
      };
    }

    if (rerunResult.kind === "failed") {
      const updatedBinding: ReportBindingRecord = {
        ...liveBinding,
        status: "failed",
        evidence: [],
        attempts: [
          ...liveBinding.attempts,
          { attemptId, status: "failed", failureCode: rerunResult.failureCode },
        ],
      };
      const rejected = this.#rejectRetryCandidate(updatedBinding, resumedRev);
      if (rejected) return rejected;
      this.#bindings.set(liveIdentity.bindingName, updatedBinding);
      this.#statusByComponentId = withStatusEntry(this.#statusByComponentId, componentId, "failed");
      this.#rev += 1;
      return { ok: true, rev: this.#rev, attemptId, status: "failed" };
    }

    if (!this.#config.trustedSources?.has(rerunResult.sourceId)) {
      return {
        ok: false,
        code: "source_untrusted",
        currentRev: this.#rev,
        message: `Retry source "${rerunResult.sourceId}" is not trusted`,
      };
    }

    const adapterKey = snapshotValidatorKey(liveIdentity.catalogId, liveIdentity.component);
    const adapter = this.#config.adapters.get(adapterKey);
    if (!adapter) {
      return {
        ok: false,
        code: "snapshot_invalid",
        currentRev: this.#rev,
        message: `No snapshot validator registered for ${adapterKey}`,
      };
    }

    const admittedSnapshot = admitSnapshotValue(
      (raw) => adapter.validateSnapshot(raw),
      rerunResult.snapshotRoot,
      projectSnapshotRoot,
    );
    if (!admittedSnapshot.ok) {
      return this.#staleRetry(resumedRev, liveIdentity.bindingName) ?? {
        ok: false,
        code: "snapshot_invalid",
        currentRev: this.#rev,
        message: admittedSnapshot.error ?? "Retry snapshot failed closed validation",
      };
    }

    const snapshot = admittedSnapshot.value;
    const nextStatus = adapter.deriveStatus(snapshot, {
      componentId,
      bindingName: liveIdentity.bindingName,
    });
    const nextDigest = snapshotDigest(snapshot);
    const rows = nextStatus === "ready" ? adapter.extractEvidence(snapshot) : [];
    const extracted = projectEvidence(rows, "");
    if (!extracted.ok) {
      return this.#staleRetry(resumedRev, liveIdentity.bindingName) ?? {
        ok: false,
        code: "snapshot_invalid",
        currentRev: this.#rev,
        message: `Retry evidence at ${extracted.pointer || "/"} ${extracted.problem}`,
      };
    }
    const nextEvidence = extracted.value;

    const updatedBinding: ReportBindingRecord = {
      ...liveBinding,
      sourceId: rerunResult.sourceId,
      snapshotRoot: snapshot,
      digest: nextDigest,
      status: nextStatus,
      evidence: nextEvidence,
      attempts: [...liveBinding.attempts, { attemptId, status: nextStatus, digest: nextDigest }],
    };
    const rejected = this.#rejectRetryCandidate(updatedBinding, resumedRev);
    if (rejected) return rejected;

    this.#bindings.set(liveIdentity.bindingName, updatedBinding);
    this.#statusByComponentId = withStatusEntry(
      this.#statusByComponentId,
      componentId,
      nextStatus,
    );
    this.#rev += 1;

    return { ok: true, rev: this.#rev, attemptId, status: nextStatus };
  }

  /**
   * Returns the retry failure when the candidate revision fails re-admission, or when an app
   * callback committed an edit after the rerun resumed at `resumedRev`; commits nothing.
   */
  #rejectRetryCandidate(candidate: ReportBindingRecord, resumedRev: number): RetryResult | null {
    const bindings = new Map(this.#bindings);
    bindings.set(candidate.bindingName, candidate);
    const admitted = readmitCommittedState(this.#config, {
      components: this.#components,
      bindings,
      hostBoundIdentities: this.#hostBoundByComponentId,
      retiredHostBoundIds: this.#retiredHostBoundIds,
    });
    const stale = this.#staleRetry(resumedRev, candidate.bindingName);
    if (stale) return stale;
    if (admitted.ok) return null;
    const first = admitted.errors[0]!;
    return {
      ok: false,
      code: first.code,
      currentRev: this.#rev,
      message: `Retry ${candidate.bindingName} rejected at ${first.pointer || "/"}: ${first.message}`,
    };
  }

  /**
   * `block_replaced` when an app callback (adapter, `checkText`, `numberComparator`) committed an
   * edit after the rerun resumed at `resumedRev`. Every retry exit after such a callback asks this
   * first, so a stale candidate never reports its own failure instead.
   */
  #staleRetry(resumedRev: number, bindingName: string): RetryResult | null {
    if (this.#rev === resumedRev) return null;
    return {
      ok: false,
      code: "block_replaced",
      currentRev: this.#rev,
      message:
        `Retry ${bindingName} discarded: an edit committed rev ${this.#rev} after the rerun resumed at rev ${resumedRev}`,
    };
  }

  #retryFailure(code: RetryErrorCode, componentId: string): RetryResult {
    const maxAttempts = this.#config.policy.limits.maxAttemptsPerBlock;
    const message =
      code === "unknown_block"
        ? `No Host-bound block "${componentId}" exists on item "${this.#config.itemId}"`
        : code === "attempt_limit"
          ? `Block "${componentId}" reached attempt limit (${String(maxAttempts)})`
          : code === "block_ready"
            ? `Block "${componentId}" is already ready and does not need retry`
            : `Retry rejected (${code}) for block "${componentId}"`;
    return { ok: false, code, currentRev: this.#rev, message };
  }

  /**
   * Projects the current committed revision for a renderer's declared `supportedCatalogIds`
   * (ADR-068 D2 & D4).
   */
  readForRenderer(supportedCatalogIds: ReadonlySet<string>): RendererReadEnvelope {
    const roles = resolveReportRoleSets(this.#config.policy.reportRoles);
    return projectSurfaceForRenderer(
      {
        itemId: this.#config.itemId,
        rev: this.#rev,
        defaultCatalogId: this.#config.defaultCatalogId,
        standardCatalogId: this.#standardCatalogId,
        components: this.#components,
        bindings: this.#bindings,
        hostBoundByComponentId: this.#hostBoundByComponentId,
        statusByComponentId: this.#statusByComponentId,
        uiInitial: this.#uiInitial,
        catalogs: this.#config.catalogs,
        layoutComponents: roles.layout,
      },
      supportedCatalogIds,
    );
  }

  /**
   * Builds a compact summary envelope for transcript/list projections (ADR-068 D2).
   * `asOf` is derived solely from each ready block's D3.1 `asOf` JSON Pointer (earliest value).
   */
  summaryEnvelope(): SurfaceSummaryEnvelope {
    const mountedIds = collectMountedComponentIds(
      this.#components,
      this.#config.catalogs,
      this.#config.defaultCatalogId,
    );
    let blockCount = 0;
    let readyBlockCount = 0;
    const asOfValues: string[] = [];

    for (const [compId, ident] of this.#hostBoundByComponentId.entries()) {
      if (!mountedIds.has(compId)) continue;
      blockCount += 1;
      const rec = this.#bindings.get(ident.bindingName);
      if (rec?.status === "ready") {
        readyBlockCount += 1;
        const def = this.#config.catalogs.get(ident.catalogId)?.components.get(ident.component);
        const asOfPtr = def?.hostBound?.asOf;
        if (asOfPtr !== undefined) {
          const val = getJsonPointerValue(rec.snapshotRoot, asOfPtr);
          if (typeof val === "string" && val.length > 0 && val.length <= 64) {
            asOfValues.push(val);
          }
        }
      }
    }

    asOfValues.sort();
    const digest = snapshotDigest({
      rev: this.#rev,
      components: this.#components,
      bindings: Array.from(this.#bindings.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, rec]) => ({ name, digest: rec.digest, status: rec.status })),
    });

    return {
      itemId: this.#config.itemId,
      presentation: this.#config.policy.presentation,
      rev: this.#rev,
      digest,
      blockCount,
      readyBlockCount,
      degradedBlockCount: blockCount - readyBlockCount,
      asOf: asOfValues[0] ?? null,
    };
  }
}
