import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import YAML from "yaml";
import { ensureAllUpstreams, REPO_ROOT } from "../../s0/setup-upstream.mjs";
import { runNumberComparatorGoldenSuite } from "./number-comparator-golden.ts";
import { runReportSuite } from "./report-suite.ts";
import { runS0HostSuite } from "./s0-report-gates.ts";

const runtime =
  typeof globalThis.Bun !== "undefined"
    ? `bun@${globalThis.Bun.version}`
    : `node@${process.version}`;

const upstreams = ensureAllUpstreams();
const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const standardCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/standard/catalog.json"));
const publishedStandardCatalog = loadJson(resolve(REPO_ROOT, "catalogs/standard/catalog.json"));
const finUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/fin-ui/catalog.json"));
const baziUiCatalog = loadJson(resolve(REPO_ROOT, "fixtures/catalogs/bazi-ui/catalog.json"));
const paipanGolden = loadJson(
  resolve(upstreams.bazi, "packages/bazi/src/view/__tests__/fixtures/paipan.golden.json"),
);
const baziSelection = paipanGolden.cases[0].selections[0].selection;

// Verify .github/workflows/release.yml parses and carries required @aimpact-inc/gen-ui-host
// manifest generation, credential/OIDC isolation, provenance, and owner-publish safeguards.
function verifyReleaseWorkflow() {
  const raw = readFileSync(resolve(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  const doc = YAML.parse(raw);
  if (!doc?.on?.workflow_dispatch) {
    throw new Error("release.yml must trigger via owner-invoked workflow_dispatch");
  }
  if (doc.on.push || doc.on.pull_request) {
    throw new Error("release.yml must not auto-publish on push or pull_request");
  }
  if (doc?.on?.workflow_dispatch?.inputs?.package_name?.default !== "@aimpact-inc/gen-ui-host") {
    throw new Error('release.yml package_name default must be "@aimpact-inc/gen-ui-host"');
  }
  if (doc?.on?.workflow_dispatch?.inputs?.dry_run?.default !== true) {
    throw new Error("release.yml dry_run default must be true");
  }

  // Isolate OIDC id-token: write and NPM_TOKEN in a publish-only job: workflow scope grants
  // no id-token, `build` has contents: read only with persist-credentials: false, and `publish`
  // checks out nothing, runs no repo/dependency code, and scopes NODE_AUTH_TOKEN to publish only.
  if (doc?.permissions?.["id-token"] !== undefined) {
    throw new Error("release.yml must not grant workflow-level permissions.id-token");
  }
  if (doc?.env && (Object.hasOwn(doc.env, "NODE_AUTH_TOKEN") || JSON.stringify(doc.env).includes("NPM_TOKEN"))) {
    throw new Error("release.yml must not expose NODE_AUTH_TOKEN/NPM_TOKEN at workflow scope");
  }

  const jobNames = Object.keys(doc?.jobs ?? {}).sort();
  if (jobNames.length !== 2 || jobNames[0] !== "build" || jobNames[1] !== "publish") {
    throw new Error(`release.yml must define exactly build and publish jobs, got: ${JSON.stringify(jobNames)}`);
  }

  const buildJob = doc.jobs.build;
  const publishJob = doc.jobs.publish;

  const buildPermKeys = Object.keys(buildJob?.permissions ?? {});
  if (buildPermKeys.length !== 1 || buildJob.permissions.contents !== "read") {
    throw new Error(`jobs.build.permissions must be contents: read only, got: ${JSON.stringify(buildJob?.permissions)}`);
  }

  const buildSteps = Array.isArray(buildJob?.steps) ? buildJob.steps : [];
  const checkoutSteps = buildSteps.filter((s) => typeof s?.uses === "string" && s.uses.startsWith("actions/checkout@"));
  if (checkoutSteps.length !== 1 || checkoutSteps[0]?.with?.["persist-credentials"] !== false) {
    throw new Error("jobs.build must check out with persist-credentials: false");
  }

  const buildSerialized = JSON.stringify(buildJob);
  if (buildSerialized.includes("NPM_TOKEN") || buildSerialized.includes("NODE_AUTH_TOKEN")) {
    throw new Error("jobs.build must not reference NPM_TOKEN or NODE_AUTH_TOKEN");
  }
  if (buildSteps.some((s) => typeof s?.run === "string" && /\bnpm\s+publish\b/.test(s.run))) {
    throw new Error("jobs.build must not run npm publish");
  }
  if (!buildSteps.some((s) => typeof s?.run === "string" && /\bnpm\s+pack\b/.test(s.run))) {
    throw new Error("jobs.build must run npm pack");
  }
  if (!buildSteps.some((s) => typeof s?.uses === "string" && s.uses.startsWith("actions/upload-artifact@"))) {
    throw new Error("jobs.build must upload the packed tarball and listing via actions/upload-artifact");
  }

  const publishNeeds = Array.isArray(publishJob?.needs) ? publishJob.needs : [publishJob?.needs];
  if (publishNeeds.length !== 1 || publishNeeds[0] !== "build") {
    throw new Error(`jobs.publish.needs must require build, got: ${JSON.stringify(publishJob?.needs)}`);
  }
  const publishIf = typeof publishJob?.if === "string" ? publishJob.if : "";
  if (!/dry_run\s*==\s*false|!\s*inputs\.dry_run/.test(publishIf)) {
    throw new Error(`jobs.publish.if must stop after build when dry_run=true, got: ${JSON.stringify(publishJob?.if)}`);
  }

  const publishPermKeys = Object.keys(publishJob?.permissions ?? {});
  if (publishPermKeys.length !== 1 || publishJob.permissions["id-token"] !== "write") {
    throw new Error(
      `jobs.publish.permissions must grant id-token: write only, got: ${JSON.stringify(publishJob?.permissions)}`,
    );
  }
  if (
    publishJob?.env &&
    (Object.hasOwn(publishJob.env, "NODE_AUTH_TOKEN") || JSON.stringify(publishJob.env).includes("NPM_TOKEN"))
  ) {
    throw new Error("jobs.publish must not set NODE_AUTH_TOKEN at job scope");
  }

  const publishSteps = Array.isArray(publishJob?.steps) ? publishJob.steps : [];
  if (publishSteps.some((s) => typeof s?.uses === "string" && s.uses.startsWith("actions/checkout@"))) {
    throw new Error("jobs.publish must not check out the repository");
  }
  if (publishSteps.some((s) => typeof s?.uses === "string" && s.uses.startsWith("oven-sh/setup-bun@"))) {
    throw new Error("jobs.publish must not set up bun or run repo/dependency code");
  }
  for (const step of publishSteps) {
    const run = typeof step?.run === "string" ? step.run : "";
    for (const forbidden of [/\bbun\s+install\b/, /\bs0:setup\b/, /\besbuild\b/, /\bworkerd\b/, /run-report-tests/]) {
      if (forbidden.test(run)) {
        throw new Error(`jobs.publish must not run repository or dependency code (matched ${forbidden})`);
      }
    }
  }
  if (!publishSteps.some((s) => typeof s?.uses === "string" && s.uses.startsWith("actions/download-artifact@"))) {
    throw new Error("jobs.publish must download the packed artifact via actions/download-artifact");
  }

  const authSteps = publishSteps.filter((s) => {
    const serialized = JSON.stringify(s);
    return serialized.includes("NODE_AUTH_TOKEN") || serialized.includes("NPM_TOKEN");
  });
  const publishCmdSteps = publishSteps.filter(
    (s) => typeof s?.run === "string" && /\bnpm\s+publish\b/.test(s.run),
  );
  if (publishCmdSteps.length !== 1) {
    throw new Error(`jobs.publish must contain exactly one npm publish step, got ${publishCmdSteps.length}`);
  }
  const publishStep = publishCmdSteps[0];
  if (authSteps.length !== 1 || authSteps[0] !== publishStep) {
    throw new Error("NODE_AUTH_TOKEN / secrets.NPM_TOKEN must be scoped to the single npm publish step only");
  }
  if (publishStep?.env?.NODE_AUTH_TOKEN !== "${{ secrets.NPM_TOKEN }}") {
    throw new Error("publish step must bind NODE_AUTH_TOKEN to ${{ secrets.NPM_TOKEN }}");
  }
  if (
    !/npm\s+publish\s+"\$TARBALL"[^\n]*--provenance/.test(publishStep.run) ||
    !publishStep.run.includes("--ignore-scripts")
  ) {
    throw new Error('publish step must run `npm publish "$TARBALL" --provenance ... --ignore-scripts`');
  }
  if (!publishSteps.some((s) => typeof s?.run === "string" && s.run.includes("tar") && s.run.includes("pack-files.txt"))) {
    throw new Error("jobs.publish must verify the downloaded tarball listing against pack-files.txt");
  }
  if (!raw.includes("npm view") || !raw.includes("npm audit signatures")) {
    throw new Error("release.yml must verify published version and provenance via npm view and npm audit signatures");
  }
  if (!raw.includes("dist/gen-ui-host") || !raw.includes("git+https://github.com/aimpact-inc/gen-ui.git")) {
    throw new Error("release.yml must generate the standalone dist/gen-ui-host manifest with repository.url for provenance");
  }

  // Root package.json must remain private and unchanged (separate UI-free @aimpact-inc/gen-ui-host package).
  const rootPkg = loadJson(resolve(REPO_ROOT, "package.json"));
  if (rootPkg.private !== true) {
    throw new Error("root package.json must remain private: true");
  }

  // Exact tarball contract: execute the workflow's build, pack, and publish artifact-verification
  // scripts against an isolated temp copy of the repo and verify both the exact packed file list
  // (index.mjs, package.json, LICENSE, NOTICE — no unexported schemas) and fail-closed rejection
  // of extra files in both `build` and `publish`.
  const buildBundleStep = buildSteps.find(
    (s) => typeof s?.run === "string" && s.run.includes("esbuild.build"),
  );
  const packStep = buildSteps.find(
    (s) => typeof s?.run === "string" && s.run.includes("pack-files.txt"),
  );
  const verifyArtifactStep = publishSteps.find((s) => s?.id === "verify-artifact");
  if (!buildBundleStep || !packStep || !verifyArtifactStep) {
    throw new Error("release.yml must define build bundle, pack listing, and publish verify-artifact steps");
  }

  const workDir = mkdtempSync(resolve(tmpdir(), "gen-ui-release-pack-test-"));
  try {
    for (const entry of ["src", "node_modules", "LICENSE", "NOTICE", "package.json", "schemas"]) {
      symlinkSync(resolve(REPO_ROOT, entry), resolve(workDir, entry));
    }

    const baseEnv = {
      ...process.env,
      PKG_NAME: "@aimpact-inc/gen-ui-host",
      PKG_VERSION: "0.1.0",
      NPM_TAG: "latest",
      npm_config_cache: resolve(workDir, ".npm-cache"),
    };

    execFileSync("bash", ["-euo", "pipefail", "-c", buildBundleStep.run], {
      cwd: workDir,
      env: baseEnv,
      stdio: "pipe",
    });

    const stagedManifest = loadJson(resolve(workDir, "dist/gen-ui-host/package.json"));
    const expectedFiles = ["LICENSE", "NOTICE", "index.mjs", "package.json"];
    if (JSON.stringify(stagedManifest.exports) !== JSON.stringify({ ".": "./index.mjs" })) {
      throw new Error(
        `release.yml generated manifest.exports must only export ".", got: ${JSON.stringify(stagedManifest.exports)}`,
      );
    }

    execFileSync("bash", ["-euo", "pipefail", "-c", packStep.run], {
      cwd: workDir,
      env: baseEnv,
      stdio: "pipe",
    });

    const packedList = readFileSync(resolve(workDir, "dist/gen-ui-host-artifact/pack-files.txt"), "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .sort();
    if (JSON.stringify(packedList) !== JSON.stringify(expectedFiles)) {
      throw new Error(
        `release.yml npm pack file list mismatch: expected ${JSON.stringify(expectedFiles)}, got ${JSON.stringify(packedList)}`,
      );
    }

    // Verify publish job's verify-artifact step accepts the clean packed artifact.
    const publishWorkDir = resolve(workDir, "publish-clean");
    mkdirSync(publishWorkDir, { recursive: true });
    symlinkSync(resolve(workDir, "dist/gen-ui-host-artifact"), resolve(publishWorkDir, "artifact"));
    const ghOut = resolve(publishWorkDir, "github-output.txt");
    writeFileSync(ghOut, "");
    execFileSync("bash", ["-euo", "pipefail", "-c", verifyArtifactStep.run], {
      cwd: publishWorkDir,
      env: { ...baseEnv, GITHUB_OUTPUT: ghOut },
      stdio: "pipe",
    });

    // Negative check 1: build job pack step must fail when npm pack includes any extra file
    // (npm pack always includes README.md even when omitted from package.json#files).
    writeFileSync(resolve(workDir, "dist/gen-ui-host/README.md"), "# Unexpected extra file\n");
    let buildExtraErr = "";
    try {
      execFileSync("bash", ["-euo", "pipefail", "-c", packStep.run], {
        cwd: workDir,
        env: baseEnv,
        stdio: "pipe",
      });
    } catch (err) {
      buildExtraErr = String(err?.stderr ?? err?.message ?? err);
    }
    if (!buildExtraErr.includes("npm pack file list mismatch")) {
      throw new Error(
        `jobs.build pack step must fail with file list mismatch on extra file, got: ${buildExtraErr || "(did not fail)"}`,
      );
    }

    // Negative check 2: publish job verify-artifact step must fail on an artifact tarball with an
    // extra file even if pack-files.txt is also tampered to list it.
    const tamperDir = resolve(workDir, "publish-tamper");
    const tamperStage = resolve(tamperDir, "stage/package");
    const tamperArtifact = resolve(tamperDir, "artifact");
    mkdirSync(tamperStage, { recursive: true });
    mkdirSync(tamperArtifact, { recursive: true });
    for (const f of expectedFiles) {
      writeFileSync(resolve(tamperStage, f), readFileSync(resolve(workDir, "dist/gen-ui-host", f)));
    }
    writeFileSync(resolve(tamperStage, "extra.txt"), "tampered\n");
    const tamperMembers = [...expectedFiles, "extra.txt"].sort();
    execFileSync(
      "tar",
      [
        "-czf",
        resolve(tamperArtifact, "aimpact-inc-gen-ui-host-0.1.0.tgz"),
        "-C",
        resolve(tamperDir, "stage"),
        ...tamperMembers.map((f) => `package/${f}`),
      ],
      { stdio: "pipe" },
    );
    writeFileSync(resolve(tamperArtifact, "pack-files.txt"), `${tamperMembers.join("\n")}\n`);
    let publishExtraErr = "";
    try {
      execFileSync("bash", ["-euo", "pipefail", "-c", verifyArtifactStep.run], {
        cwd: tamperDir,
        env: baseEnv,
        stdio: "pipe",
      });
    } catch (err) {
      publishExtraErr = String(err?.stderr ?? err?.message ?? err);
    }
    if (!publishExtraErr.includes("Tarball file set violates package contract")) {
      throw new Error(
        `jobs.publish verify-artifact step must reject tarballs containing extra files, got: ${publishExtraErr || "(did not fail)"}`,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

verifyReleaseWorkflow();

const numberReport = runNumberComparatorGoldenSuite();
const reportReport = await runReportSuite(runtime, {
  standardCatalog,
  publishedStandardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection,
});
const s0Report = await runS0HostSuite(runtime, {
  standardCatalog,
  finUiCatalog,
  baziUiCatalog,
  baziSelection,
});

for (const item of [...numberReport.results, ...reportReport.results, ...s0Report.results]) {
  if (!item.passed) {
    console.log(`[${runtime}] FAIL ${item.name} :: ${item.error}`);
  }
}

console.log(
  `[${runtime}] Number Comparator Golden (ported from byok-sdk + generic isolation): ${numberReport.passed} passed, ${numberReport.failed} failed`,
);
console.log(
  `[${runtime}] Host Report / Presentation / Upgrade Suite: ${reportReport.passed} passed, ${reportReport.failed} failed`,
);
console.log(
  `[${runtime}] Moved S0 Report / Upgrade Gates: ${s0Report.passed} passed, ${s0Report.failed} failed`,
);
console.log(`[${runtime}] Release workflow YAML + @aimpact-inc/gen-ui-host provenance checks: passed`);
console.log(
  `[${runtime}] ParityFingerprint: ${numberReport.parityFingerprint}||${reportReport.parityFingerprint}||${s0Report.parityFingerprint}`,
);

if (numberReport.failed > 0 || reportReport.failed > 0 || s0Report.failed > 0) {
  process.exit(1);
}
