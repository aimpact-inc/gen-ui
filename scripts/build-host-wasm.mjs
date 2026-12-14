#!/usr/bin/env node
/**
 * Build the UI-free Rust/WASM Host module (`crates/gen-ui-wasm`) into `packages/host/wasm/`.
 *
 * Output artifacts (gitignored, built before running Host suites or packing `@aimpact-inc/gen-ui-host`):
 *   - `packages/host/wasm/gen_ui_wasm.js`
 *   - `packages/host/wasm/gen_ui_wasm.d.ts`
 *   - `packages/host/wasm/gen_ui_wasm_bg.wasm` (post-processed with `wasm-opt -Oz --strip-debug` when available)
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const OUT_DIR = resolve(REPO_ROOT, "packages/host/wasm");

function findBin(name) {
  const pathEnv = process.env.PATH ?? "";
  const dirs = [
    ...pathEnv.split(":"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    `${process.env.HOME ?? ""}/.cargo/bin`,
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = resolve(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function brotliSize(buf) {
  return brotliCompressSync(buf, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  }).byteLength;
}

function gzipSize(buf) {
  return gzipSync(buf, { level: 9 }).byteLength;
}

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
    for (const file of msg.filenames ?? []) {
      if (file.endsWith(".wasm")) wasmArtifactPath = file;
    }
  }
}

if (!wasmArtifactPath || !existsSync(wasmArtifactPath)) {
  throw new Error("Could not locate compiled gen_ui_wasm.wasm artifact from cargo build");
}

const wasmBindgenBin = findBin("wasm-bindgen");
if (!wasmBindgenBin) {
  throw new Error("wasm-bindgen CLI not found on PATH (install wasm-bindgen-cli 0.2.130)");
}

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

execFileSync(
  wasmBindgenBin,
  ["--target", "web", "--out-dir", OUT_DIR, wasmArtifactPath],
  { cwd: REPO_ROOT, stdio: "inherit" },
);

// Remove unused wasm-bindgen package.json / .gitignore so the folder contains only JS/TS/WASM outputs.
rmSync(resolve(OUT_DIR, "package.json"), { force: true });
rmSync(resolve(OUT_DIR, ".gitignore"), { force: true });

const wasmPath = resolve(OUT_DIR, "gen_ui_wasm_bg.wasm");
const rawWasmBytes = readFileSync(wasmPath);
const wasmOptBin = findBin("wasm-opt");
let finalWasmBytes = rawWasmBytes;
let wasmOptApplied = false;

if (wasmOptBin) {
  const optPath = resolve(OUT_DIR, "gen_ui_wasm_bg.opt.wasm");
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
    { stdio: "inherit" },
  );
  finalWasmBytes = readFileSync(optPath);
  writeFileSync(wasmPath, finalWasmBytes);
  rmSync(optPath, { force: true });
  wasmOptApplied = true;
}

const jsGlueBytes = readFileSync(resolve(OUT_DIR, "gen_ui_wasm.js"));
const report = {
  wasmOptApplied,
  rawWasmBytes: rawWasmBytes.byteLength,
  wasmBytes: finalWasmBytes.byteLength,
  wasmGzipBytes: gzipSize(finalWasmBytes),
  wasmBrotliBytes: brotliSize(finalWasmBytes),
  jsGlueBytes: jsGlueBytes.byteLength,
};
console.log(
  `[build-host-wasm] built packages/host/wasm/gen_ui_wasm_bg.wasm: ` +
    `${(report.wasmBytes / 1024).toFixed(1)} KiB uncompressed ` +
    `(${(report.wasmGzipBytes / 1024).toFixed(1)} KiB gzip, ${(report.wasmBrotliBytes / 1024).toFixed(1)} KiB brotli; ` +
    `wasm-opt=${report.wasmOptApplied}, js glue ${(report.jsGlueBytes / 1024).toFixed(1)} KiB)`,
);
