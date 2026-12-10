/**
 * UAX #31 Unicode identifier pattern matching A2UI v1.0 `common_types.json`
 * (`XID_Start` plus `_`, followed by `XID_Continue*`).
 */
const UAX31_IDENTIFIER_RE = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;

export function isValidUax31Identifier(name: string, allowLeadingAt = false): boolean {
  if (typeof name !== "string" || name.length === 0) return false;
  const candidate = allowLeadingAt && name.startsWith("@") ? name.slice(1) : name;
  return candidate.length > 0 && UAX31_IDENTIFIER_RE.test(candidate);
}
