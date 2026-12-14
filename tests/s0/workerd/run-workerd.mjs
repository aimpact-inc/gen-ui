import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import esbuild from "esbuild";
import { ensureAllUpstreams, REPO_ROOT } from "../setup-upstream.mjs";
import { runS0HostSuite } from "../host/s0-host-suite.ts";

const upstreams = ensureAllUpstreams();
const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const standardCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/standard/catalog.json"));
const finUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"));
const baziUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"));
const paipanGolden = loadJson(
  resolve(upstreams.bazi, "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json"),
);

// Build a single zero-dep ESM bundle for workerd, asserting NO node:*, nsh, or DOM imports exist.
const outDir = resolve(REPO_ROOT, "node_modules/.gen-ui-workerd-tmp");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const entrySource = `
import standardCatalog from "./standard-catalog.json";
import finUiCatalog from "./fin-ui-catalog.json";
import baziUiCatalog from "./bazi-ui-catalog.json";
import baziSelection from "./bazi-selection.json";
import { runS0HostSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/s0/host/s0-host-suite.ts"))};

export default {
  async test() {
    let fnBlocked = false;
    let evalBlocked = false;
    try { new Function("return 1")(); } catch { fnBlocked = true; }
    try { (0, eval)("1 + 1"); } catch { evalBlocked = true; }
    if (!fnBlocked || !evalBlocked) {
      throw new Error("workerd runtime did not block dynamic code generation");
    }

    const report = await runS0HostSuite("workerd", {
      standardCatalog,
      finUiCatalog,
      baziUiCatalog,
      baziSelection,
    });
    for (const r of report.results) {
      console.log("[workerd]", r.passed ? "PASS" : "FAIL", r.name, r.error ?? "");
    }
    console.log("WORKERD_PARITY:" + report.parityFingerprint);
    if (report.failed > 0) {
      throw new Error("workerd S0 host suite had " + report.failed + " failures");
    }
  }
};
`;

writeFileSync(resolve(outDir, "standard-catalog.json"), JSON.stringify(standardCatalog));
writeFileSync(resolve(outDir, "fin-ui-catalog.json"), JSON.stringify(finUiCatalog));
writeFileSync(resolve(outDir, "bazi-ui-catalog.json"), JSON.stringify(baziUiCatalog));
writeFileSync(resolve(outDir, "bazi-selection.json"), JSON.stringify(paipanGolden.cases[0].selections[0].selection));
writeFileSync(resolve(outDir, "entry.ts"), entrySource);

const wasmSrcPath = resolve(REPO_ROOT, "packages/host/wasm/gen_ui_wasm_bg.wasm");
if (!existsSync(wasmSrcPath)) {
  throw new Error("Missing packages/host/wasm/gen_ui_wasm_bg.wasm; run `npm run build:host:wasm` first");
}
copyFileSync(wasmSrcPath, resolve(outDir, "gen_ui_wasm_bg.wasm"));

const built = await esbuild.build({
  entryPoints: [resolve(outDir, "entry.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: resolve(outDir, "worker.mjs"),
  metafile: true,
  plugins: [
    {
      name: "gen-ui-workerd-host-resolve",
      setup(build) {
        build.onResolve({ filter: /packages\/host\/src\/index\.ts$/ }, () => ({
          path: resolve(REPO_ROOT, "packages/host/src/workerd.ts"),
        }));
        build.onResolve({ filter: /gen_ui_wasm_bg\.wasm$/ }, () => ({
          path: "./gen_ui_wasm_bg.wasm",
          external: true,
        }));
      },
    },
  ],
});

// Verify bundle imports zero node:*, nsh, or DOM modules.
for (const inputPath of Object.keys(built.metafile.inputs)) {
  if (inputPath.includes("node_modules/@a2ui") || inputPath.includes("nsh") || inputPath.includes("packages/host/src/index.ts")) {
    throw new Error(`workerd host bundle unexpectedly pulled forbidden module: ${inputPath}`);
  }
}
const workerCode = readFileSync(resolve(outDir, "worker.mjs"), "utf8");
if (/\bfrom\s+["']node:/.test(workerCode) || /\brequire\s*\(\s*["']node:/.test(workerCode)) {
  throw new Error("workerd host bundle contains a Node builtin import");
}

// Execute inside real workerd with NO nodejs_compat and NO runtime code generation.
const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "gen-ui-s0-workerd", worker = .s0Worker),
  ],
);

const s0Worker :Workerd.Worker = (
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

// Verify exact cross-runtime parity against Node!
const nodeReport = await runS0HostSuite(`node@${process.version}`, {
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection: paipanGolden.cases[0].selections[0].selection,
});
const parityMatch = output.match(/^WORKERD_PARITY:(.*)$/m);
if (!parityMatch) {
  throw new Error("Missing WORKERD_PARITY output from workerd run");
}
if (parityMatch[1] !== nodeReport.parityFingerprint) {
  throw new Error(
    `Cross-runtime parity mismatch between workerd and Node!\nworkerd: ${parityMatch[1]}\nnode:    ${nodeReport.parityFingerprint}`,
  );
}
console.log("[workerd] Cross-runtime parity with Node verified:", nodeReport.passed, "cases passed, 0 failed");
