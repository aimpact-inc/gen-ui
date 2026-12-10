import { readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";

/**
 * The five skip reasons listed in upstream a2ui-project/a2ui@5086aa3
 * conformance/allowed_skips.yaml:29-34. Behavior the SDK is meant to have
 * and lacks is a gap to fix, never an allowed skip reason.
 */
export const UPSTREAM_ALLOWED_SKIP_REASONS = Object.freeze([
  "a protocol version the SDK does not implement",
  "a suite another harness runs",
  "an API that belongs to another SDK",
  "a design the SDK deliberately differs in",
  "one of two cases that state one rule for two designs, where the harness runs the other",
]);

/** Keys permitted per entry by upstream check_executed_cases.py#ALLOWED_SKIP_KEYS. */
export const ALLOWED_SKIP_ENTRY_KEYS = Object.freeze(["cases", "protocolVersions", "suites", "why"]);
const ALLOWED_SKIP_ENTRY_KEY_SET = new Set(ALLOWED_SKIP_ENTRY_KEYS);

function normalizeCommentParagraph(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^#\s?/, "").trim())
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Verifies that the pinned upstream allowed_skips.yaml header still states the exact
 * five skip reasons enforced by UPSTREAM_ALLOWED_SKIP_REASONS, preventing silent drift.
 */
export function assertUpstreamSkipReasonListMatches(upstreamAllowedSkipsPath) {
  const raw = readFileSync(upstreamAllowedSkipsPath, "utf8");
  const normalized = normalizeCommentParagraph(raw);
  const missing = UPSTREAM_ALLOWED_SKIP_REASONS.filter((reason) => !normalized.includes(reason));
  if (missing.length > 0) {
    throw new Error(
      `UPSTREAM_SKIP_POLICY_DRIFT: ${upstreamAllowedSkipsPath} no longer lists expected skip reasons: ${missing.join("; ")}`,
    );
  }
}

/**
 * Returns the matched canonical upstream skip reason when `text` begins with one of
 * UPSTREAM_ALLOWED_SKIP_REASONS (optionally followed by `: <detail>` or `. <detail>`),
 * or `null` otherwise. Matching is anchored at the start so arbitrary reasons cannot
 * smuggle an upstream phrase mid-sentence.
 */
export function matchUpstreamSkipReason(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const lowered = trimmed.toLowerCase();
  for (const canonical of UPSTREAM_ALLOWED_SKIP_REASONS) {
    const prefix = canonical.toLowerCase();
    if (!lowered.startsWith(prefix)) continue;
    const rest = trimmed.slice(canonical.length);
    if (rest.length === 0) return canonical;
    if ((rest.startsWith(":") || rest.startsWith(".")) && rest.slice(1).trim().length > 0) {
      return canonical;
    }
  }
  return null;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Wildcard metacharacters interpreted by upstream check_executed_cases.py
// (_glob_to_regex for `suites` and fnmatchcase for `cases`).
const WILDCARD_CHAR_RE = /[*?[\]]/;

function validateNonEmptyStringList(value, field, where, errors, { rejectWildcards = false } = {}) {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push({
      code: "INVALID_ALLOWED_SKIPS_SCHEMA",
      where,
      message: `${where} \`${field}\` must be a non-empty list of strings`,
    });
    return;
  }
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      errors.push({
        code: "INVALID_ALLOWED_SKIPS_SCHEMA",
        where,
        message: `${where} \`${field}\` entries must be non-empty strings`,
      });
      return;
    }
    if (rejectWildcards && WILDCARD_CHAR_RE.test(item)) {
      errors.push({
        code: "SKIP_AUTHORIZATION_WILDCARD_FORBIDDEN",
        where,
        message: `${where} \`${field}\` entry ${JSON.stringify(item)} contains wildcard characters; literal suite and case names are required`,
      });
    }
  }
}

/**
 * Validates `allowedSkipsPath` against both upstream's schema (check_executed_cases.py)
 * and upstream's listed skip reasons (conformance/allowed_skips.yaml:29-34).
 */
export function validateAllowedSkipsFile(allowedSkipsPath, upstreamAllowedSkipsPath, harness = "gen-ui-nsh") {
  assertUpstreamSkipReasonListMatches(upstreamAllowedSkipsPath);

  const errors = [];
  let data;
  try {
    data = YAML.parse(readFileSync(allowedSkipsPath, "utf8")) ?? {};
  } catch (err) {
    return {
      ok: false,
      entriesCount: 0,
      matchedReasons: [],
      errors: [
        {
          code: "INVALID_ALLOWED_SKIPS_SCHEMA",
          where: allowedSkipsPath,
          message: `Failed to parse YAML: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  if (!isPlainObject(data)) {
    return {
      ok: false,
      entriesCount: 0,
      matchedReasons: [],
      errors: [
        {
          code: "INVALID_ALLOWED_SKIPS_SCHEMA",
          where: allowedSkipsPath,
          message: `${allowedSkipsPath} must map harness names to lists of entries`,
        },
      ],
    };
  }

  let entriesCount = 0;
  const matchedReasons = [];

  if (!Object.hasOwn(data, harness)) {
    errors.push({
      code: "INVALID_ALLOWED_SKIPS_SCHEMA",
      where: `${allowedSkipsPath}#${harness}`,
      message: `${allowedSkipsPath} must declare an explicit list for harness \`${harness}\``,
    });
  }

  for (const [key, rawEntries] of Object.entries(data)) {
    if (!Array.isArray(rawEntries)) {
      errors.push({
        code: "INVALID_ALLOWED_SKIPS_SCHEMA",
        where: `${allowedSkipsPath}#${key}`,
        message: `${allowedSkipsPath} ${key} must be a list of entries`,
      });
      continue;
    }
    rawEntries.forEach((raw, index) => {
      const where = `${allowedSkipsPath} ${key}[${index}]`;
      if (!isPlainObject(raw)) {
        errors.push({
          code: "INVALID_ALLOWED_SKIPS_SCHEMA",
          where,
          message: `${where} must be a mapping holding only ${ALLOWED_SKIP_ENTRY_KEYS.join(", ")}`,
        });
        return;
      }
      const extraKeys = Object.keys(raw).filter((k) => !ALLOWED_SKIP_ENTRY_KEY_SET.has(k));
      if (extraKeys.length > 0) {
        errors.push({
          code: "INVALID_ALLOWED_SKIPS_SCHEMA",
          where,
          message: `${where} contains unsupported keys: ${extraKeys.join(", ")} (allowed: ${ALLOWED_SKIP_ENTRY_KEYS.join(", ")})`,
        });
      }
      validateNonEmptyStringList(raw.suites, "suites", where, errors, { rejectWildcards: true });
      if (raw.cases === undefined || (Array.isArray(raw.cases) && raw.cases.length === 0)) {
        errors.push({
          code: "SKIP_AUTHORIZATION_REQUIRES_LITERAL_CASES",
          where,
          message: `${where} must list explicit literal \`cases\` (suite-only skip authorizations are forbidden)`,
        });
      } else {
        validateNonEmptyStringList(raw.cases, "cases", where, errors, { rejectWildcards: true });
      }
      if (raw.protocolVersions !== undefined) {
        validateNonEmptyStringList(raw.protocolVersions, "protocolVersions", where, errors);
      }
      if (typeof raw.why !== "string" || raw.why.trim().length === 0) {
        errors.push({
          code: "INVALID_ALLOWED_SKIPS_SCHEMA",
          where,
          message: `${where} needs a non-empty \`why\``,
        });
      } else {
        const matched = matchUpstreamSkipReason(raw.why);
        if (!matched) {
          errors.push({
            code: "SKIP_REASON_NOT_UPSTREAM_LISTED",
            where,
            message: `${where} \`why\` is not in upstream's listed skip reasons: ${JSON.stringify(raw.why)}`,
          });
        } else if (key === harness) {
          matchedReasons.push({ index, reasonCategory: matched, why: raw.why.trim() });
        }
      }
      if (key === harness) entriesCount += 1;
    });
  }

  return {
    ok: errors.length === 0,
    entriesCount,
    matchedReasons,
    errors,
  };
}

/**
 * Checks every `skipped` record for `harness` across `*.jsonl` files in `manifestDir`
 * to ensure its `reason` also states one of upstream's listed skip reasons.
 */
export function validateManifestSkipReasons(manifestDir, harness = "gen-ui-nsh") {
  const errors = [];
  let checkedSkipped = 0;

  let stats;
  try {
    stats = statSync(manifestDir);
  } catch {
    return { ok: true, checkedSkipped: 0, errors: [] };
  }
  if (!stats.isDirectory()) return { ok: true, checkedSkipped: 0, errors: [] };

  const files = readdirSync(manifestDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort();

  for (const name of files) {
    const filePath = resolve(manifestDir, name);
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    lines.forEach((rawLine, idx) => {
      const line = rawLine.trim();
      if (!line) return;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        // Malformed JSON is reported by upstream check_executed_cases.py as INVALID_RECORD.
        return;
      }
      if (!isPlainObject(rec) || rec.harness !== harness || rec.status !== "skipped") return;
      checkedSkipped += 1;
      const where = `${name}:${idx + 1} (${rec.suite}#${rec.case})`;
      if (!matchUpstreamSkipReason(rec.reason)) {
        errors.push({
          code: "MANIFEST_SKIP_REASON_NOT_UPSTREAM_LISTED",
          where,
          message: `${where} skipped with a reason not in upstream's list: ${JSON.stringify(rec.reason)}`,
        });
      }
    });
  }

  return {
    ok: errors.length === 0,
    checkedSkipped,
    errors,
  };
}
