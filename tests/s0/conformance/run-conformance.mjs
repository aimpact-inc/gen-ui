import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { ensureAllUpstreams, REPO_ROOT } from "../setup-upstream.mjs";
import { STRICT_WIRE_EXCLUDED_CASES } from "../../../spike/renderer/conformance-adapter.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const upstreams = ensureAllUpstreams();
const a2uiRoot = upstreams.a2ui;
const conformanceRoot = resolve(a2uiRoot, "conformance");
const basicCatalogDoc = JSON.parse(
  readFileSync(resolve(a2uiRoot, "catalogs/basic/v1/catalog.json"), "utf8"),
);

const allAdapterCases = YAML.parse(
  readFileSync(resolve(conformanceRoot, "core/adapter_conformance.yaml"), "utf8"),
);
const allAccessibilityCases = YAML.parse(
  readFileSync(resolve(conformanceRoot, "core/accessibility.yaml"), "utf8"),
);

const activeAdapterCases = [];
const activeAccessibilityCases = [];
const skippedReports = [];
let legacyBareAccessibilityMessages = [];

for (const tc of allAdapterCases) {
  const key = `core/adapter_conformance.yaml#${tc.name}`;
  const skipReason = STRICT_WIRE_EXCLUDED_CASES[key];
  if (skipReason) {
    skippedReports.push({
      harness: "gen-ui-nsh",
      suite: "core/adapter_conformance.yaml",
      case: tc.name,
      status: "skipped",
      reason: skipReason,
      assertions: [],
      unsupportedChecks: [],
    });
  } else {
    activeAdapterCases.push(tc);
  }
}

for (const tc of allAccessibilityCases) {
  const key = `core/accessibility.yaml#${tc.name}`;
  const skipReason = STRICT_WIRE_EXCLUDED_CASES[key];
  if (skipReason) {
    if (tc.name === "test_accessibility_v1_0_legacy_bare_accessibility_dual_read" && Array.isArray(tc.messages)) {
      legacyBareAccessibilityMessages = tc.messages;
    }
    skippedReports.push({
      harness: "gen-ui-nsh",
      suite: "core/accessibility.yaml",
      case: tc.name,
      status: "skipped",
      reason: skipReason,
      assertions: [],
      unsupportedChecks: [],
    });
  } else {
    activeAccessibilityCases.push(tc);
  }
}

const manifestDir = resolve(REPO_ROOT, "node_modules/.gen-ui-conformance-manifest");
rmSync(manifestDir, { recursive: true, force: true });
mkdirSync(manifestDir, { recursive: true });

const casesInputPath = resolve(manifestDir, "cases-input.json");
const manifestPath = resolve(manifestDir, `gen-ui-nsh-${process.pid}.jsonl`);
const caseReportPath = resolve(manifestDir, "case-report.json");
const matrixPath = resolve(manifestDir, "matrix.md");

writeFileSync(
  casesInputPath,
  JSON.stringify({
    basicCatalogDoc,
    adapterCases: activeAdapterCases,
    accessibilityCases: activeAccessibilityCases,
    legacyBareAccessibilityMessages,
  }),
  "utf8",
);

const nshBin = process.env.NSH_BIN || "nsh";
const nshResult = spawnSync(nshBin, ["test", "conformance.test.tsx"], {
  cwd: HERE,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});

if (nshResult.error) {
  console.error(`[conformance] Failed to spawn NSH runner (${nshBin}): ${nshResult.error.message}`);
  process.exit(1);
}

const executedReports = [];
for (const line of `${nshResult.stdout ?? ""}\n${nshResult.stderr ?? ""}`.split(/\r?\n/)) {
  if (line.startsWith("CONFORMANCE_CASE_JSON:")) {
    executedReports.push(JSON.parse(line.slice("CONFORMANCE_CASE_JSON:".length)));
  } else if (line.trim().length > 0) {
    process.stdout.write(`${line}\n`);
  }
}

const allReports = [...executedReports, ...skippedReports];
writeFileSync(caseReportPath, JSON.stringify(allReports, null, 2) + "\n", "utf8");

// Emit strict upstream executed-case manifest JSONL (additionalProperties: false).
const manifestRecords = allReports.map((r) => ({
  harness: r.harness,
  suite: r.suite,
  case: r.case,
  status: r.status,
  ...(r.reason ? { reason: r.reason } : {}),
}));
writeFileSync(
  manifestPath,
  manifestRecords.map((r) => JSON.stringify(r)).join("\n") + "\n",
  "utf8",
);

// Report assertion results and unsupported checks per case (never collapsed to a total count).
let failedCases = 0;
for (const r of allReports) {
  if (r.status === "failed") failedCases += 1;
  const assertionSummary =
    r.assertions.length > 0
      ? r.assertions.map((a) => `${a.kind}:${a.status}${a.detail ? `(${a.detail})` : ""}`).join(", ")
      : r.status === "skipped"
        ? `skipped(${r.reason})`
        : "none";
  const unsupportedSummary =
    r.unsupportedChecks.length > 0
      ? r.unsupportedChecks.map((u) => `step[${u.step}].${u.kind}[${u.rules.join(",")}]`).join("; ")
      : "none";
  console.log(
    `[conformance] ${r.status.toUpperCase()} ${r.suite}#${r.case} | assertions: ${assertionSummary} | unsupported: ${unsupportedSummary}`,
  );
}
console.log(`[conformance] Detailed per-case report written to ${caseReportPath}`);

if (nshResult.status !== 0 || failedCases > 0) {
  process.exit(nshResult.status || 1);
}

// Verify executed-case manifest directly via upstream a2ui-project/a2ui@5086aa3 check_executed_cases.py.
// Propagate the pinned checker's exact exit status with no retry or fallback.
const checkerScript = resolve(conformanceRoot, "scripts/check_executed_cases.py");
const allowedSkipsPath = resolve(REPO_ROOT, "tests/s0/conformance/allowed_skips.yaml");
const checkerArgs = [
  checkerScript,
  "--conformance-root",
  conformanceRoot,
  "--manifest-dir",
  manifestDir,
  "--harness",
  "gen-ui-nsh",
  "--corpus",
  "adapter",
  "--only",
  "core/adapter_conformance.yaml",
  "--only",
  "core/accessibility.yaml",
  "--allowed-skips",
  allowedSkipsPath,
  "--matrix-out",
  matrixPath,
];

const pythonBin = process.env.GEN_UI_CONFORMANCE_PYTHON || "python3";
const checkResult = spawnSync(pythonBin, checkerArgs, {
  encoding: "utf8",
});
if (checkResult.stdout) process.stdout.write(checkResult.stdout);
if (checkResult.stderr) process.stderr.write(checkResult.stderr);
if (checkResult.error) {
  console.error(`[conformance] Failed to invoke Python checker (${pythonBin}): ${checkResult.error.message}`);
  process.exit(1);
}
if (checkResult.status !== 0) {
  process.exit(checkResult.status ?? 1);
}
process.stdout.write(readFileSync(matrixPath, "utf8"));
