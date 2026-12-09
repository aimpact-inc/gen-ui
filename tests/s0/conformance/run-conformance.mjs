import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { ensureAllUpstreams, REPO_ROOT } from "../setup-upstream.mjs";
import { NshAdapterConformanceSession } from "../../../spike/renderer/conformance-adapter.ts";

const upstreams = ensureAllUpstreams();
const a2uiRoot = upstreams.a2ui;
const conformanceRoot = resolve(a2uiRoot, "conformance");
const basicCatalogDoc = JSON.parse(
  readFileSync(resolve(a2uiRoot, "catalogs/basic/v1/catalog.json"), "utf8"),
);

const adapterCases = YAML.parse(
  readFileSync(resolve(conformanceRoot, "core/adapter_conformance.yaml"), "utf8"),
);
const accessibilityCases = YAML.parse(
  readFileSync(resolve(conformanceRoot, "core/accessibility.yaml"), "utf8"),
);

const manifestDir = resolve(REPO_ROOT, "node_modules/.gen-ui-conformance-manifest");
rmSync(manifestDir, { recursive: true, force: true });
mkdirSync(manifestDir, { recursive: true });
const manifestPath = resolve(manifestDir, `gen-ui-nsh-${process.pid}.jsonl`);
const matrixPath = resolve(manifestDir, "matrix.md");

const records = [];
const unsupportedAxeRecords = [];
let failures = 0;

for (const tc of adapterCases) {
  const session = new NshAdapterConformanceSession(basicCatalogDoc, tc.catalogs ?? [], {
    strictMode: tc.strictMode,
  });
  try {
    await session.runAdapterCase(tc);
    records.push({
      harness: "gen-ui-nsh",
      suite: "core/adapter_conformance.yaml",
      case: tc.name,
      status: "passed",
    });
    console.log(`[conformance] PASS core/adapter_conformance.yaml#${tc.name}`);
  } catch (err) {
    failures += 1;
    const msg = err instanceof Error ? err.message : String(err);
    records.push({
      harness: "gen-ui-nsh",
      suite: "core/adapter_conformance.yaml",
      case: tc.name,
      status: "failed",
    });
    console.error(`[conformance] FAIL core/adapter_conformance.yaml#${tc.name} :: ${msg}`);
  }
}

for (const tc of accessibilityCases) {
  const session = new NshAdapterConformanceSession(basicCatalogDoc);
  try {
    await session.runAccessibilityCase(tc);
    unsupportedAxeRecords.push(...session.unsupportedChecks);
    records.push({
      harness: "gen-ui-nsh",
      suite: "core/accessibility.yaml",
      case: tc.name,
      status: "passed",
    });
    console.log(`[conformance] PASS core/accessibility.yaml#${tc.name}`);
  } catch (err) {
    failures += 1;
    const msg = err instanceof Error ? err.message : String(err);
    records.push({
      harness: "gen-ui-nsh",
      suite: "core/accessibility.yaml",
      case: tc.name,
      status: "failed",
    });
    console.error(`[conformance] FAIL core/accessibility.yaml#${tc.name} :: ${msg}`);
  }
}

writeFileSync(manifestPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
console.log(
  `[conformance] Recorded ${records.length} executed cases (${unsupportedAxeRecords.length} DOM-only axeCore checks logged unsupported per ADR-068 D4)`,
);

if (failures > 0) {
  process.exit(1);
}

// Verify executed-case manifest using upstream a2ui-project/a2ui@5086aa3 check_executed_cases.py (ADR-068 D4).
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

function runPythonChecker() {
  // Use python3 directly when pyyaml+jsonschema are installed (e.g. CI), else uv --project conformance.
  try {
    execFileSync("python3", ["-c", "import yaml, jsonschema"], { stdio: "ignore" });
    return execFileSync("python3", checkerArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return execFileSync("uv", ["run", "--project", conformanceRoot, "python", ...checkerArgs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
}

const checkOutput = runPythonChecker();
process.stdout.write(checkOutput);
process.stdout.write(readFileSync(matrixPath, "utf8"));
