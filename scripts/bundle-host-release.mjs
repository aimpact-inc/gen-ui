#!/usr/bin/env node
/**
 * Bundles the dual-entry (`index.mjs` for Node/Bun + `workerd.mjs` for Cloudflare Workers,
 * sharing one `host-core.mjs` chunk and one `gen_ui_wasm_bg.wasm` binary) into a release stage
 * directory, verifying zero `node:*`, NSH, DOM, or dynamic-codegen leakage in `workerd.mjs` and
 * `host-core.mjs`.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const stageDir = process.argv[2];
if (!stageDir) {
  throw new Error("Usage: node scripts/bundle-host-release.mjs <stage-dir>");
}

const wasmSrcPath = resolve(REPO_ROOT, "packages/host/wasm/gen_ui_wasm_bg.wasm");
if (!existsSync(wasmSrcPath)) {
  throw new Error("Missing packages/host/wasm/gen_ui_wasm_bg.wasm; run `npm run build:host:wasm` first");
}

mkdirSync(stageDir, { recursive: true });
copyFileSync(wasmSrcPath, resolve(stageDir, "gen_ui_wasm_bg.wasm"));

const build = await esbuild.build({
  entryPoints: {
    index: resolve(REPO_ROOT, "packages/host/src/index.ts"),
    workerd: resolve(REPO_ROOT, "packages/host/src/workerd.ts"),
  },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outdir: stageDir,
  outExtension: { ".js": ".mjs" },
  chunkNames: "host-core",
  external: ["node:fs"],
  define: {
    __GEN_UI_WASM_REL_PATH__: JSON.stringify("./gen_ui_wasm_bg.wasm"),
  },
  metafile: true,
  plugins: [
    {
      name: "gen-ui-wasm-external",
      setup(b) {
        b.onResolve({ filter: /gen_ui_wasm_bg\.wasm$/ }, () => ({
          path: "./gen_ui_wasm_bg.wasm",
          external: true,
        }));
      },
    },
  ],
});

for (const inputPath of Object.keys(build.metafile.inputs)) {
  if (
    inputPath.includes("node_modules/") ||
    inputPath.includes("nsh") ||
    inputPath.includes("spike/") ||
    inputPath.includes("src/renderer/")
  ) {
    throw new Error(`Release Host bundle pulled forbidden dependency: ${inputPath}`);
  }
}

for (const file of ["workerd.mjs", "host-core.mjs"]) {
  const fullPath = resolve(stageDir, file);
  if (!existsSync(fullPath)) {
    throw new Error(`Expected staged release file ${file} was not emitted`);
  }
  const code = readFileSync(fullPath, "utf8");
  for (const forbidden of [
    /\bfrom\s+["']node:/,
    /\brequire\s*\(\s*["']node:/,
    /\bnew\s+Function\b/,
    /\beval\s*\(/,
  ]) {
    if (forbidden.test(code)) {
      throw new Error(`Staged ${file} matched forbidden pattern ${forbidden}`);
    }
  }
  const mangled = esbuild.transformSync(code, {
    loader: "js",
    format: "esm",
    minifyIdentifiers: true,
  }).code;
  for (const forbidden of [/\bdocument\./, /\bwindow\./]) {
    if (forbidden.test(mangled)) {
      throw new Error(`Staged ${file} matched forbidden DOM reference ${forbidden}`);
    }
  }
}

const indexPath = resolve(stageDir, "index.mjs");
if (!existsSync(indexPath)) {
  throw new Error("Expected staged release file index.mjs was not emitted");
}
console.log(
  `[bundle-host-release] staged index.mjs (${readFileSync(indexPath).byteLength} B), ` +
    `workerd.mjs (${readFileSync(resolve(stageDir, "workerd.mjs")).byteLength} B), ` +
    `host-core.mjs (${readFileSync(resolve(stageDir, "host-core.mjs")).byteLength} B), ` +
    `gen_ui_wasm_bg.wasm (${readFileSync(resolve(stageDir, "gen_ui_wasm_bg.wasm")).byteLength} B)`,
);
