import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  UNSUPPORTED_CHECKS,
  assertKnownAccessibilityCase,
  assertKnownAdapterCase,
} from "./harness.ts";
import { collectPendingValidationCases } from "./pending.mjs";
import { UPSTREAM_ALLOWED_SKIP_REASONS } from "./skip-policy.mjs";
import { PINNED_A2UI, REPO_ROOT, ensurePinnedA2ui } from "./upstream.mjs";
import { DEFAULT_HARNESS, DEFAULT_SUITES, verifyConformanceRecord } from "./verify-record.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXPECTED_ADAPTER_CASE_COUNT = 22;

// Upstream fixtures carrying legacy bare component mixins (`accessibility`, `checks`, `catalogId`).
// Under strict v1.0 (ADR-068 D3/D4, zero compatibility fallback), the harness rejects the raw
// legacy batches (flat, wrapped and nested) before the processor and verifies native rendering
// on the canonical `@`-prefixed twin.
const LEGACY_REJECTION_CASES = new Set([
  "core/accessibility.yaml#test_accessibility_v1_0_legacy_bare_accessibility_dual_read",
  "core/adapter_conformance.yaml#accessibility_attributes_and_implicit_label_override",
  "core/adapter_conformance.yaml#multi_catalog_mixed_surface_rendering",
  "core/adapter_conformance.yaml#validation_results_error_disables_warning_allows",
]);

const DEFAULT_OUTPUT_DIR = resolve(REPO_ROOT, "node_modules/.gen-ui-conformance-record");
const RUNNER_OWNED_FILES = new Set(["executed-case-record.json", "matrix.md", "summary.md"]);
const RUNNER_OWNED_MANIFEST_RE = /^gen-ui-nsh-\d+\.jsonl$/;

function parseArgs(argv) {
  let outputDir = DEFAULT_OUTPUT_DIR;
  let isCallerSelected = false;
  if (process.env.GEN_UI_CONFORMANCE_OUT_DIR) {
    outputDir = resolve(process.env.GEN_UI_CONFORMANCE_OUT_DIR);
    isCallerSelected = true;
  }
  let allowedSkipsPath = resolve(HERE, "allowed_skips.yaml");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--output-dir" && next) {
      outputDir = resolve(next);
      isCallerSelected = true;
      i += 1;
    } else if (arg === "--allowed-skips" && next) {
      allowedSkipsPath = resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return { outputDir, isCallerSelected, allowedSkipsPath };
}

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Prepares the output directory without ever recursively deleting caller-selected paths.
 * A caller-selected path (--output-dir or GEN_UI_CONFORMANCE_OUT_DIR) must either not
 * exist yet or be an existing empty non-symlink directory; otherwise we exit before
 * touching anything. For the default internal directory under node_modules/, only
 * runner-owned artifact files are rotated after verifying no foreign entries exist.
 */
function prepareOutputDir(outputDir, isCallerSelected) {
  const existing = lstatOrNull(outputDir);
  if (existing === null) {
    mkdirSync(outputDir, { recursive: true });
    const manifestDir = resolve(outputDir, "manifest");
    mkdirSync(manifestDir, { recursive: true });
    return manifestDir;
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    console.error(`[conformance] OUTPUT_DIR_INVALID: refusing to write into non-directory or symlink ${outputDir}`);
    process.exit(1);
  }
  const entries = readdirSync(outputDir);
  if (isCallerSelected) {
    if (entries.length > 0) {
      console.error(
        `[conformance] OUTPUT_DIR_NOT_EMPTY: refusing to write into existing non-empty output directory ${outputDir}`,
      );
      process.exit(1);
    }
    const manifestDir = resolve(outputDir, "manifest");
    mkdirSync(manifestDir, { recursive: true });
    return manifestDir;
  }

  for (const entry of entries) {
    if (entry !== "manifest" && !RUNNER_OWNED_FILES.has(entry)) {
      console.error(
        `[conformance] OUTPUT_DIR_NOT_EMPTY: refusing to overwrite default output directory ${outputDir} containing foreign entry '${entry}'`,
      );
      process.exit(1);
    }
    const full = resolve(outputDir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      console.error(`[conformance] OUTPUT_DIR_INVALID: refusing to modify symlink ${full}`);
      process.exit(1);
    }
    if (entry === "manifest") {
      if (!st.isDirectory()) {
        console.error(`[conformance] OUTPUT_DIR_INVALID: expected directory at ${full}`);
        process.exit(1);
      }
      for (const mEntry of readdirSync(full)) {
        const mPath = resolve(full, mEntry);
        const mStat = lstatSync(mPath);
        if (!RUNNER_OWNED_MANIFEST_RE.test(mEntry) || mStat.isSymbolicLink() || !mStat.isFile()) {
          console.error(
            `[conformance] OUTPUT_DIR_NOT_EMPTY: refusing to remove unexpected manifest entry '${mEntry}' in ${full}`,
          );
          process.exit(1);
        }
      }
    } else if (!st.isFile()) {
      console.error(`[conformance] OUTPUT_DIR_INVALID: expected regular file at ${full}`);
      process.exit(1);
    }
  }

  for (const entry of entries) {
    if (entry === "manifest") {
      const mDir = resolve(outputDir, "manifest");
      for (const mEntry of readdirSync(mDir)) {
        unlinkSync(resolve(mDir, mEntry));
      }
    } else {
      unlinkSync(resolve(outputDir, entry));
    }
  }
  const manifestDir = resolve(outputDir, "manifest");
  mkdirSync(manifestDir, { recursive: true });
  return manifestDir;
}

function readToolVersion(bin, args) {
  try {
    return execFileSync(bin, args, { encoding: "utf8", stdio: "pipe" }).trim().split(/\r?\n/)[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}

function renderSummaryMarkdown(record) {
  const lines = [
    `# gen-ui A2UI v1.0 Conformance Record`,
    "",
    `- **Upstream pin:** \`a2ui-project/a2ui@${record.upstream.shortCommit}\` (\`${record.upstream.commit}\`)`,
    `- **Harness:** \`${record.harness}\``,
    `- **Executed at:** \`${record.executedAt}\``,
    `- **Overall exit code:** \`${record.exitCode}\` (NSH runner: \`${record.nshRunner.exitCode}\`, \`check_executed_cases.py\`: \`${record.checker.exitCode}\`)`,
    "",
    "## Executed Suites",
    "",
  ];
  if (record.checker.matrixMarkdown) {
    lines.push(record.checker.matrixMarkdown.trim(), "");
  }
  lines.push(
    `- Direct upstream v1.0 fixtures passed: **${record.summary.directPassed}**`,
    `- Strict v1.0 legacy-mixin fixtures rejected on raw wire and passed on canonical \`@\` twin: **${record.summary.strictV1LegacyRejectedCanonicalTwinPassed}**`,
    `- Skipped cases: **${record.summary.skipped}** (verified against \`conformance/allowed_skips.yaml\` and upstream's five allowed skip reasons)`,
    `- Outbound envelopes validated against \`specification/v1_0/json/renderer_to_agent.json\`: **${record.outboundSchema.validatedCount}** (${record.outboundSchema.ok ? "valid" : "INVALID"})`,
    "",
    "## Registered Unsupported Checks (Not Skipped Cases)",
    "",
    "| Registry Key | Kind | Occurrences | Reason |",
    "| :--- | :--- | ---: | :--- |",
  );
  for (const entry of record.unsupportedChecksRegistry) {
    lines.push(`| \`${entry.key}\` | \`${entry.kind}\` | ${entry.matchedOccurrences} | ${entry.reason} |`);
  }
  lines.push(
    "",
    "## Pending Validation-Category Suites (Not Skipped)",
    "",
    record.pending.validation.notSkippedReason,
    "",
    "| Suite | Tier | Pending Cases | Status | Owner |",
    "| :--- | :--- | ---: | :--- | :--- |",
  );
  for (const suite of record.pending.validation.suites) {
    lines.push(`| \`${suite.suite}\` | \`${suite.tier}\` | ${suite.caseCount} | \`${suite.status}\` | ${suite.owner} |`);
  }
  lines.push(
    `| **Total Pending** | | **${record.pending.validation.totalCases}** | \`pending\` | |`,
    "",
  );
  return lines.join("\n");
}

function main() {
  const { outputDir, isCallerSelected, allowedSkipsPath } = parseArgs(process.argv.slice(2));
  const manifestDir = prepareOutputDir(outputDir, isCallerSelected);
  const a2uiRoot = ensurePinnedA2ui();
  const conformanceRoot = resolve(a2uiRoot, "conformance");
  const basicCatalogDoc = JSON.parse(
    readFileSync(resolve(a2uiRoot, "catalogs/basic/v1/catalog.json"), "utf8"),
  );

  const allAdapterCases = YAML.parse(
    readFileSync(resolve(conformanceRoot, "core/adapter_conformance.yaml"), "utf8"),
  );
  const allAccessibilityCases = YAML.parse(
    readFileSync(resolve(conformanceRoot, "core/accessibility.yaml"), "utf8"),
  );

  if (!Array.isArray(allAdapterCases) || allAdapterCases.length !== EXPECTED_ADAPTER_CASE_COUNT) {
    throw new Error(
      `[conformance] Expected ${EXPECTED_ADAPTER_CASE_COUNT} adapter_conformance cases in a2ui@${PINNED_A2UI.shortCommit}, got ${Array.isArray(allAdapterCases) ? allAdapterCases.length : "non-array"}`,
    );
  }
  if (!Array.isArray(allAccessibilityCases) || allAccessibilityCases.length === 0) {
    throw new Error(`[conformance] Empty accessibility suite in a2ui@${PINNED_A2UI.shortCommit}`);
  }

  for (const tc of allAdapterCases) {
    assertKnownAdapterCase(tc, "core/adapter_conformance.yaml");
  }
  for (const tc of allAccessibilityCases) {
    assertKnownAccessibilityCase(tc, "core/accessibility.yaml");
  }

  const activeAdapterCases = [];
  const activeAccessibilityCases = [];
  const legacyRejectionCases = [];

  const UNSUPPORTED_LEGACY_STEP_KEYS = [
    "expectDataModel",
    "expectActions",
    "expectErrors",
    "expectOutbound",
    "expectSameViewIdentity",
    "expectNewViewIdentity",
    "expectDisposedNodes",
    "expectSurfaceRemoved",
    "expectThemeAbsent",
    "expectActiveSubscriptions",
  ];

  for (const [suite, cases, active] of [
    ["core/adapter_conformance.yaml", allAdapterCases, activeAdapterCases],
    ["core/accessibility.yaml", allAccessibilityCases, activeAccessibilityCases],
  ]) {
    for (const tc of cases) {
      if (LEGACY_REJECTION_CASES.has(`${suite}#${tc.name}`)) {
        if (tc.assertions?.axeCore?.length) {
          throw new Error(`[conformance] Legacy rejection case ${suite}#${tc.name} unexpectedly declares axeCore`);
        }
        const steps = tc.steps ?? [
          { messages: tc.messages, expectAccessibilityTree: tc.assertions?.accessibilityTree },
        ];
        for (const st of steps) {
          for (const key of UNSUPPORTED_LEGACY_STEP_KEYS) {
            if (st[key] !== undefined) {
              throw new Error(
                `[conformance] Legacy rejection case ${suite}#${tc.name} declares unhandled step key '${key}'`,
              );
            }
          }
          if (st.assertions?.axeCore?.length) {
            throw new Error(`[conformance] Legacy rejection case ${suite}#${tc.name} step unexpectedly declares axeCore`);
          }
        }
        legacyRejectionCases.push({
          suite,
          name: tc.name,
          protocolVersion: String(tc.protocolVersion),
          action: tc.action,
          catalogs: tc.catalogs ?? [],
          strictMode: tc.strictMode,
          steps: steps.map((st) => ({
            op: st.op ?? "process_messages",
            messages: st.messages,
            expectViewTree: st.expectViewTree,
            expectAccessibilityTree: st.expectAccessibilityTree,
          })),
        });
      } else {
        active.push(tc);
      }
    }
  }
  if (legacyRejectionCases.length !== LEGACY_REJECTION_CASES.size) {
    throw new Error(
      `[conformance] Legacy rejection cases missing from pinned corpus: ${[...LEGACY_REJECTION_CASES].join(", ")}`,
    );
  }

  // Staging bundle imported statically by conformance/conformance.test.tsx under nsh test.
  const buildDir = resolve(REPO_ROOT, "node_modules/.gen-ui-conformance-build");
  mkdirSync(buildDir, { recursive: true });
  const casesInputPath = resolve(buildDir, "cases-input.json");
  const outboundEnvelopesPath = resolve(buildDir, "outbound-envelopes.json");

  writeFileSync(
    casesInputPath,
    JSON.stringify({
      basicCatalogDoc,
      adapterCases: activeAdapterCases,
      accessibilityCases: activeAccessibilityCases,
      legacyRejectionCases,
    }),
    "utf8",
  );

  const manifestPath = resolve(manifestDir, `${DEFAULT_HARNESS}-${process.pid}.jsonl`);
  const matrixPath = resolve(outputDir, "matrix.md");
  const recordPath = resolve(outputDir, "executed-case-record.json");
  const summaryPath = resolve(outputDir, "summary.md");

  const nshBin = process.env.NSH_BIN || "nsh";
  const pythonBin = process.env.GEN_UI_CONFORMANCE_PYTHON || "python3";

  const nshResult = spawnSync(nshBin, ["test", "conformance.test.tsx"], {
    cwd: HERE,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (nshResult.error) {
    console.error(`[conformance] Failed to spawn NSH runner (${nshBin}): ${nshResult.error.message}`);
  }

  const executedReports = [];
  for (const line of `${nshResult.stdout ?? ""}\n${nshResult.stderr ?? ""}`.split(/\r?\n/)) {
    if (line.startsWith("CONFORMANCE_CASE_JSON:")) {
      executedReports.push(JSON.parse(line.slice("CONFORMANCE_CASE_JSON:".length)));
    } else if (line.trim().length > 0) {
      process.stdout.write(`${line}\n`);
    }
  }

  // Strict upstream executed-case manifest JSONL (additionalProperties: false).
  const manifestRecords = executedReports.map((r) => ({
    harness: r.harness,
    suite: r.suite,
    case: r.case,
    status: r.status,
    ...(r.reason ? { reason: r.reason } : {}),
  }));
  const manifestContent =
    manifestRecords.length > 0 ? manifestRecords.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
  writeFileSync(manifestPath, manifestContent, "utf8");

  if (process.env.A2UI_CONFORMANCE_MANIFEST_DIR) {
    const extDir = resolve(process.env.A2UI_CONFORMANCE_MANIFEST_DIR);
    mkdirSync(extDir, { recursive: true });
    writeFileSync(resolve(extDir, `${DEFAULT_HARNESS}-${process.pid}.jsonl`), manifestContent, "utf8");
  }

  // Flatten captured outbound envelopes for schema validation against specification/v1_0/json/renderer_to_agent.json.
  const allOutboundEnvelopes = [];
  for (const r of executedReports) {
    for (const item of r.outboundEnvelopes ?? []) {
      allOutboundEnvelopes.push({
        suite: r.suite,
        case: r.case,
        step: item.step,
        index: item.index,
        envelope: item.envelope,
      });
    }
  }
  writeFileSync(outboundEnvelopesPath, JSON.stringify(allOutboundEnvelopes, null, 2) + "\n", "utf8");

  // Track unsupported-check registry usage so stale entries fail closed.
  const unsupportedCounts = Object.fromEntries(Object.keys(UNSUPPORTED_CHECKS).map((k) => [k, 0]));
  let failedCases = 0;
  let passedCases = 0;
  let skippedCases = 0;
  let xfailedCases = 0;
  let directPassed = 0;
  let legacyTwinPassed = 0;
  let totalUnsupportedOccurrences = 0;

  for (const r of executedReports) {
    if (r.status === "passed") {
      passedCases += 1;
      if (r.executionMode === "direct") directPassed += 1;
      else legacyTwinPassed += 1;
    } else if (r.status === "failed") {
      failedCases += 1;
    } else if (r.status === "skipped") {
      skippedCases += 1;
    } else if (r.status === "xfailed") {
      xfailedCases += 1;
    }

    for (const u of r.unsupportedChecks ?? []) {
      totalUnsupportedOccurrences += 1;
      if (Object.hasOwn(unsupportedCounts, u.key)) {
        unsupportedCounts[u.key] += 1;
      }
    }

    const assertionSummary =
      r.assertions.length > 0
        ? r.assertions.map((a) => `${a.kind}:${a.status}${a.detail ? `(${a.detail})` : ""}`).join(", ")
        : r.status === "skipped"
          ? `skipped(${r.reason})`
          : "none";
    const unsupportedSummary =
      r.unsupportedChecks.length > 0
        ? r.unsupportedChecks.map((u) => `step[${u.step}].${u.kind}[${u.rules.join(",")}]`).join("; ")
        : "none";
    console.log(
      `[conformance] ${r.status.toUpperCase()} ${r.suite}#${r.case} (${r.executionMode}) | assertions: ${assertionSummary} | unsupported: ${unsupportedSummary}`,
    );
  }

  const staleUnsupportedKeys = Object.entries(unsupportedCounts)
    .filter(([, count]) => count === 0)
    .map(([key]) => key);

  const verification = verifyConformanceRecord({
    a2uiRoot,
    manifestDir,
    harness: DEFAULT_HARNESS,
    suites: DEFAULT_SUITES,
    allowedSkipsPath,
    matrixOut: matrixPath,
    outboundEnvelopesPath,
    pythonBin,
  });

  for (const err of verification.skipPolicy.errors) {
    console.error(`[conformance] ${err.code}: ${err.message}`);
  }
  if (verification.outboundSchema?.stdout) process.stdout.write(verification.outboundSchema.stdout);
  if (verification.outboundSchema?.stderr) process.stderr.write(verification.outboundSchema.stderr);
  if (verification.checker.stdout) process.stdout.write(verification.checker.stdout);
  if (verification.checker.stderr) process.stderr.write(verification.checker.stderr);
  if (verification.checker.matrixMarkdown) process.stdout.write(verification.checker.matrixMarkdown);

  const nshExitCode = nshResult.error ? 1 : (nshResult.status ?? 1);
  if (staleUnsupportedKeys.length > 0) {
    console.error(
      `[conformance] STALE_UNSUPPORTED_CHECKS: registered unsupported entries matched zero cases: ${staleUnsupportedKeys.join(", ")}`,
    );
  }

  const exitCode =
    nshExitCode !== 0
      ? nshExitCode
      : failedCases > 0
        ? 1
        : staleUnsupportedKeys.length > 0
          ? 1
          : !verification.ok
            ? verification.exitCode || 1
            : 0;

  const pendingValidation = collectPendingValidationCases(a2uiRoot);

  const record = {
    schemaVersion: "1.0",
    harness: DEFAULT_HARNESS,
    upstream: {
      repo: PINNED_A2UI.repo,
      commit: PINNED_A2UI.commit,
      shortCommit: PINNED_A2UI.shortCommit,
    },
    executedAt: new Date().toISOString(),
    platform: {
      os: platform(),
      arch: arch(),
      node: process.version,
      nsh: readToolVersion(nshBin, ["--version"]),
      python: readToolVersion(pythonBin, ["--version"]),
    },
    exitCode,
    nshRunner: {
      bin: nshBin,
      exitCode: nshExitCode,
      error: nshResult.error ? nshResult.error.message : null,
    },
    skipPolicy: {
      allowedSkipsPath: relative(REPO_ROOT, allowedSkipsPath),
      upstreamAllowedReasons: UPSTREAM_ALLOWED_SKIP_REASONS,
      entriesCount: verification.skipPolicy.entriesCount,
      matchedReasons: verification.skipPolicy.matchedReasons,
      ok: verification.skipPolicy.ok,
      errors: verification.skipPolicy.errors,
    },
    outboundSchema: {
      schema: "specification/v1_0/json/renderer_to_agent.json",
      validatedCount: allOutboundEnvelopes.length,
      ok: verification.outboundSchema ? verification.outboundSchema.ok : false,
      exitCode: verification.outboundSchema ? verification.outboundSchema.exitCode : null,
      stderr: verification.outboundSchema?.stderr ?? "",
    },
    checker: {
      script: "conformance/scripts/check_executed_cases.py",
      invoked: verification.checker.invoked,
      exitCode: verification.checker.exitCode,
      stdout: verification.checker.stdout,
      stderr: verification.checker.stderr,
      matrixMarkdown: verification.checker.matrixMarkdown,
    },
    unsupportedChecksRegistry: Object.values(UNSUPPORTED_CHECKS).map((def) => ({
      key: def.key,
      kind: def.kind,
      reason: def.reason,
      matchedOccurrences: unsupportedCounts[def.key] ?? 0,
    })),
    staleUnsupportedKeys,
    executedSuites: [...DEFAULT_SUITES],
    summary: {
      executedTotal: executedReports.length,
      passed: passedCases,
      failed: failedCases,
      skipped: skippedCases,
      xfailed: xfailedCases,
      directPassed,
      strictV1LegacyRejectedCanonicalTwinPassed: legacyTwinPassed,
      unsupportedCheckOccurrences: totalUnsupportedOccurrences,
      pendingValidationCases: pendingValidation.totalCases,
    },
    cases: executedReports.map((r) => ({
      harness: r.harness,
      suite: r.suite,
      case: r.case,
      protocolVersion: r.protocolVersion,
      action: r.action,
      executionMode: r.executionMode,
      status: r.status,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.error ? { error: r.error } : {}),
      assertions: r.assertions,
      unsupportedChecks: r.unsupportedChecks,
      outboundEnvelopesValidated: (r.outboundEnvelopes ?? []).length,
    })),
    pending: {
      validation: pendingValidation,
    },
  };

  writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n", "utf8");
  writeFileSync(summaryPath, renderSummaryMarkdown(record), "utf8");
  console.log(`[conformance] Executed-case record written to ${recordPath}`);
  console.log(`[conformance] Manifest JSONL written to ${manifestPath}`);
  console.log(`[conformance] Summary Markdown written to ${summaryPath}`);

  process.exit(exitCode);
}

main();
