// Opt-in NSH platform steps. Run from this directory as documented in README.md.
// This starts one metered request. The default headless suite never loads it.
await app.setViewport(800, 850);
await app.waitFor("实时生成");
const started = Date.now();
await app.press("实时生成");

function prefix() {
  const texts = app.texts();
  const heading = texts.indexOf("经营解读");
  const open = texts.some(text => text.startsWith("正在生成经营解读 · "));
  if (heading < 0 || !open || !texts.includes("尚未提交")) return "";
  const body = texts[heading + 1];
  return body && body !== "等待经营解读…" ? body : "";
}

await app.waitUntil(() => prefix().length > 0, { timeout: 25000 });
const first = prefix();
console.log("first prefix", Date.now() - started, "ms", [...first].length, "chars");
await app.screenshot("target/narrative-first.png");
await app.waitUntil(() => prefix().length >= first.length + 12, { timeout: 5000 });
const second = prefix();
console.log("second prefix", Date.now() - started, "ms", [...second].length, "chars");
if (!first || !second.startsWith(first) || second.length <= first.length) {
  throw new Error("Expected a growing Narrative before the closing quote");
}
await app.screenshot("target/narrative-growing.png");
await app.waitFor("已提交 v1", { timeout: 10000 });
const texts = app.texts();
const final = texts[texts.indexOf("经营解读") + 1];
if (!final?.startsWith(second) || final.length <= second.length) {
  throw new Error("The committed Narrative did not extend the observed prefixes");
}
console.log("committed Narrative", Date.now() - started, "ms", [...final].length, "chars");
await app.screenshot("target/narrative-final.png");
