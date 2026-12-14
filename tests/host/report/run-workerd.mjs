import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import esbuild from "esbuild";
import { ensureAllUpstreams, REPO_ROOT } from "../../s0/setup-upstream.mjs";
import { runNumberComparatorGoldenSuite } from "./number-comparator-golden.ts";
import { runReportSuite } from "./report-suite.ts";
import { runS0HostSuite } from "./s0-report-gates.ts";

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

const outDir = resolve(REPO_ROOT, "node_modules/.gen-ui-host-report-workerd-tmp");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// 1. Verify the public UI-free Host workerd entry (`packages/host/src/workerd.ts`) has ZERO
//    node_modules/*, node:*, @a2ui/web_core, zod, lit, nsh, spike/, src/renderer/, or DOM deps.
const wasmSrcPath = resolve(REPO_ROOT, "packages/host/wasm/gen_ui_wasm_bg.wasm");
if (!existsSync(wasmSrcPath)) {
  throw new Error("Missing packages/host/wasm/gen_ui_wasm_bg.wasm; run `npm run build:host:wasm` first");
}
copyFileSync(wasmSrcPath, resolve(outDir, "gen_ui_wasm_bg.wasm"));

const wasmExternalPlugin = {
  name: "gen-ui-wasm-external",
  setup(build) {
    build.onResolve({ filter: /gen_ui_wasm_bg\.wasm$/ }, () => ({
      path: "./gen_ui_wasm_bg.wasm",
      external: true,
    }));
  },
};

const hostEntryOutPath = resolve(outDir, "host-report-entry.mjs");
const hostEntryBuild = await esbuild.build({
  entryPoints: [resolve(REPO_ROOT, "packages/host/src/workerd.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: hostEntryOutPath,
  metafile: true,
  plugins: [wasmExternalPlugin],
});

for (const inputPath of Object.keys(hostEntryBuild.metafile.inputs)) {
  if (
    inputPath.includes("node_modules/") ||
    inputPath.includes("nsh") ||
    inputPath.includes("spike/") ||
    inputPath.includes("src/renderer/") ||
    inputPath.includes("packages/host/src/index.ts")
  ) {
    throw new Error(`Bundled Host report entry pulled forbidden dependency: ${inputPath}`);
  }
}

const hostEntryCode = readFileSync(hostEntryOutPath, "utf8");
for (const forbidden of [
  /\bfrom\s+["']node:/,
  /\brequire\s*\(\s*["']node:/,
  /\bnew\s+Function\b/,
  /\beval\s*\(/,
  /\bdocument\./,
  /\bwindow\./,
]) {
  if (forbidden.test(hostEntryCode)) {
    throw new Error(`Bundled Host report entry matched forbidden pattern ${forbidden}`);
  }
}
console.log(
  `[workerd] Bundled Host entry verified zero external/Node/NSH/DOM deps (${Buffer.byteLength(hostEntryCode, "utf8")} bytes JS + ${readFileSync(wasmSrcPath).byteLength} bytes WASM)`,
);

// 2. Build and run the full report + golden comparator + moved S0 gate suite inside real workerd
//    (NO nodejs_compat, NO dynamic code generation).
writeFileSync(
  resolve(outDir, "fixtures.json"),
  JSON.stringify({
    standardCatalog,
    publishedStandardCatalog,
    finUiCatalog,
    baziUiCatalog,
    baziSelection,
  }),
);

const workerEntrySource = `
import fixtures from "./fixtures.json";
import * as hostEntry from "./host-report-entry.mjs";
import { runNumberComparatorGoldenSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/host/report/number-comparator-golden.ts"))};
import { runReportSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/host/report/report-suite.ts"))};
import { runS0HostSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/host/report/s0-report-gates.ts"))};

export default {
  async test() {
    let fnBlocked = false;
    let evalBlocked = false;
    try { new Function("return 1")(); } catch { fnBlocked = true; }
    try { (0, eval)("1 + 1"); } catch { evalBlocked = true; }
    if (!fnBlocked || !evalBlocked) {
      throw new Error("workerd runtime did not block dynamic code generation");
    }

    for (const fnName of [
      "registerCatalog",
      "admitModelSubmission",
      "HostlessAdmission",
      "classifyComponentKind",
      "createPresentationPolicy",
      "createNumberComparator",
      "admitReportSubmission",
      "HostSurfaceItem",
      "projectSurfaceForRenderer",
    ]) {
      if (typeof hostEntry[fnName] !== "function") {
        throw new Error("Bundled host-report-entry.mjs missing expected export: " + fnName);
      }
    }

    const numberReport = runNumberComparatorGoldenSuite();
    const reportReport = await runReportSuite("workerd", fixtures);
    const s0Report = await runS0HostSuite("workerd", {
      standardCatalog: fixtures.standardCatalog,
      finUiCatalog: fixtures.finUiCatalog,
      baziUiCatalog: fixtures.baziUiCatalog,
      baziSelection: fixtures.baziSelection,
    });

    for (const r of [...numberReport.results, ...reportReport.results, ...s0Report.results]) {
      if (!r.passed) {
        console.log("[workerd] FAIL", r.name, r.error ?? "");
      }
    }
    console.log("[workerd] Number Comparator Golden:", numberReport.passed, "passed,", numberReport.failed, "failed");
    console.log("[workerd] Host Report Suite:", reportReport.passed, "passed,", reportReport.failed, "failed");
    console.log("[workerd] Moved S0 Report Gates:", s0Report.passed, "passed,", s0Report.failed, "failed");
    console.log(
      "WORKERD_REPORT_PARITY:" +
        numberReport.parityFingerprint +
        "||" +
        reportReport.parityFingerprint +
        "||" +
        s0Report.parityFingerprint,
    );

    if (numberReport.failed > 0 || reportReport.failed > 0 || s0Report.failed > 0) {
      throw new Error(
        "workerd host report suite had " +
          (numberReport.failed + reportReport.failed + s0Report.failed) +
          " failures",
      );
    }
  }
};
`;

writeFileSync(resolve(outDir, "entry.ts"), workerEntrySource);

const testWorkerBuild = await esbuild.build({
  entryPoints: [resolve(outDir, "entry.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: resolve(outDir, "worker.mjs"),
  metafile: true,
  plugins: [
    wasmExternalPlugin,
    {
      name: "redirect-host-to-workerd-bundle",
      setup(build) {
        build.onResolve({ filter: /packages\/host\/src\/index\.ts$/ }, () => ({
          path: hostEntryOutPath,
        }));
      },
    },
  ],
});

for (const inputPath of Object.keys(testWorkerBuild.metafile.inputs)) {
  if (
    inputPath.includes("node_modules/@a2ui") ||
    inputPath.includes("nsh") ||
    inputPath.includes("spike/") ||
    inputPath.includes("packages/host/src/index.ts")
  ) {
    throw new Error(`workerd report test bundle pulled forbidden module: ${inputPath}`);
  }
}

const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "gen-ui-host-report-workerd", worker = .reportWorker),
  ],
);

const reportWorker :Workerd.Worker = (
  modules = [
    (name = "worker.mjs", esModule = embed "worker.mjs"),
    (name = "gen_ui_wasm_bg.wasm", wasm = embed "gen_ui_wasm_bg.wasm"),
  ],
  compatibilityDate = "2026-01-01",
);
`;
writeFileSync(resolve(outDir, "workerd.capnp"), capnp);

const workerdBin = resolve(REPO_ROOT, "node_modules/.bin/workerd");
const output = execFileSync(workerdBin, ["test", resolve(outDir, "workerd.capnp")], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
process.stdout.write(output);

// 3. Verify bit-for-bit cross-runtime parity against Node!
const nodeNumber = runNumberComparatorGoldenSuite();
const nodeReport = await runReportSuite(`node@${process.version}`, {
  standardCatalog,
  publishedStandardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection,
});
const nodeS0 = await runS0HostSuite(`node@${process.version}`, {
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection,
});
const nodeParity = `${nodeNumber.parityFingerprint}||${nodeReport.parityFingerprint}||${nodeS0.parityFingerprint}`;

const parityMatch = output.match(/^WORKERD_REPORT_PARITY:(.*)$/m);
if (!parityMatch) {
  throw new Error("Missing WORKERD_REPORT_PARITY output from workerd run");
}
if (parityMatch[1] !== nodeParity) {
  throw new Error(
    `Cross-runtime parity mismatch between workerd and Node!\nworkerd: ${parityMatch[1]}\nnode:    ${nodeParity}`,
  );
}
console.log(
  `[workerd] Cross-runtime parity with Node verified: ${nodeNumber.passed + nodeReport.passed + nodeS0.passed} cases passed, 0 failed`,
);
