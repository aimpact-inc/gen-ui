import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import esbuild from "esbuild";
import YAML from "yaml";
import { ensureAllUpstreams, REPO_ROOT } from "../../s0/setup-upstream.mjs";
import { runAdmissionSuite } from "./admission-suite.ts";
import { runUpstreamConformanceSuite } from "./upstream-conformance.ts";
import { runHostlessAndTestkitSuite } from "./hostless-and-testkit.ts";
import { loadSemanticVectorFixtures } from "./load-semantic-vectors.mjs";
import { runSemanticVectorSuite } from "./semantic-vectors.ts";

const upstreams = ensureAllUpstreams();
const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const loadYaml = (p) => YAML.parse(readFileSync(p, "utf8"));

const comAimpactGenuiSchema = loadJson(resolve(REPO_ROOT, "schemas/com_aimpact_genui.json"));
const standardCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/standard/catalog.json"));
const publishedStandardCatalog = loadJson(resolve(REPO_ROOT, "catalogs/standard/catalog.json"));
const testkitValidCatalog = loadJson(resolve(REPO_ROOT, "testkit/fixtures/valid.catalog.json"));
const finUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"));
const baziUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"));
const basicCatalog = loadJson(resolve(upstreams.a2ui, "catalogs/basic/v1/catalog.json"));
const paipanGolden = loadJson(
  resolve(upstreams.bazi, "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json"),
);

const commonTypesCases = loadYaml(resolve(upstreams.a2ui, "conformance/core/common_types.yaml"));
const validatorCases = loadYaml(resolve(upstreams.a2ui, "conformance/core/validator_v1_0.yaml"));
const messageProcessorCases = loadYaml(
  resolve(upstreams.a2ui, "conformance/core/message_processor_v1_0.yaml"),
);
const semanticVectorFixtures = loadSemanticVectorFixtures(REPO_ROOT, upstreams.a2ui);

const catalogsByRelPath = {
  "catalogs/basic/v1/catalog.json": basicCatalog,
};
for (const tc of [...validatorCases, ...messageProcessorCases]) {
  for (const relPath of tc.catalogPaths ?? []) {
    const absPath = resolve(upstreams.a2ui, relPath);
    if (!catalogsByRelPath[relPath] && existsSync(absPath)) {
      catalogsByRelPath[relPath] = loadJson(absPath);
    }
  }
}

const outDir = resolve(REPO_ROOT, "node_modules/.gen-ui-host-workerd-tmp");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// 1. Verify the standalone bundled public Host entry (`src/host/index.ts`) has ZERO node:*,
//    @a2ui/web_core, zod, lit, nsh, or DOM dependencies.
const hostEntryBuild = await esbuild.build({
  entryPoints: [resolve(REPO_ROOT, "src/host/index.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: resolve(outDir, "host-entry.mjs"),
  metafile: true,
});

for (const inputPath of Object.keys(hostEntryBuild.metafile.inputs)) {
  if (
    inputPath.includes("node_modules/") ||
    inputPath.includes("nsh") ||
    inputPath.includes("spike/")
  ) {
    throw new Error(`Bundled Host entry pulled forbidden dependency: ${inputPath}`);
  }
}

const hostEntryCode = readFileSync(resolve(outDir, "host-entry.mjs"), "utf8");
for (const forbidden of [
  /\bfrom\s+["']node:/,
  /\brequire\s*\(\s*["']node:/,
  /\bnew\s+Function\b/,
  /\beval\s*\(/,
]) {
  if (forbidden.test(hostEntryCode)) {
    throw new Error(`Bundled Host entry matched forbidden pattern ${forbidden}`);
  }
}
// Minify local identifiers so bound params (e.g. `projectPlainText(document)` in src/core/text/)
// do not false-positive while free/global DOM references (`document.*`, `window.*`) remain intact.
const hostEntryMangled = esbuild.transformSync(hostEntryCode, {
  loader: "js",
  format: "esm",
  minifyIdentifiers: true,
}).code;
for (const forbidden of [/\bdocument\./, /\bwindow\./]) {
  if (forbidden.test(hostEntryMangled)) {
    throw new Error(`Bundled Host entry matched forbidden pattern ${forbidden}`);
  }
}
console.log(
  `[workerd] Bundled src/host/index.ts verified zero external/Node/NSH/DOM deps (${Buffer.byteLength(hostEntryCode, "utf8")} bytes)`,
);

// 2. Build the full admission + upstream conformance + semantic vectors test worker and run it
//    inside real workerd with NO nodejs_compat and NO runtime code generation.
writeFileSync(
  resolve(outDir, "fixtures.json"),
  JSON.stringify({
    admission: {
      comAimpactGenuiSchema,
      standardCatalog,
      finUiCatalog,
      baziUiCatalog,
      basicCatalog,
      baziSelection: paipanGolden.cases[0].selections[0].selection,
    },
    conformance: {
      commonTypesCases,
      validatorCases,
      messageProcessorCases,
      catalogsByRelPath,
    },
    hostlessTestkit: {
      basicCatalog,
      standardCatalog: publishedStandardCatalog,
      finUiCatalog,
      baziUiCatalog,
      testkitValidCatalog,
    },
    semanticVectors: semanticVectorFixtures,
  }),
);

const workerEntrySource = `
import fixtures from "./fixtures.json";
import * as hostEntry from "./host-entry.mjs";
import { runAdmissionSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/host/admission/admission-suite.ts"))};
import { runUpstreamConformanceSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/host/admission/upstream-conformance.ts"))};
import { runHostlessAndTestkitSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/host/admission/hostless-and-testkit.ts"))};
import { runSemanticVectorSuite } from ${JSON.stringify(resolve(REPO_ROOT, "tests/host/admission/semantic-vectors.ts"))};

export default {
  async test() {
    let fnBlocked = false;
    let evalBlocked = false;
    try { new Function("return 1")(); } catch { fnBlocked = true; }
    try { (0, eval)("1 + 1"); } catch { evalBlocked = true; }
    if (!fnBlocked || !evalBlocked) {
      throw new Error("workerd runtime did not block dynamic code generation");
    }

    if (
      typeof hostEntry.registerCatalog !== "function" ||
      typeof hostEntry.admitModelSubmission !== "function" ||
      typeof hostEntry.HostlessAdmission !== "function" ||
      typeof hostEntry.createHostlessRuntime !== "function"
    ) {
      throw new Error("Bundled host-entry.mjs missing expected public exports");
    }

    const admissionReport = await runAdmissionSuite("workerd", fixtures.admission);
    const conformanceReport = runUpstreamConformanceSuite("workerd", fixtures.conformance);
    const hostlessTestkitReport = runHostlessAndTestkitSuite("workerd", fixtures.hostlessTestkit);
    const semanticVectorReport = runSemanticVectorSuite("workerd", fixtures.semanticVectors);

    for (const r of [
      ...admissionReport.results,
      ...conformanceReport.results,
      ...hostlessTestkitReport.results,
      ...semanticVectorReport.results,
    ]) {
      if (!r.passed) {
        console.log("[workerd] FAIL", r.name, r.error ?? "");
      }
    }
    console.log("[workerd] Admission:", admissionReport.passed, "passed,", admissionReport.failed, "failed");
    console.log("[workerd] Upstream Conformance:", conformanceReport.passed, "passed,", conformanceReport.failed, "failed");
    console.log("[workerd] Hostless + Testkit:", hostlessTestkitReport.passed, "passed,", hostlessTestkitReport.failed, "failed");
    console.log(
      "[workerd] Semantic Vectors:",
      semanticVectorReport.directPasses,
      "passed,",
      semanticVectorReport.recordedGapsVerified,
      "recorded TS gaps verified,",
      semanticVectorReport.failed,
      "failed"
    );
    console.log(
      "WORKERD_PARITY:" +
        admissionReport.parityFingerprint +
        "||" +
        conformanceReport.parityFingerprint +
        "||" +
        hostlessTestkitReport.parityFingerprint +
        "||" +
        semanticVectorReport.parityFingerprint
    );

    const totalFailed =
      admissionReport.failed +
      conformanceReport.failed +
      hostlessTestkitReport.failed +
      semanticVectorReport.failed;
    if (totalFailed > 0) {
      throw new Error("workerd host admission suite had " + totalFailed + " failures");
    }
  }
};
`;

writeFileSync(resolve(outDir, "entry.ts"), workerEntrySource);

const testWorkerBuild = await esbuild.build({
  entryPoints: [resolve(outDir, "entry.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: resolve(outDir, "worker.mjs"),
  metafile: true,
});

for (const inputPath of Object.keys(testWorkerBuild.metafile.inputs)) {
  if (inputPath.includes("node_modules/@a2ui") || inputPath.includes("nsh")) {
    throw new Error(`workerd test bundle unexpectedly pulled forbidden module: ${inputPath}`);
  }
}

const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "gen-ui-host-admission-workerd", worker = .admissionWorker),
  ],
);

const admissionWorker :Workerd.Worker = (
  modules = [
    (name = "worker.mjs", esModule = embed "worker.mjs"),
  ],
  compatibilityDate = "2026-01-01",
);
`;
writeFileSync(resolve(outDir, "workerd.capnp"), capnp);

const workerdBin = resolve(REPO_ROOT, "node_modules/.bin/workerd");
const output = execFileSync(workerdBin, ["test", resolve(outDir, "workerd.capnp")], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
process.stdout.write(output);

// 3. Verify bit-for-bit cross-runtime parity (every code & every JSON Pointer) against Node!
const nodeAdmission = await runAdmissionSuite(`node@${process.version}`, {
  comAimpactGenuiSchema,
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  basicCatalog,
  baziSelection: paipanGolden.cases[0].selections[0].selection,
});
const nodeConformance = runUpstreamConformanceSuite(`node@${process.version}`, {
  commonTypesCases,
  validatorCases,
  messageProcessorCases,
  catalogsByRelPath,
});
const nodeHostlessTestkit = runHostlessAndTestkitSuite(`node@${process.version}`, {
  basicCatalog,
  standardCatalog: publishedStandardCatalog,
  finUiCatalog,
  baziUiCatalog,
  testkitValidCatalog,
});
const nodeSemanticVectors = runSemanticVectorSuite(`node@${process.version}`, semanticVectorFixtures);
const nodeParity = `${nodeAdmission.parityFingerprint}||${nodeConformance.parityFingerprint}||${nodeHostlessTestkit.parityFingerprint}||${nodeSemanticVectors.parityFingerprint}`;

const parityMatch = output.match(/^WORKERD_PARITY:(.*)$/m);
if (!parityMatch) {
  throw new Error("Missing WORKERD_PARITY output from workerd run");
}
if (parityMatch[1] !== nodeParity) {
  throw new Error(
    `Cross-runtime parity mismatch between workerd and Node!\nworkerd: ${parityMatch[1]}\nnode:    ${nodeParity}`,
  );
}
console.log(
  `[workerd] Cross-runtime parity with Node verified: ${nodeAdmission.passed + nodeConformance.passed + nodeHostlessTestkit.passed + nodeSemanticVectors.passed} cases passed, 0 failed`,
);
