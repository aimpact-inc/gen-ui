import { isValidUax31Identifier } from "../../host/admission/uax31.ts";
import { isPlainObject, type A2uiMetadata } from "./types.ts";

/** An A2UI v1.0 metadata envelope: only `extensions`, keyed by UAX #31 identifiers. */
export function isValidMetadataEnvelope(value: unknown): value is A2uiMetadata {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "extensions") return false;
  }
  const extensions = value.extensions;
  if (extensions === undefined) return true;
  if (!isPlainObject(extensions)) return false;
  return Object.keys(extensions).every((key) => isValidUax31Identifier(key));
}

/** A deep-frozen copy of a valid envelope; an envelope without extensions is stored as no metadata. */
export function freezeMetadata(metadata: A2uiMetadata | undefined): A2uiMetadata | undefined {
  if (!metadata?.extensions || Object.keys(metadata.extensions).length === 0) return undefined;
  return cloneFrozen(metadata) as A2uiMetadata;
}

function cloneFrozen(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(cloneFrozen));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) Object.defineProperty(out, key, { value: cloneFrozen(entry), enumerable: true });
  }
  return Object.freeze(out);
}
