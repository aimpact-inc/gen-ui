// D3.1 catalog registration checks for the gen-ui catalog test kit (docs/authoring.md).
// Delegates directly to the public Host registration authority (`packages/host/src/index.ts`),
// backed by `crates/gen-ui-host` + `crates/gen-ui-wasm` (zero NSH/DOM/`@a2ui/web_core` imports).

import {
  registerCatalog,
  type AdmissionErrorCode,
  type RegisterCatalogOptions,
  type RegisteredCatalog,
} from "../packages/host/src/index.ts";

export interface RegistrationFinding {
  readonly check: "registration";
  readonly code: AdmissionErrorCode;
  readonly pointer: string;
  readonly message: string;
}

/**
 * Runs strict A2UI v1.0 catalog validation, supported JSON Schema subset checks, closed
 * `com_aimpact_genui` declaration checks (`schemas/com_aimpact_genui.json`), D3.1 Host-bound
 * prop constraints, `textFormat` prop checks, and D3.4 data-model writer rejection.
 * Returns an empty list when the catalog passes registration.
 */
export function checkCatalogRegistration(
  catalog: unknown,
  options?: RegisterCatalogOptions,
): RegistrationFinding[] {
  const res = registerCatalog(catalog, options);
  if (res.ok) return [];
  return res.errors.map((err) => ({
    check: "registration",
    code: err.code,
    pointer: err.pointer,
    message: err.message,
  }));
}

/**
 * Asserts a catalog passes `checkCatalogRegistration` and returns the `RegisteredCatalog`,
 * throwing a formatted summary of all findings on failure.
 */
export function assertCatalogRegistration(
  catalog: unknown,
  options?: RegisterCatalogOptions,
): RegisteredCatalog {
  const res = registerCatalog(catalog, options);
  if (res.ok) return res.catalog;
  const detail = res.errors
    .map((e) => `${e.code} at "${e.pointer}": ${e.message}`)
    .join("; ");
  throw new Error(`Catalog registration failed: ${detail}`);
}
