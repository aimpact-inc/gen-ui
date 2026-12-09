import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAllUpstreams, REPO_ROOT } from "../setup-upstream.mjs";
import { runS0HostSuite } from "./s0-host-suite.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const runtime = typeof globalThis.Bun !== "undefined" ? `bun@${globalThis.Bun.version}` : `node@${process.version}`;

const upstreams = ensureAllUpstreams();
const loadJson = (path) => JSON.parse(readFileSync(path, "utf8"));

const standardCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/standard/catalog.json"));
const finUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"));
const baziUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"));
const paipanGolden = loadJson(
  resolve(upstreams.bazi, "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json"),
);

const report = await runS0HostSuite(runtime, {
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection: paipanGolden.cases[0].selections[0].selection,
});

for (const item of report.results) {
  const mark = item.passed ? "PASS" : "FAIL";
  console.log(`[${runtime}] ${mark} ${item.name}${item.error ? ` :: ${item.error}` : ""}`);
}
console.log(`[${runtime}] Summary: ${report.passed} passed, ${report.failed} failed`);
console.log(`[${runtime}] ParityFingerprint: ${report.parityFingerprint}`);

if (report.failed > 0) {
  process.exit(1);
}
