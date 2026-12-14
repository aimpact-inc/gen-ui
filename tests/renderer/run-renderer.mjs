import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAllUpstreams, REPO_ROOT } from "../s0/setup-upstream.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
execFileSync("bun", ["-e", `
  import assert from "node:assert/strict";
  const raw = await Bun.file("bun.lock").text();
  const lock = Bun.JSON5 ? Bun.JSON5.parse(raw) : JSON.parse(raw.replace(/,\\s*([}\\]])/g, "$1"));
  const root = lock.workspaces[""];
  assert.equal(root.dependencies?.["@a2ui/web_core"], undefined);
  assert.equal(root.devDependencies?.["@a2ui/web_core"], "0.17.0");
  assert.equal(root.dependencies?.zod, undefined);
  assert.equal(root.devDependencies?.zod, undefined);
`], { cwd: REPO_ROOT, stdio: "inherit" });
ensureAllUpstreams();

const finCatalog = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"), "utf8"),
);
const expectedFinUiRev = finCatalog?.metadata?.extensions?.com_aimpact_genui?.sourceRev;
if (typeof expectedFinUiRev !== "string" || !/^[0-9a-f]{40}$/.test(expectedFinUiRev)) {
  throw new Error(`Invalid fin-ui catalog sourceRev: ${String(expectedFinUiRev)}`);
}

const nshManifest = JSON.parse(readFileSync(resolve(HERE, "nsh.json"), "utf8"));
const manifestFinUiRev = nshManifest?.dependencies?.["fin-ui"]?.rev;
if (manifestFinUiRev !== expectedFinUiRev) {
  throw new Error(
    `tests/renderer/nsh.json fin-ui rev (${String(manifestFinUiRev)}) does not match catalog sourceRev (${expectedFinUiRev})`,
  );
}

const nshBin = process.env.NSH_BIN || "nsh";
execFileSync(nshBin, ["test"], {
  cwd: HERE,
  stdio: "inherit",
});

const nshLock = JSON.parse(readFileSync(resolve(HERE, "nsh.lock"), "utf8"));
const finPkg = Array.isArray(nshLock?.packages)
  ? nshLock.packages.find((pkg) => pkg?.name === "fin-ui")
  : undefined;
if (!finPkg || finPkg.commit !== expectedFinUiRev) {
  throw new Error(
    `Resolved fin-ui commit in tests/renderer/nsh.lock (${String(finPkg?.commit)}) does not match catalog sourceRev (${expectedFinUiRev})`,
  );
}
console.log(`[nsh] Verified pinned fin-ui commit ${finPkg.commit} matches fixtures/catalogs/fin-ui/catalog.json`);
