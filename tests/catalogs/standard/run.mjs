import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureUpstream } from "../../s0/setup-upstream.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
ensureUpstream("a2ui");

const nodeTests = readdirSync(HERE)
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => resolve(HERE, name));
execFileSync(process.execPath, ["--test", ...nodeTests], { stdio: "inherit" });
// Standard components and the test kit's render checks, in light and dark appearance.
execFileSync(process.env.NSH_BIN || "nsh", ["test"], { cwd: resolve(HERE, "nsh"), stdio: "inherit" });
