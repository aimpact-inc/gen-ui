import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { assertKnownAccessibilityCase, assertKnownAdapterCase } from "../../conformance/harness.ts";
import { UPSTREAM_ALLOWED_SKIP_REASONS } from "../../conformance/skip-policy.mjs";
import { PINNED_A2UI, REPO_ROOT, ensurePinnedA2ui } from "../../conformance/upstream.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFORMANCE_DIR = resolve(REPO_ROOT, "conformance");
const RUNNER_SCRIPT = resolve(CONFORMANCE_DIR, "run-conformance.mjs");
const VERIFY_SCRIPT = resolve(CONFORMANCE_DIR, "verify-record.mjs");
const REAL_ALLOWED_SKIPS = resolve(CONFORMANCE_DIR, "allowed_skips.yaml");

function parseArgs(argv) {
  let recordDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--record-dir" && argv[i + 1]) {
      recordDir = resolve(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
    }
  }
  return { recordDir };
}

function readManifestRecords(manifestDir) {
  const files = readdirSync(manifestDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  assert.ok(files.length > 0, `Expected at least one JSONL file in ${manifestDir}`);
  return files.flatMap((file) =>
    readFileSync(resolve(manifestDir, file), "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line)),
  );
}

function runVerifyCli({ manifestDir, allowedSkipsPath, matrixOut, a2uiRoot }) {
  const args = [
    VERIFY_SCRIPT,
    "--a2ui-root",
    a2uiRoot,
    "--manifest-dir",
    manifestDir,
    "--allowed-skips",
    allowedSkipsPath,
    ...(matrixOut ? ["--matrix-out", matrixOut] : []),
  ];
  return spawnSync(process.execPath, args, { encoding: "utf8" });
}

function writeModifiedManifest(dir, baseRecords, targetSuite, targetCase, patch) {
  mkdirSync(dir, { recursive: true });
  const mutated = baseRecords.map((rec) =>
    rec.suite === targetSuite && rec.case === targetCase ? { ...rec, ...patch } : rec,
  );
  writeFileSync(
    resolve(dir, "gen-ui-nsh-test.jsonl"),
    mutated.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8",
  );
}

let passed = 0;
let failed = 0;

function runCase(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`[conformance-tests] PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[conformance-tests] FAIL ${name}`);
    console.error(err instanceof Error ? err.stack : String(err));
  }
}

function parseRecordDirFromOutput(stdout) {
  const match = /^CONFORMANCE_RECORD_DIR=(.+)$/m.exec(stdout ?? "");
  return match ? match[1].trim() : null;
}

function createDisposableCheckout(checkoutDir) {
  mkdirSync(checkoutDir, { recursive: true });
  const confDest = resolve(checkoutDir, "conformance");
  mkdirSync(confDest, { recursive: true });
  for (const entry of readdirSync(CONFORMANCE_DIR, { withFileTypes: true })) {
    if (entry.name === ".nsh" || !entry.isFile()) continue;
    copyFileSync(resolve(CONFORMANCE_DIR, entry.name), resolve(confDest, entry.name));
  }
  copyFileSync(resolve(REPO_ROOT, "package.json"), resolve(checkoutDir, "package.json"));
  symlinkSync(resolve(REPO_ROOT, "src"), resolve(checkoutDir, "src"));
  symlinkSync(resolve(REPO_ROOT, "tests"), resolve(checkoutDir, "tests"));

  const nmSrc = resolve(REPO_ROOT, "node_modules");
  const nmDest = resolve(checkoutDir, "node_modules");
  mkdirSync(nmDest, { recursive: true });
  for (const entry of readdirSync(nmSrc)) {
    if (entry === ".gen-ui-conformance-record" || entry === ".gen-ui-conformance-build") continue;
    symlinkSync(resolve(nmSrc, entry), resolve(nmDest, entry));
  }
  return checkoutDir;
}

const { recordDir: cliRecordDir } = parseArgs(process.argv.slice(2));
const a2uiRoot = ensurePinnedA2ui();
const realTmpRoot = realpathSync(tmpdir());
const scratchRoot = mkdtempSync(resolve(tmpdir(), "gen-ui-conformance-tests-"));
const spawnedTempRecordDirs = [];

function trackSpawnedRecordDir(dir) {
  if (!dir || !existsSync(dir)) return;
  const realDir = realpathSync(dir);
  if (dirname(realDir) === realTmpRoot && basename(realDir).startsWith("gen-ui-conformance-")) {
    spawnedTempRecordDirs.push(realDir);
  }
}

try {
  let recordDir = cliRecordDir;
  if (!recordDir) {
    const runRes = spawnSync(process.execPath, [RUNNER_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const parsedDir = parseRecordDirFromOutput(runRes.stdout);
    trackSpawnedRecordDir(parsedDir);
    if (runRes.status !== 0) {
      console.error(runRes.stdout);
      console.error(runRes.stderr);
      throw new Error(`Live conformance run failed with exit code ${String(runRes.status)}`);
    }
    assert.ok(parsedDir, "Default conformance run must print CONFORMANCE_RECORD_DIR=<path>");
    assert.equal(
      dirname(realpathSync(parsedDir)),
      realTmpRoot,
      `Default record dir must be created in os.tmpdir(), got ${parsedDir}`,
    );
    assert.ok(
      basename(parsedDir).startsWith("gen-ui-conformance-"),
      `Default record dir must use gen-ui-conformance- prefix, got ${parsedDir}`,
    );
    recordDir = parsedDir;
  }

  const recordPath = resolve(recordDir, "executed-case-record.json");
  const manifestDir = resolve(recordDir, "manifest");
  const matrixPath = resolve(recordDir, "matrix.md");
  const summaryPath = resolve(recordDir, "summary.md");

  assert.ok(existsSync(recordPath), `Missing executed-case-record.json at ${recordPath}`);
  assert.ok(existsSync(matrixPath), `Missing matrix.md at ${matrixPath}`);
  assert.ok(existsSync(summaryPath), `Missing summary.md at ${summaryPath}`);

  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const baseManifestRecords = readManifestRecords(manifestDir);

  runCase("executed-case record captures pin, 22 render_surface + 7 accessibility cases, assertions, skips and exitCode=0", () => {
    assert.equal(record.exitCode, 0);
    assert.equal(record.harness, "gen-ui-nsh");
    assert.equal(record.upstream.commit, PINNED_A2UI.commit);
    assert.equal(record.upstream.shortCommit, PINNED_A2UI.shortCommit);
    assert.equal(record.checker.invoked, true);
    assert.equal(record.checker.exitCode, 0);
    assert.equal(record.nshRunner.exitCode, 0);
    assert.equal(record.skipPolicy.ok, true);
    assert.equal(record.skipPolicy.entriesCount, 0);
    assert.deepEqual(record.skipPolicy.upstreamAllowedReasons, UPSTREAM_ALLOWED_SKIP_REASONS);
    assert.equal(record.staleUnsupportedKeys.length, 0);

    const adapterCases = record.cases.filter((c) => c.suite === "core/adapter_conformance.yaml");
    const a11yCases = record.cases.filter((c) => c.suite === "core/accessibility.yaml");
    assert.equal(adapterCases.length, 22, "expected 22 render_surface cases");
    assert.ok(adapterCases.every((c) => c.action === "render_surface" && c.status === "passed"));
    assert.equal(a11yCases.length, 7, "expected 7 accessibility cases");
    assert.ok(a11yCases.every((c) => c.action === "accessibility_check" && c.status === "passed"));
    assert.equal(record.summary.passed, 29);
    assert.equal(record.summary.failed, 0);
    assert.equal(record.summary.skipped, 0);
    assert.equal(record.summary.xfailed, 0);
    assert.equal(baseManifestRecords.length, 29);

    for (const c of record.cases) {
      assert.ok(Array.isArray(c.assertions) && c.assertions.length > 0, `${c.suite}#${c.case} missing assertions`);
      assert.ok(c.assertions.every((a) => a.status === "passed"), `${c.suite}#${c.case} has non-passed assertion`);
    }
  });

  runCase("axeCore is registered as unsupported while native NSH accessibility assertions run on every accessibility case", () => {
    const axeEntry = record.unsupportedChecksRegistry.find(
      (entry) => entry.key === "accessibility_check.assertions.axeCore",
    );
    assert.ok(axeEntry, "axeCore must be registered in unsupportedChecksRegistry");
    assert.equal(axeEntry.kind, "axeCore");
    assert.ok(axeEntry.matchedOccurrences > 0, "axeCore registry entry must match upstream accessibility cases");

    const a11yCases = record.cases.filter((c) => c.suite === "core/accessibility.yaml");
    for (const c of a11yCases) {
      const hasNativeA11yAssertion = c.assertions.some((a) => a.kind.includes("accessibilityTree"));
      assert.ok(hasNativeA11yAssertion, `${c.case} must execute native NSH accessibilityTree assertions`);
    }
    const casesWithAxe = a11yCases.filter((c) => c.unsupportedChecks.some((u) => u.kind === "axeCore"));
    assert.equal(casesWithAxe.length, 6, "all 6 upstream accessibility cases declaring axeCore must report it as unsupported");
  });

  runCase("captured outbound envelopes pass pinned upstream v1.0 renderer_to_agent.json schema", () => {
    assert.equal(record.outboundSchema.ok, true);
    assert.equal(record.outboundSchema.exitCode, 0);
    assert.ok(record.outboundSchema.validatedCount > 0, "expected outbound envelopes to be schema-validated");
  });

  runCase("validation-category cases are listed as pending (never skipped in manifest or allowed_skips.yaml)", () => {
    assert.equal(record.pending.validation.status, "pending");
    assert.ok(record.pending.validation.totalCases > 0);
    const pendingSuites = new Map(record.pending.validation.suites.map((s) => [s.suite, s]));
    assert.equal(pendingSuites.get("core/validator_v1_0.yaml")?.caseCount, 50);
    assert.equal(pendingSuites.get("core/message_processor_v1_0.yaml")?.caseCount, 83);
    assert.equal(pendingSuites.get("core/common_types.yaml")?.caseCount, 12);

    for (const suite of record.pending.validation.suites) {
      assert.equal(suite.status, "pending");
      assert.ok(suite.cases.every((c) => c.status === "pending"));
    }

    const allowedSkipsDoc = YAML.parse(readFileSync(REAL_ALLOWED_SKIPS, "utf8"));
    assert.deepEqual(allowedSkipsDoc, { "gen-ui-nsh": [] });
    assert.ok(baseManifestRecords.every((r) => r.status !== "skipped"));
  });

  const targetSuite = "core/adapter_conformance.yaml";
  const targetCase = "tabs_switch_content";

  runCase("negative: allowed_skips.yaml with a skip reason not in upstream's list fails verification", () => {
    const dir = resolve(scratchRoot, "neg-non-upstream-why");
    const mDir = resolve(dir, "manifest");
    const badSkips = resolve(dir, "allowed_skips.yaml");
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason: "flaky in CI — skipped temporarily",
    });
    writeFileSync(
      badSkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [targetCase],
            why: "flaky in CI — skipped temporarily",
          },
        ],
      }),
      "utf8",
    );
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: badSkips, a2uiRoot });
    assert.notEqual(res.status, 0, "non-upstream skip reason must fail verification");
    assert.match(res.stderr, /SKIP_REASON_NOT_UPSTREAM_LISTED/);
  });

  runCase("negative: smuggling an upstream reason mid-sentence in allowed_skips.yaml fails verification", () => {
    const dir = resolve(scratchRoot, "neg-smuggled-why");
    const mDir = resolve(dir, "manifest");
    const badSkips = resolve(dir, "allowed_skips.yaml");
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason: "a design the SDK deliberately differs in: test",
    });
    writeFileSync(
      badSkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [targetCase],
            why: "TODO fix later; maybe a design the SDK deliberately differs in",
          },
        ],
      }),
      "utf8",
    );
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: badSkips, a2uiRoot });
    assert.notEqual(res.status, 0, "smuggled non-anchored skip reason must fail verification");
    assert.match(res.stderr, /SKIP_REASON_NOT_UPSTREAM_LISTED/);
  });

  runCase("negative: manifest skipped record with a non-upstream reason fails even when allowed_skips.yaml has an upstream why", () => {
    const dir = resolve(scratchRoot, "neg-manifest-reason");
    const mDir = resolve(dir, "manifest");
    const skipsPath = resolve(dir, "allowed_skips.yaml");
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason: "not implemented yet",
    });
    writeFileSync(
      skipsPath,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [targetCase],
            why: "a design the SDK deliberately differs in: controlled test case",
          },
        ],
      }),
      "utf8",
    );
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: skipsPath, a2uiRoot });
    assert.notEqual(res.status, 0, "manifest skip with non-upstream reason must fail verification");
    assert.match(res.stderr, /MANIFEST_SKIP_REASON_NOT_UPSTREAM_LISTED/);
  });

  runCase("negative: unlisted skipped case fails upstream check_executed_cases.py with GAP", () => {
    const dir = resolve(scratchRoot, "neg-unlisted-gap");
    const mDir = resolve(dir, "manifest");
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason: "a design the SDK deliberately differs in: not listed in conformance/allowed_skips.yaml",
    });
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: REAL_ALLOWED_SKIPS, a2uiRoot });
    assert.notEqual(res.status, 0, "unlisted skip must fail check_executed_cases.py");
    assert.match(res.stderr, /GAP:/);
  });

  runCase("negative: unknown schema key or missing harness key in allowed_skips.yaml fails verification", () => {
    const dir = resolve(scratchRoot, "neg-bad-schema");
    const mDir = resolve(dir, "manifest");
    const badSkips = resolve(dir, "allowed_skips.yaml");
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason: "a design the SDK deliberately differs in: schema check",
    });
    writeFileSync(
      badSkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [targetCase],
            reason: "wrong key name",
          },
        ],
      }),
      "utf8",
    );
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: badSkips, a2uiRoot });
    assert.notEqual(res.status, 0, "non-upstream schema key must fail verification");
    assert.match(res.stderr, /INVALID_ALLOWED_SKIPS_SCHEMA/);

    const missingHarnessSkips = resolve(dir, "missing_harness.yaml");
    writeFileSync(missingHarnessSkips, YAML.stringify({ "other-harness": [] }), "utf8");
    const missingRes = runVerifyCli({ manifestDir, allowedSkipsPath: missingHarnessSkips, a2uiRoot });
    assert.notEqual(missingRes.status, 0, "missing harness key in allowed_skips.yaml must fail verification");
    assert.match(missingRes.stderr, /INVALID_ALLOWED_SKIPS_SCHEMA/);
  });

  runCase("negative: suite-only allowed_skips.yaml entry without literal cases fails verification", () => {
    const dir = resolve(scratchRoot, "neg-suite-only-skip");
    const mDir = resolve(dir, "manifest");
    const suiteOnlySkips = resolve(dir, "suite_only_allowed_skips.yaml");
    const reason = "a suite another harness runs";
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason,
    });
    writeFileSync(
      suiteOnlySkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            why: reason,
          },
        ],
      }),
      "utf8",
    );
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: suiteOnlySkips, a2uiRoot });
    assert.notEqual(res.status, 0, "suite-only skip authorization must fail verify-record.mjs");
    assert.match(res.stderr, /SKIP_AUTHORIZATION_REQUIRES_LITERAL_CASES/);

    const emptyCasesSkips = resolve(dir, "empty_cases_allowed_skips.yaml");
    writeFileSync(
      emptyCasesSkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [],
            why: reason,
          },
        ],
      }),
      "utf8",
    );
    const emptyRes = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: emptyCasesSkips, a2uiRoot });
    assert.notEqual(emptyRes.status, 0, "empty cases list in allowed_skips.yaml must fail verify-record.mjs");
    assert.match(emptyRes.stderr, /SKIP_AUTHORIZATION_REQUIRES_LITERAL_CASES/);
  });

  runCase("negative: wildcard suite or case patterns in allowed_skips.yaml fail verification", () => {
    const dir = resolve(scratchRoot, "neg-wildcard-skip");
    const mDir = resolve(dir, "manifest");
    const reason = "a suite another harness runs";
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason,
    });

    const cases = [
      { label: "suite-star", suites: ["core/*.yaml"], cases: [targetCase] },
      { label: "suite-globstar", suites: ["**/*.yaml"], cases: [targetCase] },
      { label: "case-star", suites: [targetSuite], cases: ["tabs_*"] },
      { label: "case-question", suites: [targetSuite], cases: ["tabs_switch_conten?"] },
      { label: "case-bracket", suites: [targetSuite], cases: ["[t]abs_switch_content"] },
    ];
    for (const entry of cases) {
      const skipsPath = resolve(dir, `${entry.label}.yaml`);
      writeFileSync(
        skipsPath,
        YAML.stringify({
          "gen-ui-nsh": [{ suites: entry.suites, cases: entry.cases, why: reason }],
        }),
        "utf8",
      );
      const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: skipsPath, a2uiRoot });
      assert.notEqual(res.status, 0, `${entry.label}: wildcard skip authorization must fail verify-record.mjs`);
      assert.match(res.stderr, /SKIP_AUTHORIZATION_WILDCARD_FORBIDDEN/);
    }
  });

  runCase("negative: xfailed manifest record fails upstream check_executed_cases.py with GAP", () => {
    const dir = resolve(scratchRoot, "neg-xfailed");
    const mDir = resolve(dir, "manifest");
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "xfailed",
      reason: "known bug",
    });
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: REAL_ALLOWED_SKIPS, a2uiRoot });
    assert.notEqual(res.status, 0, "xfailed case must fail check_executed_cases.py");
    assert.match(res.stderr, /GAP:/);
  });

  runCase("negative: unused allowed_skips.yaml entry fails upstream check_executed_cases.py with UNUSED_ALLOWED_SKIP", () => {
    const dir = resolve(scratchRoot, "neg-unused");
    const unusedSkips = resolve(dir, "allowed_skips.yaml");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      unusedSkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [targetCase],
            why: "a design the SDK deliberately differs in: stale entry",
          },
        ],
      }),
      "utf8",
    );
    const res = runVerifyCli({ manifestDir, allowedSkipsPath: unusedSkips, a2uiRoot });
    assert.notEqual(res.status, 0, "unused allowed_skips entry must fail check_executed_cases.py");
    assert.match(res.stderr, /UNUSED_ALLOWED_SKIP:/);
  });

  runCase("positive control: valid upstream-listed skip reason matching a skipped manifest record passes verifier and check_executed_cases.py", () => {
    const dir = resolve(scratchRoot, "pos-valid-skip");
    const mDir = resolve(dir, "manifest");
    const validSkips = resolve(dir, "allowed_skips.yaml");
    const matrixOut = resolve(dir, "matrix.md");
    const reason = "a design the SDK deliberately differs in: positive control for skip verifier";
    writeModifiedManifest(mDir, baseManifestRecords, targetSuite, targetCase, {
      status: "skipped",
      reason,
    });
    writeFileSync(
      validSkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [targetCase],
            why: reason,
          },
        ],
      }),
      "utf8",
    );
    const res = runVerifyCli({ manifestDir: mDir, allowedSkipsPath: validSkips, matrixOut, a2uiRoot });
    assert.equal(res.status, 0, `expected valid upstream skip to pass, got stderr=${res.stderr}`);
    assert.match(readFileSync(matrixOut, "utf8"), /\| `core\/adapter_conformance\.yaml` \| 21 \| 0 \| 1 \| 0 \| 22 \|/);
  });

  runCase("negative end-to-end: run-conformance.mjs refuses any existing --output-dir (non-empty, empty, file, symlink) and leaves it byte-identical", () => {
    const sentinelText = Buffer.from("user file — must never be deleted\n", "utf8");
    const sentinelBin = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);
    const checkRefusal = (label, argv, envPatch, cwdForDir = () => REPO_ROOT) => {
      const targetDir = resolve(scratchRoot, `non-empty-${label}`);
      mkdirSync(resolve(targetDir, "nested"), { recursive: true });
      const fileA = resolve(targetDir, "keep.txt");
      const fileB = resolve(targetDir, "nested", "data.bin");
      writeFileSync(fileA, sentinelText);
      writeFileSync(fileB, sentinelBin);

      const res = spawnSync(process.execPath, [RUNNER_SCRIPT, ...argv(targetDir)], {
        cwd: cwdForDir(targetDir),
        env: { ...process.env, ...envPatch(targetDir) },
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `${label}: non-empty output dir must fail non-zero`);
      assert.match(res.stderr, /OUTPUT_DIR_EXISTS/);
      assert.deepEqual(readdirSync(targetDir).sort(), ["keep.txt", "nested"]);
      assert.deepEqual(readdirSync(resolve(targetDir, "nested")).sort(), ["data.bin"]);
      assert.deepEqual(readFileSync(fileA), sentinelText, `${label}: keep.txt must remain byte-identical`);
      assert.deepEqual(readFileSync(fileB), sentinelBin, `${label}: nested/data.bin must remain byte-identical`);
    };

    checkRefusal("flag", (dir) => ["--output-dir", dir], () => ({}));
    checkRefusal("dot", () => ["--output-dir", "."], () => ({}), (dir) => dir);
    checkRefusal("env", () => [], (dir) => ({ GEN_UI_CONFORMANCE_OUT_DIR: dir }));

    // Existing empty directory must also fail because --output-dir must not exist.
    const emptyTarget = resolve(scratchRoot, "output-is-empty-dir");
    mkdirSync(emptyTarget);
    const emptyRes = spawnSync(process.execPath, [RUNNER_SCRIPT, "--output-dir", emptyTarget], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(emptyRes.status, 0, "existing empty dir as --output-dir must fail non-zero");
    assert.match(emptyRes.stderr, /OUTPUT_DIR_EXISTS/);
    assert.deepEqual(readdirSync(emptyTarget), [], "existing empty dir must remain untouched");

    // Existing regular file at --output-dir must also fail without altering the file.
    const fileTarget = resolve(scratchRoot, "output-is-a-file.txt");
    writeFileSync(fileTarget, sentinelText);
    const fileRes = spawnSync(process.execPath, [RUNNER_SCRIPT, "--output-dir", fileTarget], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(fileRes.status, 0, "file path as --output-dir must fail non-zero");
    assert.match(fileRes.stderr, /OUTPUT_DIR_EXISTS/);
    assert.deepEqual(readFileSync(fileTarget), sentinelText, "existing file at --output-dir must stay byte-identical");

    // Existing symlink (valid target and dangling) at --output-dir must fail without touching link or target.
    const realEmptyTarget = resolve(scratchRoot, "real-empty-target");
    const linkTarget = resolve(scratchRoot, "output-is-a-symlink");
    mkdirSync(realEmptyTarget);
    symlinkSync(realEmptyTarget, linkTarget);
    const linkRes = spawnSync(process.execPath, [RUNNER_SCRIPT, "--output-dir", linkTarget], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(linkRes.status, 0, "symlink as --output-dir must fail non-zero");
    assert.match(linkRes.stderr, /OUTPUT_DIR_EXISTS/);
    assert.ok(lstatSync(linkTarget).isSymbolicLink(), "symlink at --output-dir must remain intact");
    assert.equal(readlinkSync(linkTarget), realEmptyTarget);
    assert.deepEqual(readdirSync(realEmptyTarget), [], "symlink target directory must remain untouched");

    const danglingDest = resolve(scratchRoot, "does-not-exist-target");
    const danglingLink = resolve(scratchRoot, "output-is-dangling-symlink");
    symlinkSync(danglingDest, danglingLink);
    const danglingRes = spawnSync(process.execPath, [RUNNER_SCRIPT, "--output-dir", danglingLink], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(danglingRes.status, 0, "dangling symlink as --output-dir must fail non-zero");
    assert.match(danglingRes.stderr, /OUTPUT_DIR_EXISTS/);
    assert.ok(lstatSync(danglingLink).isSymbolicLink(), "dangling symlink must remain intact");
    assert.equal(existsSync(danglingDest), false, "dangling symlink target must not be created");
  });

  runCase("default run allocates mkdtemp record dir and leaves pre-existing files at former default record path byte-identical", () => {
    const checkout = createDisposableCheckout(resolve(scratchRoot, "disposable-former-record"));
    const formerRecordDir = resolve(checkout, "node_modules/.gen-ui-conformance-record");
    const formerManifestDir = resolve(formerRecordDir, "manifest");
    mkdirSync(formerManifestDir, { recursive: true });

    const sentinels = [
      [resolve(formerRecordDir, "summary.md"), Buffer.from("# user-authored summary\n", "utf8")],
      [resolve(formerRecordDir, "matrix.md"), Buffer.from("| user | matrix |\n", "utf8")],
      [resolve(formerRecordDir, "executed-case-record.json"), Buffer.from('{"user":"artifact"}\n', "utf8")],
      [resolve(formerManifestDir, "gen-ui-nsh-1.jsonl"), Buffer.from('{"user":"manifest"}\n', "utf8")],
    ];
    for (const [filePath, bytes] of sentinels) {
      writeFileSync(filePath, bytes);
    }

    const res = spawnSync(process.execPath, [resolve(checkout, "conformance/run-conformance.mjs")], {
      cwd: checkout,
      encoding: "utf8",
    });
    const createdDir = parseRecordDirFromOutput(res.stdout);
    trackSpawnedRecordDir(createdDir);

    for (const [filePath, bytes] of sentinels) {
      assert.ok(existsSync(filePath), `former default record file was deleted: ${filePath}`);
      assert.deepEqual(readFileSync(filePath), bytes, `former default record file was modified: ${filePath}`);
    }

    assert.equal(res.status, 0, `default run in disposable checkout failed: ${res.stderr}`);
    assert.ok(createdDir, "default run must print CONFORMANCE_RECORD_DIR=<path>");
    assert.equal(dirname(realpathSync(createdDir)), realTmpRoot, "default record dir must live under os.tmpdir()");
    assert.ok(basename(createdDir).startsWith("gen-ui-conformance-"), "default record dir must use mkdtemp prefix");
    assert.ok(existsSync(resolve(createdDir, "executed-case-record.json")));
  });

  runCase("default run stages inside fresh run dir and leaves pre-existing files and symlinks at former staging path byte-identical", () => {
    const notesCasesBytes = Buffer.from("user scratch notes (cases) — must never be overwritten\n", "utf8");
    const notesOutboundBytes = Buffer.from("user scratch notes (outbound) — must never be overwritten\n", "utf8");
    const extraFileBytes = Buffer.from("user file in former build dir\n", "utf8");

    // Case A: pre-existing file symlinks + regular file inside node_modules/.gen-ui-conformance-build.
    const checkoutA = createDisposableCheckout(resolve(scratchRoot, "disposable-former-staging-files"));
    const formerBuildA = resolve(checkoutA, "node_modules/.gen-ui-conformance-build");
    mkdirSync(formerBuildA);
    const notesCases = resolve(scratchRoot, "victim-notes-cases.txt");
    const notesOutbound = resolve(scratchRoot, "victim-notes-outbound.txt");
    writeFileSync(notesCases, notesCasesBytes);
    writeFileSync(notesOutbound, notesOutboundBytes);
    const casesLink = resolve(formerBuildA, "cases-input.json");
    const outboundLink = resolve(formerBuildA, "outbound-envelopes.json");
    const extraFile = resolve(formerBuildA, "user-note.txt");
    symlinkSync(notesCases, casesLink);
    symlinkSync(notesOutbound, outboundLink);
    writeFileSync(extraFile, extraFileBytes);

    const resA = spawnSync(process.execPath, [resolve(checkoutA, "conformance/run-conformance.mjs")], {
      cwd: checkoutA,
      encoding: "utf8",
    });
    const createdDirA = parseRecordDirFromOutput(resA.stdout);
    trackSpawnedRecordDir(createdDirA);

    assert.ok(lstatSync(casesLink).isSymbolicLink(), "former cases-input.json symlink must remain intact");
    assert.ok(lstatSync(outboundLink).isSymbolicLink(), "former outbound-envelopes.json symlink must remain intact");
    assert.deepEqual(readFileSync(notesCases), notesCasesBytes, "cases-input.json symlink target must stay byte-identical");
    assert.deepEqual(
      readFileSync(notesOutbound),
      notesOutboundBytes,
      "outbound-envelopes.json symlink target must stay byte-identical",
    );
    assert.deepEqual(readFileSync(extraFile), extraFileBytes, "pre-existing file in former staging dir must stay byte-identical");
    assert.equal(resA.status, 0, `default run with former staging symlinks failed: ${resA.stderr}`);
    assert.ok(createdDirA && existsSync(resolve(createdDirA, "staging", "cases-input.json")));
    assert.ok(existsSync(resolve(createdDirA, "staging", "outbound-envelopes.json")));

    // Case B: pre-existing symlink AT node_modules/.gen-ui-conformance-build itself.
    const checkoutB = createDisposableCheckout(resolve(scratchRoot, "disposable-former-staging-dir-link"));
    const victimDir = resolve(scratchRoot, "victim-staging-dir");
    mkdirSync(victimDir);
    const victimCases = resolve(victimDir, "cases-input.json");
    const victimOutbound = resolve(victimDir, "outbound-envelopes.json");
    writeFileSync(victimCases, notesCasesBytes);
    writeFileSync(victimOutbound, notesOutboundBytes);
    const dirLink = resolve(checkoutB, "node_modules/.gen-ui-conformance-build");
    symlinkSync(victimDir, dirLink);

    const resB = spawnSync(process.execPath, [resolve(checkoutB, "conformance/run-conformance.mjs")], {
      cwd: checkoutB,
      encoding: "utf8",
    });
    const createdDirB = parseRecordDirFromOutput(resB.stdout);
    trackSpawnedRecordDir(createdDirB);

    assert.ok(lstatSync(dirLink).isSymbolicLink(), "former staging directory symlink must remain intact");
    assert.equal(readlinkSync(dirLink), victimDir);
    assert.deepEqual(readFileSync(victimCases), notesCasesBytes, "victim cases-input.json through dir symlink must stay byte-identical");
    assert.deepEqual(
      readFileSync(victimOutbound),
      notesOutboundBytes,
      "victim outbound-envelopes.json through dir symlink must stay byte-identical",
    );
    assert.equal(resB.status, 0, `default run with former staging dir symlink failed: ${resB.stderr}`);
  });

  runCase("negative end-to-end: run-conformance.mjs fails non-zero and writes failure record when allowed_skips.yaml has a non-upstream reason", () => {
    const dir = resolve(scratchRoot, "neg-e2e-runner");
    const outDir = resolve(dir, "out");
    const badSkips = resolve(dir, "bad_allowed_skips.yaml");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      badSkips,
      YAML.stringify({
        "gen-ui-nsh": [
          {
            suites: [targetSuite],
            cases: [targetCase],
            why: "not in upstream list",
          },
        ],
      }),
      "utf8",
    );
    const res = spawnSync(
      process.execPath,
      [RUNNER_SCRIPT, "--output-dir", outDir, "--allowed-skips", badSkips],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.notEqual(res.status, 0, "run-conformance.mjs must fail non-zero on non-upstream skip reason");
    assert.match(res.stderr, /SKIP_REASON_NOT_UPSTREAM_LISTED/);
    const failRecordPath = resolve(outDir, "executed-case-record.json");
    assert.ok(existsSync(failRecordPath), "run-conformance.mjs must still write executed-case-record.json on failure");
    const failRecord = JSON.parse(readFileSync(failRecordPath, "utf8"));
    assert.notEqual(failRecord.exitCode, 0);
    assert.equal(failRecord.skipPolicy.ok, false);
    assert.ok(failRecord.skipPolicy.errors.some((e) => e.code === "SKIP_REASON_NOT_UPSTREAM_LISTED"));
  });

  runCase("strict dispatch rejects unknown step or assertion keys", () => {
    assert.throws(
      () =>
        assertKnownAdapterCase(
          {
            name: "bad_case",
            action: "render_surface",
            protocolVersion: "1.0",
            steps: [{ op: "process_messages", expectUnknownField: true }],
          },
          "core/adapter_conformance.yaml",
        ),
      /Unknown step key 'expectUnknownField'/,
    );
    assert.throws(
      () =>
        assertKnownAccessibilityCase(
          {
            name: "bad_a11y",
            action: "accessibility_check",
            protocolVersion: "1.0",
            assertions: { unknownCheck: [] },
          },
          "core/accessibility.yaml",
        ),
      /Unknown assertions key 'unknownCheck'/,
    );
  });

  runCase("CI workflow keeps single conformance job with record artifact upload inside s0-gates aggregate", () => {
    const workflowsDir = resolve(REPO_ROOT, ".github/workflows");
    const separateWorkflow = resolve(workflowsDir, "conformance.yml");
    assert.equal(
      existsSync(separateWorkflow),
      false,
      ".github/workflows/conformance.yml must not exist as a separate workflow outside ci.yml",
    );

    const ciWorkflowPath = resolve(workflowsDir, "ci.yml");
    const ci = YAML.parse(readFileSync(ciWorkflowPath, "utf8"));
    assert.ok(ci && typeof ci === "object" && ci.jobs, "ci.yml must define jobs");
    assert.ok(
      ci.on && typeof ci.on === "object" && Object.hasOwn(ci.on, "workflow_dispatch"),
      "ci.yml must preserve workflow_dispatch for manual conformance runs",
    );

    const conformanceJob = ci.jobs.conformance;
    assert.ok(conformanceJob && Array.isArray(conformanceJob.steps), "ci.yml must define jobs.conformance");

    const hasRunnerStep = conformanceJob.steps.some(
      (step) =>
        typeof step.run === "string" &&
        step.run.includes('conformance/run-conformance.mjs --output-dir "$RUNNER_TEMP/conformance-record"'),
    );
    assert.ok(
      hasRunnerStep,
      'ci.yml jobs.conformance must invoke conformance/run-conformance.mjs --output-dir "$RUNNER_TEMP/conformance-record"',
    );

    const uploadStep = conformanceJob.steps.find(
      (step) => typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@"),
    );
    assert.ok(uploadStep, "ci.yml jobs.conformance must upload the executed-case record artifact");
    assert.equal(uploadStep.if, "always()", "record artifact upload must run with if: always()");
    assert.equal(uploadStep.with?.name, "a2ui-conformance-record");
    assert.equal(uploadStep.with?.path, "${{ runner.temp }}/conformance-record");

    const hasTypecheckStep = conformanceJob.steps.some(
      (step) => step["working-directory"] === "conformance" && typeof step.run === "string" && step.run.includes("nsh check"),
    );
    assert.ok(hasTypecheckStep, "ci.yml jobs.conformance must run nsh check in conformance/");

    const hasNegativeChecksStep = conformanceJob.steps.some(
      (step) => typeof step.run === "string" && step.run.includes("tests/conformance/run-conformance-tests.mjs"),
    );
    assert.ok(hasNegativeChecksStep, "ci.yml jobs.conformance must run tests/conformance/run-conformance-tests.mjs");

    const s0Gates = ci.jobs["s0-gates"];
    assert.ok(s0Gates && Array.isArray(s0Gates.needs), "ci.yml must define jobs.s0-gates with needs");
    assert.ok(
      s0Gates.needs.includes("conformance"),
      "ci.yml jobs.s0-gates.needs must include conformance so ADR-068 S0 Gates fails when conformance fails",
    );
    assert.ok(s0Gates.needs.includes("host-node-bun-workerd"), "ci.yml jobs.s0-gates.needs must include host-node-bun-workerd");
    assert.ok(s0Gates.needs.includes("nsh-test"), "ci.yml jobs.s0-gates.needs must include nsh-test");
  });

  runCase("CI s0-gates aggregate runs with always() and fails when conformance fails", () => {
    const ci = YAML.parse(readFileSync(resolve(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"));
    const s0Gates = ci?.jobs?.["s0-gates"];
    assert.ok(s0Gates && Array.isArray(s0Gates.needs), "ci.yml must define jobs.s0-gates with needs");
    assert.equal(
      String(s0Gates.if ?? "").trim(),
      "always()",
      "jobs.s0-gates must set `if: always()` so failed dependencies fail the aggregate instead of skipping it",
    );

    const gateStep = (s0Gates.steps ?? []).find(
      (step) => step && typeof step.run === "string" && step.env && typeof step.env === "object",
    );
    assert.ok(gateStep, "jobs.s0-gates must define a gate step wiring needs.<job>.result via env");

    const envByJob = new Map();
    const needsExprRe = /^\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.result\s*\}\}$/;
    for (const [envVar, expr] of Object.entries(gateStep.env)) {
      const m = needsExprRe.exec(String(expr).trim());
      if (m) envByJob.set(m[1], envVar);
    }
    for (const neededJob of s0Gates.needs) {
      assert.ok(
        envByJob.has(neededJob),
        `jobs.s0-gates gate step must bind needs.${neededJob}.result in env`,
      );
    }

    const evaluateAggregate = (resultsByJob) => {
      const stepEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
      for (const [job, envVar] of envByJob.entries()) {
        stepEnv[envVar] = resultsByJob[job] ?? "";
      }
      return spawnSync("bash", ["-euo", "pipefail", "-c", gateStep.run], {
        env: stepEnv,
        encoding: "utf8",
      });
    };

    const failedConformance = evaluateAggregate({
      "host-node-bun-workerd": "success",
      conformance: "failure",
      "nsh-test": "success",
    });
    assert.notEqual(
      failedConformance.status,
      0,
      "s0-gates must fail non-zero when conformance fails and other S0 jobs pass",
    );

    const skippedConformance = evaluateAggregate({
      "host-node-bun-workerd": "success",
      conformance: "skipped",
      "nsh-test": "success",
    });
    assert.notEqual(skippedConformance.status, 0, "s0-gates must fail non-zero when conformance is skipped");

    const cancelledNsh = evaluateAggregate({
      "host-node-bun-workerd": "success",
      conformance: "success",
      "nsh-test": "cancelled",
    });
    assert.notEqual(cancelledNsh.status, 0, "s0-gates must fail non-zero when any needed job is cancelled");

    const failedHost = evaluateAggregate({
      "host-node-bun-workerd": "failure",
      conformance: "success",
      "nsh-test": "success",
    });
    assert.notEqual(failedHost.status, 0, "s0-gates must fail non-zero when host-node-bun-workerd fails");

    const allSuccess = evaluateAggregate({
      "host-node-bun-workerd": "success",
      conformance: "success",
      "nsh-test": "success",
    });
    assert.equal(
      allSuccess.status,
      0,
      `s0-gates must exit 0 when every needed job succeeds, got stderr=${allSuccess.stderr}`,
    );
  });

  console.log(`[conformance-tests] Total: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
} finally {
  for (const dir of spawnedTempRecordDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  rmSync(scratchRoot, { recursive: true, force: true });
}
