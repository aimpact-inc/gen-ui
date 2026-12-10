import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { ensureAllUpstreams, REPO_ROOT } from "../../s0/setup-upstream.mjs";
import { runNumberComparatorGoldenSuite } from "./number-comparator-golden.ts";
import { runReportSuite } from "./report-suite.ts";
import { runS0HostSuite } from "./s0-report-gates.ts";

const runtime =
  typeof globalThis.Bun !== "undefined"
    ? `bun@${globalThis.Bun.version}`
    : `node@${process.version}`;

const upstreams = ensureAllUpstreams();
const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const standardCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/standard/catalog.json"));
const publishedStandardCatalog = loadJson(resolve(REPO_ROOT, "catalogs/standard/catalog.json"));
const finUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"));
const baziUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"));
const paipanGolden = loadJson(
  resolve(upstreams.bazi, "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json"),
);
const baziSelection = paipanGolden.cases[0].selections[0].selection;

// Verify .github/workflows/release.yml parses and carries required @aimpact-inc/gen-ui-host
// manifest generation, provenance, and owner-publish safeguards.
function verifyReleaseWorkflow() {
  const raw = readFileSync(resolve(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  const doc = YAML.parse(raw);
  if (!doc?.on?.workflow_dispatch) {
    throw new Error("release.yml must trigger via owner-invoked workflow_dispatch");
  }
  if (doc.on.push || doc.on.pull_request) {
    throw new Error("release.yml must not auto-publish on push or pull_request");
  }
  if (doc?.on?.workflow_dispatch?.inputs?.package_name?.default !== "@aimpact-inc/gen-ui-host") {
    throw new Error('release.yml package_name default must be "@aimpact-inc/gen-ui-host"');
  }
  if (doc?.on?.workflow_dispatch?.inputs?.dry_run?.default !== true) {
    throw new Error("release.yml dry_run default must be true");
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
  if (!raw.includes("dist/gen-ui-host") || !raw.includes("git+https://github.com/aimpact-inc/gen-ui.git")) {
    throw new Error("release.yml must generate the standalone dist/gen-ui-host manifest with repository.url for provenance");
  }

  // Root package.json must remain private and unchanged (separate UI-free @aimpact-inc/gen-ui-host package).
  const rootPkg = loadJson(resolve(REPO_ROOT, "package.json"));
  if (rootPkg.private !== true) {
    throw new Error("root package.json must remain private: true");
  }
}

verifyReleaseWorkflow();

const numberReport = runNumberComparatorGoldenSuite();
const reportReport = await runReportSuite(runtime, {
  standardCatalog,
  publishedStandardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection,
});
const s0Report = await runS0HostSuite(runtime, {
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection,
});

for (const item of [...numberReport.results, ...reportReport.results, ...s0Report.results]) {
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
console.log(
  `[${runtime}] Moved S0 Report / Upgrade Gates: ${s0Report.passed} passed, ${s0Report.failed} failed`,
);
console.log(`[${runtime}] Release workflow YAML + @aimpact-inc/gen-ui-host provenance checks: passed`);
console.log(
  `[${runtime}] ParityFingerprint: ${numberReport.parityFingerprint}||${reportReport.parityFingerprint}||${s0Report.parityFingerprint}`,
);

if (numberReport.failed > 0 || reportReport.failed > 0 || s0Report.failed > 0) {
  process.exit(1);
}
