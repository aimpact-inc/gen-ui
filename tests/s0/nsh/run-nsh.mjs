import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAllUpstreams } from "../setup-upstream.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
ensureAllUpstreams();

const nshBin = process.env.NSH_BIN || "nsh";
execFileSync(nshBin, ["test", "s0.test.tsx"], {
  cwd: HERE,
  stdio: "inherit",
});
