import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
console.log(
  `[${runtime}] ParityFingerprint: ${numberReport.parityFingerprint}||${reportReport.parityFingerprint}||${s0Report.parityFingerprint}`,
);

if (numberReport.failed > 0 || reportReport.failed > 0 || s0Report.failed > 0) {
  process.exit(1);
}
