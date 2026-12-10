import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";

/**
 * Upstream v1.0 suites owned by the Host admission / validation harness (S1b-1,
 * aimpact-inc/gen-ui#5, `conformance/validation/**`).
 *
 * Until S1b-1 adds their executed results to this record, every v1.0 validation-category
 * case is listed here as `pending` — NEVER as `skipped` in allowed_skips.yaml or in
 * the JSONL manifest.
 */
const PRIMARY_VALIDATION_SUITES = new Set([
  "core/validator_v1_0.yaml",
  "core/message_processor_v1_0.yaml",
  "core/common_types.yaml",
]);

const PRE_V1_SUITES = new Set([
  "core/validator_v0_8.yaml",
  "core/validator_v0_9.yaml",
  "core/message_processor_v0_8.yaml",
  "core/message_processor_v0_9.yaml",
]);

const VALIDATION_ACTIONS = new Set(["validate", "validate_common_type"]);

function isV1OrVersionless(tc) {
  return tc.protocolVersion === undefined || tc.protocolVersion === null || String(tc.protocolVersion) === "1.0";
}

/**
 * Deterministically enumerates all v1.0 validation-category cases from the pinned
 * upstream a2ui@5086aa3 core corpus as `pending` (not `skipped`).
 */
export function collectPendingValidationCases(a2uiRoot) {
  const coreDir = resolve(a2uiRoot, "conformance/core");
  const files = readdirSync(coreDir)
    .filter((f) => f.endsWith(".yaml"))
    .sort();

  const suites = [];
  let totalCases = 0;

  for (const file of files) {
    const suite = `core/${file}`;
    if (suite === "core/adapter_conformance.yaml" || suite === "core/accessibility.yaml") continue;
    if (PRE_V1_SUITES.has(suite)) continue;

    const parsed = YAML.parse(readFileSync(resolve(coreDir, file), "utf8"));
    if (!Array.isArray(parsed)) continue;

    const pendingCases = [];
    for (const tc of parsed) {
      if (!tc || typeof tc !== "object" || typeof tc.name !== "string") continue;
      if (!isV1OrVersionless(tc)) continue;

      const isPrimaryMessageProcessor = suite === "core/message_processor_v1_0.yaml";
      const isValidationAction = VALIDATION_ACTIONS.has(String(tc.action ?? ""));
      if (!isPrimaryMessageProcessor && !isValidationAction) continue;

      pendingCases.push({
        case: tc.name,
        action: String(tc.action ?? ""),
        protocolVersion: tc.protocolVersion === undefined || tc.protocolVersion === null ? null : String(tc.protocolVersion),
        status: "pending",
      });
    }

    if (pendingCases.length === 0) continue;
    totalCases += pendingCases.length;
    suites.push({
      suite,
      tier: PRIMARY_VALIDATION_SUITES.has(suite) ? "host-admission-primary" : "core-validate-action",
      status: "pending",
      owner: "conformance/validation/** (S1b-1, aimpact-inc/gen-ui#5)",
      caseCount: pendingCases.length,
      cases: pendingCases,
    });
  }

  return {
    status: "pending",
    notSkippedReason:
      "Validation-category cases run through the Host entry harness (`conformance/validation/**`, S1b-1 / aimpact-inc/gen-ui#5). They are listed as pending, never skipped, and excluded from executed conformance claims until S1b-1 lands.",
    totalCases,
    suiteCount: suites.length,
    suites,
  };
}
