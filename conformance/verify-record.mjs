import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAllowedSkipsFile, validateManifestSkipReasons } from "./skip-policy.mjs";
import { ensurePinnedA2ui } from "./upstream.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HARNESS = "gen-ui-nsh";
export const DEFAULT_SUITES = Object.freeze([
  "core/adapter_conformance.yaml",
  "core/accessibility.yaml",
]);

/**
 * Verifies an executed-case manifest directory against:
 *   1. Upstream allowed_skips.yaml schema AND upstream-listed skip reasons (conformance/skip-policy.mjs);
 *   2. Upstream a2ui@5086aa3 conformance/scripts/check_executed_cases.py (exact exit status propagated);
 *   3. Optional outbound envelope schema check against specification/v1_0/json/renderer_to_agent.json.
 */
export function verifyConformanceRecord(options) {
  const a2uiRoot = options.a2uiRoot ?? ensurePinnedA2ui();
  const conformanceRoot = resolve(a2uiRoot, "conformance");
  const upstreamAllowedSkipsPath = resolve(conformanceRoot, "allowed_skips.yaml");
  const checkerScript = resolve(conformanceRoot, "scripts/check_executed_cases.py");
  const harness = options.harness ?? DEFAULT_HARNESS;
  const suites = options.suites ?? DEFAULT_SUITES;
  const manifestDir = resolve(options.manifestDir);
  const allowedSkipsPath = resolve(options.allowedSkipsPath ?? resolve(HERE, "allowed_skips.yaml"));
  const matrixOut = options.matrixOut ? resolve(options.matrixOut) : null;
  const outboundEnvelopesPath = options.outboundEnvelopesPath ? resolve(options.outboundEnvelopesPath) : null;
  const pythonBin = options.pythonBin ?? process.env.GEN_UI_CONFORMANCE_PYTHON ?? "python3";

  const skipFileCheck = validateAllowedSkipsFile(allowedSkipsPath, upstreamAllowedSkipsPath, harness);
  const manifestSkipCheck = validateManifestSkipReasons(manifestDir, harness);
  const policyErrors = [...skipFileCheck.errors, ...manifestSkipCheck.errors];

  if (policyErrors.length > 0) {
    return {
      ok: false,
      exitCode: 1,
      skipPolicy: {
        ok: false,
        entriesCount: skipFileCheck.entriesCount,
        matchedReasons: skipFileCheck.matchedReasons,
        checkedSkippedManifestRecords: manifestSkipCheck.checkedSkipped,
        errors: policyErrors,
      },
      outboundSchema: null,
      checker: {
        invoked: false,
        exitCode: null,
        args: [],
        stdout: "",
        stderr: "",
        matrixMarkdown: null,
      },
    };
  }

  let outboundSchema = null;
  if (outboundEnvelopesPath !== null) {
    const outboundScript = resolve(HERE, "validate_outbound.py");
    const outboundRes = spawnSync(
      pythonBin,
      [outboundScript, "--a2ui-root", a2uiRoot, "--envelopes-json", outboundEnvelopesPath],
      { encoding: "utf8" },
    );
    if (outboundRes.error) {
      return {
        ok: false,
        exitCode: 1,
        skipPolicy: {
          ok: true,
          entriesCount: skipFileCheck.entriesCount,
          matchedReasons: skipFileCheck.matchedReasons,
          checkedSkippedManifestRecords: manifestSkipCheck.checkedSkipped,
          errors: [],
        },
        outboundSchema: {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Failed to invoke Python outbound validator (${pythonBin}): ${outboundRes.error.message}`,
        },
        checker: {
          invoked: false,
          exitCode: null,
          args: [],
          stdout: "",
          stderr: "",
          matrixMarkdown: null,
        },
      };
    }
    outboundSchema = {
      ok: outboundRes.status === 0,
      exitCode: outboundRes.status ?? 1,
      stdout: outboundRes.stdout ?? "",
      stderr: outboundRes.stderr ?? "",
    };
  }

  const checkerArgs = [
    checkerScript,
    "--conformance-root",
    conformanceRoot,
    "--manifest-dir",
    manifestDir,
    "--harness",
    harness,
    "--corpus",
    "adapter",
    ...suites.flatMap((suite) => ["--only", suite]),
    "--allowed-skips",
    allowedSkipsPath,
    ...(matrixOut ? ["--matrix-out", matrixOut] : []),
  ];

  // Invoke upstream check_executed_cases.py directly and propagate its exact exit status with no retry/fallback.
  const checkRes = spawnSync(pythonBin, checkerArgs, { encoding: "utf8" });
  if (checkRes.error) {
    return {
      ok: false,
      exitCode: 1,
      skipPolicy: {
        ok: true,
        entriesCount: skipFileCheck.entriesCount,
        matchedReasons: skipFileCheck.matchedReasons,
        checkedSkippedManifestRecords: manifestSkipCheck.checkedSkipped,
        errors: [],
      },
      outboundSchema,
      checker: {
        invoked: true,
        exitCode: 1,
        args: checkerArgs,
        stdout: "",
        stderr: `Failed to invoke Python checker (${pythonBin}): ${checkRes.error.message}`,
        matrixMarkdown: null,
      },
    };
  }

  const checkerExitCode = checkRes.status ?? 1;
  const matrixMarkdown = matrixOut && existsSync(matrixOut) ? readFileSync(matrixOut, "utf8") : null;
  const outboundOk = outboundSchema === null || outboundSchema.ok;
  const ok = checkerExitCode === 0 && outboundOk;
  const exitCode = checkerExitCode !== 0 ? checkerExitCode : outboundOk ? 0 : outboundSchema.exitCode;

  return {
    ok,
    exitCode,
    skipPolicy: {
      ok: true,
      entriesCount: skipFileCheck.entriesCount,
      matchedReasons: skipFileCheck.matchedReasons,
      checkedSkippedManifestRecords: manifestSkipCheck.checkedSkipped,
      errors: [],
    },
    outboundSchema,
    checker: {
      invoked: true,
      exitCode: checkerExitCode,
      args: checkerArgs,
      stdout: checkRes.stdout ?? "",
      stderr: checkRes.stderr ?? "",
      matrixMarkdown,
    },
  };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--manifest-dir" && next) {
      out.manifestDir = next;
      i += 1;
    } else if (flag === "--allowed-skips" && next) {
      out.allowedSkipsPath = next;
      i += 1;
    } else if (flag === "--matrix-out" && next) {
      out.matrixOut = next;
      i += 1;
    } else if (flag === "--outbound-envelopes" && next) {
      out.outboundEnvelopesPath = next;
      i += 1;
    } else if (flag === "--harness" && next) {
      out.harness = next;
      i += 1;
    } else if (flag === "--a2ui-root" && next) {
      out.a2uiRoot = next;
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`);
    }
  }
  if (!out.manifestDir) {
    throw new Error("Missing required --manifest-dir <dir>");
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const result = verifyConformanceRecord(cli);
    for (const err of result.skipPolicy.errors) {
      console.error(`${err.code}: ${err.message}`);
    }
    if (result.outboundSchema?.stdout) process.stdout.write(result.outboundSchema.stdout);
    if (result.outboundSchema?.stderr) process.stderr.write(result.outboundSchema.stderr);
    if (result.checker.stdout) process.stdout.write(result.checker.stdout);
    if (result.checker.stderr) process.stderr.write(result.checker.stderr);
    process.exit(result.exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}
