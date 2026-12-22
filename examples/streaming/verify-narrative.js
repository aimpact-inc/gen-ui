// Opt-in NSH platform steps. This starts one metered request.
// The default headless suite never loads this file.
await app.setViewport(860, 940);
await app.waitFor("实时生成");
const started = performance.now();
await app.press("实时生成");

function narrative(texts) {
  const heading = texts.indexOf("经营解读");
  if (heading < 0) return "";
  const end = texts.indexOf("• 经营解读", heading + 1);
  return texts.slice(heading + 1, end < 0 ? undefined : end).join("");
}

function openBody() {
  const texts = app.texts();
  const open = texts.some(text => text.startsWith("正在生成经营解读 · "));
  if (!open || !texts.includes("尚未提交")) return "";
  const body = narrative(texts);
  // A trailing delimiter can still resolve. Compare stable text between samples.
  return body.includes("*") ? "" : body;
}

function checkFormat(item, minimum) {
  const scope = "id:a2ui-" + item + "-summary >> text:";
  const weight = app.spanStyle(scope + "季度要点").fontWeight;
  const bullets = app.count(scope + "•");
  if (weight < 600 || bullets < minimum) {
    throw new Error("Expected a strong title and native list markers");
  }
  console.log(item + "_style_ms=" + Math.ceil(performance.now() - started),
    "weight", weight, "bullets", bullets);
}

await app.waitUntil(() => openBody().includes("营收增速"), { timeout: 25000 });
checkFormat("preview", 1);
const first = openBody();
if (!first) throw new Error("No open Narrative at the first sample");
await app.screenshot("target/narrative-first.png");

await app.waitUntil(() => {
  const body = openBody();
  return body.includes("利润结构") && body.length >= first.length + 12;
}, { timeout: 5000 });
checkFormat("preview", 2);
const second = openBody();
if (!second.startsWith(first) || second.length <= first.length) {
  throw new Error("Expected growing formatted text before the closing quote");
}
await app.screenshot("target/narrative-growing.png");

await app.waitFor("已提交 v1", { timeout: 10000 });
checkFormat("report", 3);
const final = narrative(app.texts());
if (!final.startsWith(second) || final.length <= second.length) {
  throw new Error("The committed Narrative did not extend both rendered prefixes");
}
console.log("rendered characters", ...[first, second, final].map(s => [...s].length));
await app.screenshot("target/narrative-final.png");
