import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { validateValueAgainstSchema } from "../../src/host/index.ts";
import {
  runUpstreamConformanceSuite,
  VALIDATION_CONFORMANCE_HARNESS,
} from "../../tests/host/admission/upstream-conformance.ts";
import { ensureUpstream, REPO_ROOT } from "../../tests/s0/setup-upstream.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const a2uiRoot = ensureUpstream("a2ui");
const conformanceRoot = resolve(a2uiRoot, "conformance");

const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const loadYaml = (p) => YAML.parse(readFileSync(p, "utf8"));

const commonTypesCases = loadYaml(resolve(conformanceRoot, "core/common_types.yaml"));
const validatorCases = loadYaml(resolve(conformanceRoot, "core/validator_v1_0.yaml"));
const messageProcessorCases = loadYaml(resolve(conformanceRoot, "core/message_processor_v1_0.yaml"));

const catalogsByRelPath = {
  "catalogs/basic/v1/catalog.json": loadJson(resolve(a2uiRoot, "catalogs/basic/v1/catalog.json")),
};
for (const tc of [...validatorCases, ...messageProcessorCases]) {
  for (const rel of tc.catalogPaths ?? []) {
    if (!catalogsByRelPath[rel]) {
      const candidate = resolve(a2uiRoot, rel);
      if (existsSync(candidate)) {
        catalogsByRelPath[rel] = loadJson(candidate);
      }
    }
  }
}

const runtimeLabel = typeof Bun !== "undefined" ? `bun@${Bun.version}` : `node@${process.version}`;
const report = runUpstreamConformanceSuite(runtimeLabel, {
  commonTypesCases,
  validatorCases,
  messageProcessorCases,
  catalogsByRelPath,
});

for (const r of report.results) {
  if (!r.passed) {
    console.error(`[validation-conformance] FAIL ${r.name} :: ${r.error}`);
  }
}

const manifestSchema = loadJson(resolve(conformanceRoot, "executed_case_manifest.schema.json"));
for (const rec of report.manifestRecords) {
  const schemaErrs = validateValueAgainstSchema(rec, manifestSchema);
  if (schemaErrs.length > 0) {
    throw new Error(
      `[validation-conformance] Emitted manifest record failed executed_case_manifest.schema.json: ` +
        `${JSON.stringify(rec)} -> ${JSON.stringify(schemaErrs)}`,
    );
  }
}

const manifestDir = resolve(REPO_ROOT, "node_modules/.gen-ui-validation-conformance-manifest");
rmSync(manifestDir, { recursive: true, force: true });
mkdirSync(manifestDir, { recursive: true });

const manifestPath = resolve(manifestDir, `${VALIDATION_CONFORMANCE_HARNESS}-${process.pid}.jsonl`);
const caseReportPath = resolve(manifestDir, "case-report.json");
const matrixPath = resolve(manifestDir, "matrix.md");

writeFileSync(
  manifestPath,
  report.manifestRecords.map((r) => JSON.stringify(r)).join("\n") + "\n",
  "utf8",
);
writeFileSync(caseReportPath, JSON.stringify(report.manifestRecords, null, 2) + "\n", "utf8");

const passedCount = report.manifestRecords.filter((r) => r.status === "passed").length;
const skippedCount = report.manifestRecords.filter((r) => r.status === "skipped").length;
const failedCount = report.manifestRecords.filter((r) => r.status === "failed").length;
console.log(
  `[validation-conformance] ${runtimeLabel}: ${passedCount} passed, ${skippedCount} skipped, ${failedCount} failed (manifest verified against executed_case_manifest.schema.json)`,
);

if (report.failed > 0 || failedCount > 0) {
  process.exit(1);
}

if (process.env.GEN_UI_SKIP_PYTHON_CHECKER === "1") {
  console.log("[validation-conformance] Skipped Python check_executed_cases.py (GEN_UI_SKIP_PYTHON_CHECKER=1)");
  process.exit(0);
}

// Verify executed-case manifest directly via upstream a2ui-project/a2ui@5086aa3 check_executed_cases.py.
// Propagate the pinned checker's exact exit status with no retry or fallback.
const checkerScript = resolve(conformanceRoot, "scripts/check_executed_cases.py");
const allowedSkipsPath = resolve(HERE, "allowed_skips.yaml");
const checkerArgs = [
  checkerScript,
  "--conformance-root",
  conformanceRoot,
  "--manifest-dir",
  manifestDir,
  "--harness",
  VALIDATION_CONFORMANCE_HARNESS,
  "--corpus",
  "core",
  "--only",
  "core/common_types.yaml",
  "--only",
  "core/validator_v1_0.yaml",
  "--only",
  "core/message_processor_v1_0.yaml",
  "--allowed-skips",
  allowedSkipsPath,
  "--matrix-out",
  matrixPath,
];

const pythonBin = process.env.GEN_UI_CONFORMANCE_PYTHON || "python3";
const checkResult = spawnSync(pythonBin, checkerArgs, { encoding: "utf8" });
if (checkResult.stdout) process.stdout.write(checkResult.stdout);
if (checkResult.stderr) process.stderr.write(checkResult.stderr);
if (checkResult.error) {
  console.error(
    `[validation-conformance] Failed to invoke Python checker (${pythonBin}): ${checkResult.error.message}`,
  );
  process.exit(1);
}
if (checkResult.status !== 0) {
  process.exit(checkResult.status ?? 1);
}
process.stdout.write(readFileSync(matrixPath, "utf8"));
