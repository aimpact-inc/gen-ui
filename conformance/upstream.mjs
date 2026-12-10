import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");
export const UPSTREAM_ROOT = resolve(REPO_ROOT, "node_modules/.gen-ui-upstream");

export const PINNED_A2UI = Object.freeze({
  repo: "https://github.com/a2ui-project/a2ui.git",
  commit: "5086aa3822426e875ad2951a2c8e1a272e01f581",
  shortCommit: "5086aa3",
  sparsePaths: ["conformance", "specification/v1_0", "catalogs/basic/v1"],
  requiredFiles: [
    "conformance/scripts/check_executed_cases.py",
    "conformance/allowed_skips.yaml",
    "conformance/core/adapter_conformance.yaml",
    "conformance/core/accessibility.yaml",
    "catalogs/basic/v1/catalog.json",
    "specification/v1_0/json/renderer_to_agent.json",
    "specification/v1_0/json/common_types.json",
  ],
});

function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function isValidCachedCheckout(dest) {
  if (!existsSync(resolve(dest, ".git"))) return false;
  try {
    if (runGit(dest, ["rev-parse", "HEAD"]) !== PINNED_A2UI.commit) return false;
    if (runGit(dest, ["status", "--porcelain"]) !== "") return false;
    return PINNED_A2UI.requiredFiles.every((rel) => existsSync(resolve(dest, rel)));
  } catch {
    return false;
  }
}

/** Ensures upstream `a2ui-project/a2ui@5086aa3` is checked out cleanly and matches the pinned SHA. */
export function ensurePinnedA2ui() {
  mkdirSync(UPSTREAM_ROOT, { recursive: true });
  const dest = resolve(UPSTREAM_ROOT, "a2ui");
  const stampPath = resolve(UPSTREAM_ROOT, "a2ui.pin");
  if (
    existsSync(stampPath) &&
    readFileSync(stampPath, "utf8").trim() === PINNED_A2UI.commit &&
    isValidCachedCheckout(dest)
  ) {
    return dest;
  }

  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  runGit(dest, ["init", "-q"]);
  runGit(dest, ["remote", "add", "origin", PINNED_A2UI.repo]);
  runGit(dest, ["sparse-checkout", "init", "--cone"]);
  runGit(dest, ["sparse-checkout", "set", ...PINNED_A2UI.sparsePaths]);
  runGit(dest, ["fetch", "--depth", "1", "--filter=blob:none", "origin", PINNED_A2UI.commit]);
  runGit(dest, ["checkout", "-q", "FETCH_HEAD"]);

  const head = runGit(dest, ["rev-parse", "HEAD"]);
  if (head !== PINNED_A2UI.commit) {
    throw new Error(`Pinned a2ui commit mismatch: expected ${PINNED_A2UI.commit}, got ${head}`);
  }
  for (const rel of PINNED_A2UI.requiredFiles) {
    if (!existsSync(resolve(dest, rel))) {
      throw new Error(`Pinned a2ui checkout missing required file: ${rel}`);
    }
  }
  writeFileSync(stampPath, `${PINNED_A2UI.commit}\n`, "utf8");
  return dest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = ensurePinnedA2ui();
  console.log(`Pinned a2ui@${PINNED_A2UI.shortCommit} ready at ${dir}`);
}
