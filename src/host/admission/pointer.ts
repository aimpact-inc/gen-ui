import { isPlainObject } from "./types.ts";

/** Global maximum JSON and component nesting depth enforced by A2UI v1.0. */
export const MAX_GLOBAL_DEPTH = 50;

/** Strict non-empty RFC 6901 JSON Pointer (leading `/`, valid `~0` / `~1` escapes). */
const STRICT_NON_EMPTY_POINTER_RE = /^(\/([^~/]|~[01])*)+$/;

/** RFC 6901 JSON Pointer plus A2UI relative data-binding paths (for template contexts). */
const RELAXED_DATA_PATH_RE =
  /^(?:(?:\/(?:[^~/]|~[01])*)*|(?:[^~/]|~[01])+(?:\/(?:[^~/]|~[01])*)*)$/;

export function escapePointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function unescapePointerToken(token: string): string {
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

export function joinPointer(base: string, token: string | number): string {
  return `${base}/${escapePointerToken(String(token))}`;
}

export function isStrictJsonPointer(
  path: string,
  options: { readonly allowEmpty?: boolean } = {},
): boolean {
  if (path === "") return options.allowEmpty ?? false;
  return STRICT_NON_EMPTY_POINTER_RE.test(path);
}

export function isRelaxedDataPath(path: string): boolean {
  return RELAXED_DATA_PATH_RE.test(path);
}

export interface DepthOrPathViolation {
  readonly code: "schema_invalid";
  readonly category: "RecursionError" | "ValidationError";
  readonly pointer: string;
  readonly message: string;
}

/**
 * Checks global JSON nesting depth (`<= MAX_GLOBAL_DEPTH`) and validates `@path` / template `path`
 * RFC 6901 escape sequences in a single iterative/bounded walk with zero codegen.
 */
export function validatePayloadDepthAndPaths(
  value: unknown,
  startDepth = 0,
  basePointer = "",
  checkBindingPaths = true,
): DepthOrPathViolation | null {
  if (startDepth > MAX_GLOBAL_DEPTH) {
    return {
      code: "schema_invalid",
      category: "RecursionError",
      pointer: basePointer,
      message: `Global recursion limit exceeded: Depth > ${MAX_GLOBAL_DEPTH}`,
    };
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = validatePayloadDepthAndPaths(
        value[i],
        startDepth + 1,
        joinPointer(basePointer, i),
        checkBindingPaths,
      );
      if (hit !== null) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    if (checkBindingPaths) {
      for (const pathKey of ["@path", "path"] as const) {
        const raw = value[pathKey];
        if (typeof raw === "string" && !isRelaxedDataPath(raw)) {
          return {
            code: "schema_invalid",
            category: "ValidationError",
            pointer: joinPointer(basePointer, pathKey),
            message: `Invalid path syntax: '${raw}'`,
          };
        }
      }
    }
    for (const [k, child] of Object.entries(value)) {
      const hit = validatePayloadDepthAndPaths(
        child,
        startDepth + 1,
        joinPointer(basePointer, k),
        checkBindingPaths,
      );
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** Deterministic canonical JSON serializer (key-sorted, pure JS, identical across runtimes). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Deterministic FNV-1a 64-bit hex digest over canonical JSON (no Node crypto required). */
export function snapshotDigest(value: unknown): string {
  const input = canonicalJson(value);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}
