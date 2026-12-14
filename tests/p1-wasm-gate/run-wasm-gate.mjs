#!/usr/bin/env node
/**
 * P1 WASM Gate (`aimpact-inc/gen-ui#63`):
 * 1. Audits `cargo tree -p gen-ui-core` (forbids `nsh_*`, `regex` / `regex-automata`, `schemars`, JS/DOM).
 * 2. Builds `crates/gen-ui-wasm` (`wasm32-unknown-unknown`, `--profile wasm-release`) bundling the REAL
 *    `catalogs/standard/catalog.json`, runs `wasm-bindgen --target web`, and runs `wasm-opt -Oz` if installed.
 * 3. Measures uncompressed, gzip, and brotli sizes of the standalone Worker bundle (`worker.mjs` + `.wasm`).
 * 4. Executes the full workload (real standard catalog + 100% of P0 vectors + interactive form + 200-component
 *    large surface benchmark) across Node, Bun, and real Cloudflare `workerd` (NO `nodejs_compat`, NO eval/Function).
 * 5. Verifies bit-for-bit cross-runtime parity across Node === Bun === workerd.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const OUT_DIR = resolve(REPO_ROOT, "node_modules/.gen-ui-p1-wasm-gate-tmp");

function findBin(name, fallbacks = []) {
  const pathEnv = process.env.PATH ?? "";
  const dirs = [...pathEnv.split(":"), "/opt/homebrew/bin", `${process.env.HOME}/.cargo/bin`, ...fallbacks];
  for (const d of dirs) {
    if (!d) continue;
    const candidate = resolve(d, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function brotliSize(buf) {
  return brotliCompressSync(buf, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  }).byteLength;
}

function gzipSize(buf) {
  return gzipSync(buf, { level: 9 }).byteLength;
}

// 1. Dependency audit on `gen-ui-core` (negative CI guard).
const cargoTree = execFileSync("cargo", ["tree", "-p", "gen-ui-core"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
});
for (const forbidden of [
  /\bnsh[_-]/,
  /\bregex\s+v/,
  /\bregex-automata\b/,
  /\bschemars\b/,
  /\bwasm-bindgen\b/,
  /\bweb-sys\b/,
  /\bjs-sys\b/,
]) {
  if (forbidden.test(cargoTree)) {
    throw new Error(`Forbidden dependency detected in gen-ui-core cargo tree matching ${forbidden}:\n${cargoTree}`);
  }
}
console.log("[p1-wasm-gate] cargo tree -p gen-ui-core audit PASSED (zero nsh_*, regex, schemars, JS/DOM)");

// 2. Build `gen-ui-wasm` for `wasm32-unknown-unknown` using `--profile wasm-release`.
const buildOut = execFileSync(
  "cargo",
  [
    "build",
    "--target",
    "wasm32-unknown-unknown",
    "--profile",
    "wasm-release",
    "-p",
    "gen-ui-wasm",
    "--message-format=json",
  ],
  { cwd: REPO_ROOT, encoding: "utf8" },
);

let wasmArtifactPath = null;
for (const line of buildOut.split(/\r?\n/)) {
  if (!line.startsWith("{")) continue;
  const msg = JSON.parse(line);
  if (msg.reason === "compiler-artifact" && msg.target?.name === "gen_ui_wasm") {
    for (const f of msg.filenames ?? []) {
      if (f.endsWith(".wasm")) wasmArtifactPath = f;
    }
  }
}
if (!wasmArtifactPath || !existsSync(wasmArtifactPath)) {
  throw new Error("Could not locate compiled gen_ui_wasm.wasm artifact");
}

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });
const pkgDir = resolve(OUT_DIR, "pkg");

const wasmBindgenBin = findBin("wasm-bindgen");
if (!wasmBindgenBin) {
  throw new Error("wasm-bindgen CLI not found on PATH (install wasm-bindgen-cli 0.2.130)");
}

execFileSync(
  wasmBindgenBin,
  ["--target", "web", "--out-dir", pkgDir, wasmArtifactPath],
  { cwd: REPO_ROOT, stdio: "inherit" },
);

const wasmPath = resolve(pkgDir, "gen_ui_wasm_bg.wasm");
const jsGluePath = resolve(pkgDir, "gen_ui_wasm.js");

const rawWasmBytes = readFileSync(wasmPath);
const wasmOptBin = findBin("wasm-opt");
let optWasmBytes = rawWasmBytes;
let wasmOptApplied = false;
if (wasmOptBin) {
  const optPath = resolve(pkgDir, "gen_ui_wasm_bg.opt.wasm");
  execFileSync(
    wasmOptBin,
    [
      "-Oz",
      "--strip-debug",
      "--enable-bulk-memory",
      "--enable-nontrapping-float-to-int",
      "--enable-sign-ext",
      "--enable-mutable-globals",
      "--enable-reference-types",
      wasmPath,
      "-o",
      optPath,
    ],
    {
      stdio: "inherit",
    },
  );
  optWasmBytes = readFileSync(optPath);
  writeFileSync(wasmPath, optWasmBytes);
  wasmOptApplied = true;
}

// 3. Build a clean standalone Worker entry (production Worker script + embedded `.wasm`, NO test fixtures).
const prodWorkerSrc = `
import { initSync } from "./pkg/gen_ui_wasm.js";
import * as wasm from "./pkg/gen_ui_wasm.js";
import wasmModule from "./gen_ui_wasm_bg.wasm";

let initialized = false;
function ensureInit() {
  if (!initialized) {
    initSync({ module: wasmModule });
    initialized = true;
  }
}

export default {
  async fetch(request) {
    ensureInit();
    const url = new URL(request.url);
    if (url.pathname === "/validate") {
      const body = await request.text();
      const out = wasm.validate_standard_messages(body, "two_stage", true, undefined);
      return new Response(out, { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      protocolVersion: wasm.protocol_version(),
      catalogId: wasm.standard_catalog_id(),
      components: wasm.standard_catalog_component_count(),
    }), { headers: { "content-type": "application/json" } });
  },
};
`;
writeFileSync(resolve(OUT_DIR, "prod-worker-entry.mjs"), prodWorkerSrc);

await esbuild.build({
  entryPoints: [resolve(OUT_DIR, "prod-worker-entry.mjs")],
  bundle: true,
  minify: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  external: ["./gen_ui_wasm_bg.wasm"],
  outfile: resolve(OUT_DIR, "prod-worker.mjs"),
});

const prodWorkerJsBytes = readFileSync(resolve(OUT_DIR, "prod-worker.mjs"));
const combinedProdBytes = Buffer.concat([prodWorkerJsBytes, optWasmBytes]);
const catalogJsonBytes = readFileSync(resolve(REPO_ROOT, "catalogs/standard/catalog.json"));

const sizeReport = {
  wasmOptApplied,
  rawWasmUncompressedBytes: rawWasmBytes.byteLength,
  optWasmUncompressedBytes: optWasmBytes.byteLength,
  optWasmGzipBytes: gzipSize(optWasmBytes),
  optWasmBrotliBytes: brotliSize(optWasmBytes),
  workerJsGlueMinifiedBytes: prodWorkerJsBytes.byteLength,
  workerJsGlueBrotliBytes: brotliSize(prodWorkerJsBytes),
  workerTotalUncompressedBytes: prodWorkerJsBytes.byteLength + optWasmBytes.byteLength,
  workerTotalGzipBytes: gzipSize(combinedProdBytes),
  workerTotalBrotliBytes: brotliSize(combinedProdBytes),
  embeddedStandardCatalogBytes: catalogJsonBytes.byteLength,
  embeddedStandardCatalogBrotliBytes: brotliSize(catalogJsonBytes),
};

console.log("[p1-wasm-gate] Bundle sizes:", JSON.stringify(sizeReport));

// 4. Load P0 conformance vectors (all 6 suites) + catalogs for cross-runtime Node / Bun / workerd execution.
const vectorsDir = resolve(REPO_ROOT, "conformance/vectors");
const suiteNames = [
  "two-stage-validation.json",
  "topology-children.json",
  "data-model-binding.json",
  "visible-when-select.json",
  "reader-state.json",
  "admission-policy.json",
];

const fixtures = {
  policies: existsSync(resolve(vectorsDir, "policies.json"))
    ? loadJson(resolve(vectorsDir, "policies.json"))
    : { profiles: {} },
  catalogs: {},
  suites: [],
};

const finUiPath = resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json");
if (existsSync(finUiPath)) fixtures.catalogs["fin-ui"] = loadJson(finUiPath);
const basicPath = resolve(REPO_ROOT, "node_modules/.gen-ui-upstream/a2ui/catalogs/basic/v1/catalog.json");
if (existsSync(basicPath)) fixtures.catalogs.basic = loadJson(basicPath);

if (!existsSync(vectorsDir)) {
  throw new Error(`Missing P0 conformance vectors directory at ${vectorsDir}`);
}
for (const name of suiteNames) {
  const p = resolve(vectorsDir, name);
  if (!existsSync(p)) {
    throw new Error(`Missing P0 conformance vector suite: ${p}`);
  }
  fixtures.suites.push(loadJson(p));
}

writeFileSync(resolve(OUT_DIR, "fixtures.json"), JSON.stringify(fixtures));

// 5. Build shared Node/Bun harness script.
const nodeBunHarness = `
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { initSync } from "./pkg/gen_ui_wasm.js";
import * as wasm from "./pkg/gen_ui_wasm.js";
import { runP1WasmGateWorkload } from ${JSON.stringify(resolve(__dirname, "vector-runner.mjs"))};

const dir = dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(readFileSync(resolve(dir, "fixtures.json"), "utf8"));
const wasmBytes = readFileSync(resolve(dir, "pkg/gen_ui_wasm_bg.wasm"));
const runtimeLabel = typeof Bun !== "undefined" ? \`bun@\${Bun.version}\` : \`node@\${process.version}\`;

const t0 = performance.now();
const mod = new WebAssembly.Module(wasmBytes);
initSync({ module: mod });
const report = runP1WasmGateWorkload(runtimeLabel, wasm, fixtures, t0);
console.log("P1_WASM_REPORT:" + JSON.stringify(report));
`;
writeFileSync(resolve(OUT_DIR, "run-node-bun.mjs"), nodeBunHarness);

function parseReport(stdout, label) {
  const match = stdout.match(/^P1_WASM_REPORT:(.*)$/m);
  if (!match) {
    throw new Error(`Missing P1_WASM_REPORT from ${label}:\n${stdout}`);
  }
  return JSON.parse(match[1]);
}

const nodeOut = execFileSync(process.execPath, [resolve(OUT_DIR, "run-node-bun.mjs")], {
  encoding: "utf8",
});
const nodeReport = parseReport(nodeOut, "node");
console.log("[p1-wasm-gate] Node:", JSON.stringify(nodeReport));

const bunBin = findBin("bun");
let bunReport = null;
if (bunBin) {
  const bunOut = execFileSync(bunBin, [resolve(OUT_DIR, "run-node-bun.mjs")], {
    encoding: "utf8",
  });
  bunReport = parseReport(bunOut, "bun");
  console.log("[p1-wasm-gate] Bun:", JSON.stringify(bunReport));
} else {
  throw new Error("bun binary not found on PATH");
}

// 6. Build and run real Cloudflare Workers `workerd` test worker (NO nodejs_compat, NO eval/Function).
const workerdEntrySrc = `
import fixtures from "./fixtures.json";
import { initSync } from "./pkg/gen_ui_wasm.js";
import * as wasm from "./pkg/gen_ui_wasm.js";
import wasmModule from "./gen_ui_wasm_bg.wasm";
import { runP1WasmGateWorkload } from ${JSON.stringify(resolve(__dirname, "vector-runner.mjs"))};

export default {
  async test() {
    let fnBlocked = false;
    let evalBlocked = false;
    try { new Function("return 1")(); } catch { fnBlocked = true; }
    try { (0, eval)("1 + 1"); } catch { evalBlocked = true; }
    if (!fnBlocked || !evalBlocked) {
      throw new Error("workerd runtime did not block dynamic code generation");
    }

    const t0 = performance.now();
    initSync({ module: wasmModule });
    const report = runP1WasmGateWorkload("workerd", wasm, fixtures, t0);
    console.log("P1_WASM_REPORT:" + JSON.stringify(report));
  },
};
`;
writeFileSync(resolve(OUT_DIR, "workerd-entry.mjs"), workerdEntrySrc);

await esbuild.build({
  entryPoints: [resolve(OUT_DIR, "workerd-entry.mjs")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  external: ["./gen_ui_wasm_bg.wasm"],
  outfile: resolve(OUT_DIR, "workerd-worker.mjs"),
});

writeFileSync(resolve(OUT_DIR, "gen_ui_wasm_bg.wasm"), optWasmBytes);

const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "gen-ui-p1-wasm-gate", worker = .wasmWorker),
  ],
);

const wasmWorker :Workerd.Worker = (
  modules = [
    (name = "workerd-worker.mjs", esModule = embed "workerd-worker.mjs"),
    (name = "gen_ui_wasm_bg.wasm", wasm = embed "gen_ui_wasm_bg.wasm"),
  ],
  compatibilityDate = "2026-01-01",
);
`;
writeFileSync(resolve(OUT_DIR, "workerd.capnp"), capnp);

const workerdBin = resolve(REPO_ROOT, "node_modules/.bin/workerd");
if (!existsSync(workerdBin)) {
  throw new Error(`workerd binary missing at ${workerdBin}; run bun install first`);
}
const workerdOut = execFileSync(workerdBin, ["test", resolve(OUT_DIR, "workerd.capnp")], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
const workerdReport = parseReport(workerdOut, "workerd");
console.log("[p1-wasm-gate] workerd:", JSON.stringify(workerdReport));

// 7. Verify bit-for-bit cross-runtime parity across Node, Bun, and workerd!
if (
  nodeReport.parityFingerprint !== bunReport.parityFingerprint ||
  nodeReport.parityFingerprint !== workerdReport.parityFingerprint
) {
  throw new Error(
    `Cross-runtime WASM parity mismatch!\nnode:    ${nodeReport.parityFingerprint}\nbun:     ${bunReport.parityFingerprint}\nworkerd: ${workerdReport.parityFingerprint}`,
  );
}

const summary = {
  sizes: sizeReport,
  runtimes: {
    node: nodeReport,
    bun: bunReport,
    workerd: workerdReport,
  },
  parityMatched: true,
};

console.log("P1_WASM_GATE_SUMMARY:" + JSON.stringify(summary, null, 2));
