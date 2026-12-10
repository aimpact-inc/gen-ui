import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { ensureAllUpstreams, REPO_ROOT } from "../../s0/setup-upstream.mjs";
import { runNumberComparatorGoldenSuite } from "./number-comparator-golden.ts";
import { runReportSuite } from "./report-suite.ts";

const runtime =
  typeof globalThis.Bun !== "undefined"
    ? `bun@${globalThis.Bun.version}`
    : `node@${process.version}`;

const upstreams = ensureAllUpstreams();
const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const standardCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/standard/catalog.json"));
const finUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"));
const baziUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"));
const paipanGolden = loadJson(
  resolve(upstreams.bazi, "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json"),
);

// Verify .github/workflows/release.yml parses and carries required provenance & owner-publish safeguards.
function verifyReleaseWorkflow() {
  const raw = readFileSync(resolve(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  const doc = YAML.parse(raw);
  if (!doc?.on?.workflow_dispatch) {
    throw new Error("release.yml must trigger via owner-invoked workflow_dispatch");
  }
  if (doc.on.push || doc.on.pull_request) {
    throw new Error("release.yml must not auto-publish on push or pull_request");
  }
  if (doc?.permissions?.["id-token"] !== "write") {
    throw new Error("release.yml must grant permissions.id-token: write for npm provenance");
  }
  if (!raw.includes("npm publish --provenance")) {
    throw new Error("release.yml must publish with --provenance");
  }
  if (!raw.includes("npm view") || !raw.includes("npm audit signatures")) {
    throw new Error("release.yml must verify published version and provenance via npm view and npm audit signatures");
  }
  if (!raw.includes("package.json")) {
    throw new Error("release.yml must read the npm package name and version from package.json");
  }
}

verifyReleaseWorkflow();

const numberReport = runNumberComparatorGoldenSuite();
const reportReport = await runReportSuite(runtime, {
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection: paipanGolden.cases[0].selections[0].selection,
});

for (const item of [...numberReport.results, ...reportReport.results]) {
  if (!item.passed) {
    console.log(`[${runtime}] FAIL ${item.name} :: ${item.error}`);
  }
}

console.log(
  `[${runtime}] Number Comparator Golden (ported from byok-sdk + generic isolation): ${numberReport.passed} passed, ${numberReport.failed} failed`,
);
console.log(
  `[${runtime}] Host Report / Presentation / Upgrade Suite: ${reportReport.passed} passed, ${reportReport.failed} failed`,
);
console.log(`[${runtime}] Release workflow YAML + provenance checks: passed`);
for (const note of reportReport.pending) {
  console.log(`[${runtime}] PENDING: ${note}`);
}
console.log(
  `[${runtime}] ParityFingerprint: ${numberReport.parityFingerprint}||${reportReport.parityFingerprint}`,
);

if (numberReport.failed > 0 || reportReport.failed > 0) {
  process.exit(1);
}
