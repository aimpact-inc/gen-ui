import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../..");
export const UPSTREAM_ROOT = resolve(REPO_ROOT, "node_modules/.gen-ui-upstream");

const baziCatalog = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"), "utf8"),
);
const baziCatalogRev = baziCatalog?.metadata?.extensions?.com_aimpact_genui?.sourceRev;
if (typeof baziCatalogRev !== "string" || !/^[0-9a-f]{40}$/.test(baziCatalogRev)) {
  throw new Error(`Invalid bazi-ui catalog sourceRev: ${String(baziCatalogRev)}`);
}

export const PINNED_UPSTREAMS = {
  a2ui: {
    repo: "https://github.com/a2ui-project/a2ui.git",
    commit: "5086aa3822426e875ad2951a2c8e1a272e01f581",
    sparsePaths: ["conformance", "specification/v1_0", "catalogs/basic/v1"],
  },
  bazi: {
    repo: "https://github.com/astrozi-ai/bazi.git",
    commit: baziCatalogRev,
    sparsePaths: [
      "packages/bazi-ui",
      "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json",
    ],
  },
};

function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function verifyCachedCheckout(dest, expectedCommit) {
  if (!existsSync(resolve(dest, ".git"))) return false;
  try {
    const head = runGit(dest, ["rev-parse", "HEAD"]);
    if (head !== expectedCommit) return false;
    const status = runGit(dest, ["status", "--porcelain"]);
    return status === "";
  } catch {
    return false;
  }
}

export function ensureUpstream(name) {
  const spec = PINNED_UPSTREAMS[name];
  if (!spec) throw new Error(`Unknown upstream pin: ${name}`);
  const dest = resolve(UPSTREAM_ROOT, name);
  const stampPath = resolve(UPSTREAM_ROOT, `${name}.pin`);
  if (
    existsSync(stampPath) &&
    readFileSync(stampPath, "utf8").trim() === spec.commit &&
    verifyCachedCheckout(dest, spec.commit)
  ) {
    return dest;
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  runGit(dest, ["init", "-q"]);
  runGit(dest, ["remote", "add", "origin", spec.repo]);
  runGit(dest, ["sparse-checkout", "init", "--cone"]);
  runGit(dest, ["sparse-checkout", "set", ...spec.sparsePaths]);
  runGit(dest, ["fetch", "--depth", "1", "--filter=blob:none", "origin", spec.commit]);
  runGit(dest, ["checkout", "-q", "FETCH_HEAD"]);
  const head = runGit(dest, ["rev-parse", "HEAD"]);
  if (head !== spec.commit) {
    throw new Error(`Pinned commit mismatch for ${name}: expected ${spec.commit}, got ${head}`);
  }
  writeFileSync(stampPath, `${spec.commit}\n`, "utf8");
  return dest;
}

export function ensureAllUpstreams() {
  mkdirSync(UPSTREAM_ROOT, { recursive: true });
  return {
    a2ui: ensureUpstream("a2ui"),
    bazi: ensureUpstream("bazi"),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dirs = ensureAllUpstreams();
  console.log("Pinned upstreams ready:", JSON.stringify(dirs));
}
