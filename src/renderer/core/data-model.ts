import { isPlainObject, type DataModel, type EventSubscription } from "./types.ts";

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const ARRAY_INDEX_RE = /^(0|[1-9][0-9]*)$/;
const INVALID_TILDE_RE = /~(?![01])/;

export class DataModelError extends Error {
  readonly code: string;

  constructor(message: string, code = "DATA_ERROR") {
    super(message);
    this.name = "DataModelError";
    this.code = code;
  }
}

export function escapePointerSegment(segment: string | number): string {
  return String(segment).replaceAll("~", "~0").replaceAll("/", "~1");
}

export function joinPointer(base: string, segment: string | number): string {
  const escaped = escapePointerSegment(segment);
  const norm = normalizePath(base);
  return norm === "/" ? `/${escaped}` : `${norm}/${escaped}`;
}

export function normalizePath(path: string): string {
  if (path === "" || path === "/") return "/";
  let norm = path.startsWith("/") ? path : `/${path}`;
  if (norm.length > 1 && norm.endsWith("/")) norm = norm.slice(0, -1);
  return norm;
}

/** Resolves an absolute, relative, empty (`""`), or dot (`.`) A2UI path against `contextPath`. */
export function resolveDataPath(path: string, contextPath = "/"): string {
  if (path === "" || path === ".") return normalizePath(contextPath);
  if (path.startsWith("/")) return normalizePath(path);
  const base = normalizePath(contextPath);
  const rel = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return base === "/" ? `/${rel}` : `${base}/${rel}`;
}

/** Parses an RFC 6901 JSON Pointer into decoded segments, rejecting invalid escapes and prototype segments. */
export function parsePointer(path: string): string[] {
  const norm = normalizePath(path);
  if (norm === "/") return [];
  const rawSegments = norm.slice(1).split("/");
  const segments = new Array<string>(rawSegments.length);
  for (let i = 0; i < rawSegments.length; i += 1) {
    const raw = rawSegments[i]!;
    if (INVALID_TILDE_RE.test(raw)) {
      throw new DataModelError(`Invalid JSON Pointer escape in path '${path}'`);
    }
    const decoded = raw.includes("~")
      ? raw.replace(/~([01])/g, (_, digit: string) => (digit === "1" ? "/" : "~"))
      : raw;
    if (FORBIDDEN_SEGMENTS.has(decoded)) {
      throw new DataModelError(`Forbidden path segment '${decoded}' in path '${path}'`);
    }
    segments[i] = decoded;
  }
  return segments;
}

interface PathSubscriber {
  readonly path: string;
  readonly listener: (value: unknown) => void;
  lastValue: unknown;
}

/**
 * Reactive A2UI v1.0 data model with RFC 6901 JSON Pointer resolution, copy-on-write updates,
 * auto-vivification, `null` key deletion (preserving array slots), and path-scoped subscriptions.
 */
export class SurfaceDataModel implements DataModel {
  #root: Record<string, unknown>;
  readonly #subscribers = new Set<PathSubscriber>();
  readonly #onMutate: (() => void) | undefined;

  constructor(initial?: Readonly<Record<string, unknown>>, onMutate?: () => void) {
    this.#root = initial && isPlainObject(initial) ? { ...initial } : {};
    this.#onMutate = onMutate;
  }

  get(path: string): unknown {
    const segments = parsePointer(path);
    if (segments.length === 0) return this.#root;
    let cur: unknown = this.#root;
    for (let i = 0; i < segments.length; i += 1) {
      if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
      const seg = segments[i]!;
      if (Array.isArray(cur)) {
        if (!ARRAY_INDEX_RE.test(seg)) return undefined;
        const idx = Number(seg);
        if (idx >= cur.length) return undefined;
        cur = cur[idx];
      } else {
        const obj = cur as Record<string, unknown>;
        if (!Object.hasOwn(obj, seg)) return undefined;
        cur = obj[seg];
      }
    }
    return cur;
  }

  set(path: string, value: unknown, preserveNull = false): DataModel {
    const segments = parsePointer(path);
    const writtenPath = normalizePath(path);

    if (segments.length === 0) {
      if (value === null || value === undefined) {
        this.#root = {};
      } else if (isPlainObject(value)) {
        this.#root = { ...value };
      } else {
        throw new DataModelError(`Cannot set root path '/' to non-object value`);
      }
      this.#onMutate?.();
      this.#notify(writtenPath);
      return this;
    }

    const oldValue = this.get(writtenPath);
    const deleting = (value === null && !preserveNull) || value === undefined;

    // Copy-on-write along the modified path so caller snapshots stay untouched without deep-cloning untouched branches.
    const nextRoot: Record<string, unknown> = { ...this.#root };
    let parent: Record<string, unknown> | unknown[] = nextRoot;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const nextSeg = segments[i + 1]!;
      let existing: unknown;
      let key: string | number;

      if (Array.isArray(parent)) {
        if (!ARRAY_INDEX_RE.test(seg)) {
          throw new DataModelError(`Cannot set path '${path}': non-numeric segment '${seg}' on array`);
        }
        key = Number(seg);
        existing = parent[key];
      } else {
        key = seg;
        existing = Object.hasOwn(parent, seg) ? parent[seg] : undefined;
      }

      let nextContainer: Record<string, unknown> | unknown[];
      if (existing === undefined) {
        if (deleting) return this;
        nextContainer = ARRAY_INDEX_RE.test(nextSeg) ? [] : {};
      } else if (Array.isArray(existing)) {
        nextContainer = existing.slice();
      } else if (isPlainObject(existing)) {
        nextContainer = { ...existing };
      } else {
        throw new DataModelError(`Cannot set path '${path}' through primitive value at segment '${seg}'`);
      }

      if (Array.isArray(parent)) parent[key as number] = nextContainer;
      else parent[key as string] = nextContainer;
      parent = nextContainer;
    }

    const lastSeg = segments[segments.length - 1]!;
    if (Array.isArray(parent)) {
      if (!ARRAY_INDEX_RE.test(lastSeg)) {
        throw new DataModelError(`Cannot set path '${path}': non-numeric segment '${lastSeg}' on array`);
      }
      const idx = Number(lastSeg);
      if (value === undefined) delete parent[idx];
      else parent[idx] = value;
    } else if (deleting) {
      if (!Object.hasOwn(parent, lastSeg)) return this;
      delete parent[lastSeg];
    } else {
      parent[lastSeg] = value;
    }

    this.#root = nextRoot;

    const newValue = this.get(writtenPath);
    const unchangedPrimitive =
      Object.is(oldValue, newValue) && (newValue === null || typeof newValue !== "object");
    if (!unchangedPrimitive) {
      this.#onMutate?.();
      this.#notify(writtenPath);
    }
    return this;
  }

  subscribe(path: string, listener: (value: unknown) => void): EventSubscription {
    const normalized = normalizePath(path);
    const entry: PathSubscriber = {
      path: normalized,
      listener,
      lastValue: this.get(normalized),
    };
    this.#subscribers.add(entry);
    return { unsubscribe: () => this.#subscribers.delete(entry) };
  }

  dispose(): void {
    this.#subscribers.clear();
  }

  #notify(writtenPath: string): void {
    if (this.#subscribers.size === 0) return;
    for (const sub of Array.from(this.#subscribers)) {
      if (!pathsOverlap(sub.path, writtenPath)) continue;
      const next = this.get(sub.path);
      const samePrimitive =
        Object.is(sub.lastValue, next) && (next === null || typeof next !== "object");
      sub.lastValue = next;
      if (!samePrimitive) sub.listener(next);
    }
  }
}

function pathsOverlap(a: string, b: string): boolean {
  if (a === "/" || b === "/" || a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
