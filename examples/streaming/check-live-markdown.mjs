// Opt-in native test. Keep paid provider access out of the normal test suite.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

if (!process.env.GEN_UI_MODEL) throw new Error("Set GEN_UI_MODEL to a configured Pi model");
const result = spawnSync("nsh", ["test", "-v", "nsh.json", "--target", "macos"], {
  cwd: new URL(".", import.meta.url),
  input: readFileSync(new URL("./verify-narrative.js", import.meta.url)),
  encoding: "utf8",
});
if (result.error) throw result.error;
const log = result.stdout + "\n" + result.stderr;
process.stdout.write(log);
if (result.status !== 0) process.exit(result.status ?? 1);

// The driver starts before the press reaches Rust. Its rounded-up elapsed
// time is an upper bound on the sample time relative to the reader's start.
const samples = [...log.matchAll(/\bpreview_style_ms=(\d+)/g)].map(m => Number(m[1]));
const closes = [...log.matchAll(/\bnarrative_close_ms=(\d+)/g)];
const clean = Number(log.match(/\bclean_prefixes=(\d+)/)?.[1]);
if (!(clean >= 2)) throw new Error("Expected at least two clean Narrative prefixes");
if (samples.length !== 2 || closes.length !== 1 ||
    !(samples[0] < samples[1] && samples[1] < Number(closes[0][1]))) {
  throw new Error("Could not verify two formatted samples before the JSON string closed");
}
console.log(process.env.GEN_UI_MODEL, "both Markdown samples preceded the closing quote.");
