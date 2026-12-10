// ADR-068 O2: release bundle size of the minimal app in o2-app/ (threshold 400 KB JS, fixed in gen-ui#2).
// Prints the measured value; the outcome is recorded on the parent issue, so this is not a CI gate.
import { execFileSync } from "node:child_process";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "o2-app");
const out = mkdtempSync(join(tmpdir(), "gen-ui-o2-"));
execFileSync(process.env.NSH_BIN || "nsh", ["build", "--release", "-o", out, app], { stdio: "inherit" });
const bytes = statSync(join(out, "bundle.js")).size;
console.log(`O2 bundle_js_bytes=${bytes} bundle_js_kib=${(bytes / 1024).toFixed(1)} threshold_kb=400`);
