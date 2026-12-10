import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { ensureAllUpstreams, REPO_ROOT } from "../../s0/setup-upstream.mjs";
import { runAdmissionSuite } from "./admission-suite.ts";
import { runUpstreamConformanceSuite } from "./upstream-conformance.ts";
import { runDifferentialWebCoreSuite } from "./differential-webcore.ts";
import { runHostlessAndTestkitSuite } from "./hostless-and-testkit.ts";
import { runHostlessSurfaceRuntimeSuite } from "./hostless-runtime.ts";

const runtime =
  typeof globalThis.Bun !== "undefined"
    ? `bun@${globalThis.Bun.version}`
    : `node@${process.version}`;

const upstreams = ensureAllUpstreams();
const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const loadYaml = (p) => YAML.parse(readFileSync(p, "utf8"));

const comAimpactGenuiSchema = loadJson(resolve(REPO_ROOT, "schemas/com_aimpact_genui.json"));
const standardCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/standard/catalog.json"));
const publishedStandardCatalog = loadJson(resolve(REPO_ROOT, "catalogs/standard/catalog.json"));
const testkitValidCatalog = loadJson(resolve(REPO_ROOT, "testkit/fixtures/valid.catalog.json"));
const finUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"));
const baziUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"));
const basicCatalog = loadJson(resolve(upstreams.a2ui, "catalogs/basic/v1/catalog.json"));
const paipanGolden = loadJson(
  resolve(upstreams.bazi, "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json"),
);

const commonTypesCases = loadYaml(resolve(upstreams.a2ui, "conformance/core/common_types.yaml"));
const validatorCases = loadYaml(resolve(upstreams.a2ui, "conformance/core/validator_v1_0.yaml"));
const messageProcessorCases = loadYaml(
  resolve(upstreams.a2ui, "conformance/core/message_processor_v1_0.yaml"),
);

// Collect every catalogPaths entry referenced across the upstream YAML suites.
const catalogsByRelPath = {
  "catalogs/basic/v1/catalog.json": basicCatalog,
};
for (const tc of [...validatorCases, ...messageProcessorCases]) {
  for (const relPath of tc.catalogPaths ?? []) {
    const absPath = resolve(upstreams.a2ui, relPath);
    if (!catalogsByRelPath[relPath] && existsSync(absPath)) {
      catalogsByRelPath[relPath] = loadJson(absPath);
    }
  }
}

const admissionReport = await runAdmissionSuite(runtime, {
  comAimpactGenuiSchema,
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  basicCatalog,
  baziSelection: paipanGolden.cases[0].selections[0].selection,
});

const conformanceReport = runUpstreamConformanceSuite(runtime, {
  commonTypesCases,
  validatorCases,
  messageProcessorCases,
  catalogsByRelPath,
});

const differentialReport = runDifferentialWebCoreSuite(runtime, {
  basicCatalog,
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
});

const hostlessTestkitReport = runHostlessAndTestkitSuite(runtime, {
  basicCatalog,
  standardCatalog: publishedStandardCatalog,
  finUiCatalog,
  baziUiCatalog,
  testkitValidCatalog,
});

const hostlessRuntimeReport = runHostlessSurfaceRuntimeSuite(runtime, {
  basicCatalog,
  standardCatalog: publishedStandardCatalog,
});

const allReports = [
  admissionReport,
  conformanceReport,
  differentialReport,
  hostlessTestkitReport,
  hostlessRuntimeReport,
];
let totalPassed = 0;
let totalFailed = 0;

for (const rep of allReports) {
  totalPassed += rep.passed;
  totalFailed += rep.failed;
  for (const item of rep.results) {
    if (!item.passed) {
      console.log(`[${runtime}] FAIL ${item.name} :: ${item.error}`);
    }
  }
}

console.log(
  `[${runtime}] Admission: ${admissionReport.passed} passed, ${admissionReport.failed} failed`,
);
console.log(
  `[${runtime}] Upstream Conformance (common_types + validator_v1_0 + message_processor_v1_0): ${conformanceReport.passed} passed, ${conformanceReport.failed} failed`,
);
console.log(
  `[${runtime}] Differential vs @a2ui/web_core@0.17.0: ${differentialReport.passed} passed, ${differentialReport.failed} failed`,
);
console.log(
  `[${runtime}] Hostless + Registration Testkit (UI-free): ${hostlessTestkitReport.passed} passed, ${hostlessTestkitReport.failed} failed`,
);
console.log(
  `[${runtime}] Hostless + SurfaceRuntime Integration: ${hostlessRuntimeReport.passed} passed, ${hostlessRuntimeReport.failed} failed`,
);
console.log(`[${runtime}] Total: ${totalPassed} passed, ${totalFailed} failed`);
console.log(
  `[${runtime}] ParityFingerprint: ${admissionReport.parityFingerprint}||${conformanceReport.parityFingerprint}||${hostlessTestkitReport.parityFingerprint}`,
);

if (totalFailed > 0) {
  process.exit(1);
}
