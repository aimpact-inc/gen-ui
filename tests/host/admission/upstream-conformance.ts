import {
  ADMISSION_ERROR_CODES,
  A2uiV1MessageValidator,
  registerV1Catalog,
  validateCommonType,
  type A2uiMessageValidationError,
  type CatalogDefinition,
  type CommonTypeName,
  type RegisteredCatalog,
  type ValidationConfig,
} from "../../../packages/host/src/index.ts";
import type { SuiteReport, TestCaseResult } from "./admission-suite.ts";

export interface CommonTypesCase {
  readonly name: string;
  readonly action: string;
  readonly protocolVersion: string;
  readonly definition?: string;
  readonly steps?: readonly {
    readonly value: unknown;
    readonly expectError?: unknown;
  }[];
}

export interface ValidatorStep {
  readonly messages?: unknown;
  readonly expectError?:
    | string
    | {
        readonly category?: string;
        readonly path?: string;
        readonly message?: string;
        readonly surfaceId?: string;
        readonly rendererError?: {
          readonly error?: { readonly path?: string; readonly message?: string };
        };
      };
}

export interface ValidatorCase {
  readonly name: string;
  readonly action: string;
  readonly protocolVersion: string;
  readonly strictMode?: boolean;
  readonly catalogPaths?: readonly string[];
  readonly catalog?: Record<string, unknown>;
  readonly catalogs?: readonly Record<string, unknown>[];
  readonly steps?: readonly ValidatorStep[];
  readonly messages?: unknown;
  readonly validationConfig?: ValidationConfig;
  readonly expectError?: ValidatorStep["expectError"];
}

export interface UpstreamConformanceFixtures {
  readonly commonTypesCases: readonly CommonTypesCase[];
  readonly validatorCases: readonly ValidatorCase[];
  readonly messageProcessorCases: readonly ValidatorCase[];
  readonly catalogsByRelPath: Readonly<Record<string, CatalogDefinition>>;
}

const CLOSED_ERROR_SET: ReadonlySet<string> = new Set(ADMISSION_ERROR_CODES);

// Upstream message_processor_v1_0.yaml cases that explicitly test pre-1.0 versions, wrapped/nested
// batches, or legacy bare-mixin transition fallback (ADR-068 D3/D4 forbids all compatibility paths).
const STRICT_V1_INTENTIONAL_REJECTIONS = new Set([
  "test_batch_message_array_and_wrapper",
  "test_v091_version_string_compatibility",
  "test_v10_update_components_stores_component_metadata",
  "test_v10_update_components_replaces_component_metadata",
  "test_v10_update_components_omitted_metadata_clears_component_metadata",
  "test_v10_legacy_catalog_id_routes_by_default_catalog_schema",
  "test_v10_legacy_catalog_id_routes_when_target_declares_non_string_catalog_id",
  "test_v10_inline_catalog_id_and_metadata_standard_only_beside_inline_id",
  "test_v10_at_prefixed_envelope_coexists_with_custom_component_properties",
  "test_v10_custom_envelope_properties_declared_in_combiner_branches",
]);

// Upstream message_processor_v1_0.yaml cases whose fixtures still write legacy bare `catalogId` on
// component objects while testing v1.0 multi-catalog / function-call semantics. We assert BOTH:
//   (1) strict v1.0 rejects the raw legacy bare-`catalogId` fixture (zero compatibility fallback), AND
//   (2) rewriting ONLY component-level `catalogId` -> `@catalogId` satisfies the exact upstream expectation.
const LEGACY_COMPONENT_CATALOG_ID_TWIN_CASES = new Set([
  "test_v10_component_catalog_override",
  "test_v10_components_naming_catalogs_on_surface_without_default",
  "test_v10_component_from_named_catalog_with_closed_schema_accepted",
  "test_v10_function_call_without_catalog_id_uses_surface_default",
  "test_v10_index_function_on_surface_without_default",
  "test_v10_component_update_without_catalog_id_uses_surface_default",
  "test_v10_calls_in_lists_naming_their_catalog",
  "test_v10_update_components_mismatched_catalog_protocol_version_error",
  "test_v10_function_call_without_catalog_id_on_surface_without_default_errors",
  "test_v10_component_update_without_catalog_id_on_surface_without_default_errors",
  "test_v10_nested_call_in_args_on_surface_without_default_errors",
  "test_v10_call_in_index_args_on_surface_without_default_errors",
  "test_v10_call_in_list_without_catalog_id_uses_surface_default",
  "test_v10_call_in_list_with_invalid_args_errors",
  "test_v10_call_without_catalog_id_on_surface_without_default_errors_without_strict_mode",
  "test_v10_component_naming_catalog_is_checked_against_that_catalog",
]);

function rewriteComponentBareCatalogIdToAt(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map((msg) => {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return msg;
    const out: Record<string, unknown> = { ...(msg as Record<string, unknown>) };
    for (const op of ["createSurface", "updateComponents"] as const) {
      const body = out[op];
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const bodyRec = body as Record<string, unknown>;
        if (Array.isArray(bodyRec.components)) {
          out[op] = {
            ...bodyRec,
            components: bodyRec.components.map((comp) => {
              if (!comp || typeof comp !== "object" || Array.isArray(comp)) return comp;
              const rec = comp as Record<string, unknown>;
              if (!Object.hasOwn(rec, "catalogId") || Object.hasOwn(rec, "@catalogId")) return comp;
              const { catalogId, ...rest } = rec;
              return { ...rest, "@catalogId": catalogId };
            }),
          };
        }
      }
    }
    return out;
  });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function registerFixtureCatalog(raw: Record<string, unknown>): RegisteredCatalog {
  const withVersion =
    raw.protocolVersion === undefined ? { ...raw, protocolVersion: "1.0" } : raw;
  const reg = registerV1Catalog(withVersion);
  if (!reg.ok) {
    throw new Error(
      `Fixture catalog "${String(raw.catalogId)}" failed registerV1Catalog: ${JSON.stringify(reg.errors)}`,
    );
  }
  return reg.catalog;
}

function normalizeLegacyBasicCatalogUrl(value: unknown, basicId: string): unknown {
  if (value === "https://a2ui.org/catalogs/basic/v1/catalog.json") {
    return basicId;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeLegacyBasicCatalogUrl(item, basicId));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeLegacyBasicCatalogUrl(v, basicId);
    }
    return out;
  }
  return value;
}

function buildCatalogMap(
  tc: ValidatorCase,
  catalogsByRelPath: Readonly<Record<string, CatalogDefinition>>,
  includeMessageProcessorAliases = false,
): { catalogs: Map<string, RegisteredCatalog>; basicCatalogId?: string } {
  const catalogs = new Map<string, RegisteredCatalog>();
  let basicCatalogId: string | undefined;

  for (const relPath of tc.catalogPaths ?? []) {
    if (relPath.includes("v0_9") || relPath.includes("v09")) continue;
    const doc = catalogsByRelPath[relPath];
    if (!doc) throw new Error(`Missing catalog fixture for path "${relPath}"`);
    const reg = registerFixtureCatalog(doc as unknown as Record<string, unknown>);
    catalogs.set(reg.catalogId, reg);
    if (relPath === "catalogs/basic/v1/catalog.json") {
      basicCatalogId = reg.catalogId;
    }
  }
  if (tc.catalog) {
    const reg = registerFixtureCatalog(tc.catalog);
    catalogs.set(reg.catalogId, reg);
  }
  for (const extra of tc.catalogs ?? []) {
    // Skip v0.9 test catalogs in v1.0-only registry so calls referencing them are rejected as unknown/incompatible.
    if (extra.protocolVersion && extra.protocolVersion !== "1.0") continue;
    const reg = registerFixtureCatalog(extra);
    catalogs.set(reg.catalogId, reg);
  }

  const basicDoc = catalogsByRelPath["catalogs/basic/v1/catalog.json"];
  // Some message_processor_v1_0 cases omit catalogPaths and expect the default basic v1.0 catalog,
  // or reference fixture shorthand IDs "test-catalog-v10" / "basic" for the loaded basic catalog.
  if (basicDoc && catalogs.size === 0) {
    const reg = registerFixtureCatalog(basicDoc as unknown as Record<string, unknown>);
    catalogs.set(reg.catalogId, reg);
    basicCatalogId = reg.catalogId;
  }
  if (includeMessageProcessorAliases && basicDoc) {
    for (const aliasId of ["test-catalog-v10", "basic"]) {
      if (!catalogs.has(aliasId)) {
        const cloned = registerFixtureCatalog({
          ...(basicDoc as unknown as Record<string, unknown>),
          catalogId: aliasId,
        });
        catalogs.set(aliasId, cloned);
      }
    }
  }
  return { catalogs, basicCatalogId };
}

function assertExpectedError(
  errors: readonly A2uiMessageValidationError[],
  expectError: NonNullable<ValidatorStep["expectError"]>,
  caseName: string,
): void {
  assert(errors.length > 0, `${caseName}: expected error but validation succeeded`);
  for (const err of errors) {
    assert(CLOSED_ERROR_SET.has(err.code), `${caseName}: non-closed error code "${err.code}"`);
  }
  if (typeof expectError === "string") {
    const combined = errors.map((e) => e.message).join(" | ");
    assert(
      combined.toLowerCase().includes(expectError.toLowerCase()),
      `${caseName}: expected message containing "${expectError}", got "${combined}"`,
    );
    return;
  }
  if (expectError.category === "RecursionError") {
    assert(
      errors.some((e) => e.category === "RecursionError"),
      `${caseName}: expected RecursionError category, got ${JSON.stringify(errors)}`,
    );
  }
  const expPath = expectError.path ?? expectError.rendererError?.error?.path;
  if (expPath && expPath.startsWith("/")) {
    const matchedPath = errors.some(
      (e) => e.pointer === expPath || e.pointer.startsWith(`${expPath}/`),
    );
    assert(
      matchedPath,
      `${caseName}: expected error pointer at "${expPath}", got ${JSON.stringify(errors.map((e) => ({ code: e.code, pointer: e.pointer, msg: e.message })))}`,
    );
  }
  if (expectError.message) {
    const combined = errors.map((e) => e.message).join(" | ");
    assert(
      combined.toLowerCase().includes(expectError.message.toLowerCase()),
      `${caseName}: expected message containing "${expectError.message}", got "${combined}"`,
    );
  }
}

export interface ExecutedCaseManifestRecord {
  readonly harness: string;
  readonly suite: string;
  readonly case: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly reason?: string;
}

export interface UpstreamConformanceReport extends SuiteReport {
  readonly manifestRecords: readonly ExecutedCaseManifestRecord[];
}

export const VALIDATION_CONFORMANCE_HARNESS = "gen-ui-host-validation";

/**
 * Executes upstream A2UI v1.0 conformance validation fixtures (`common_types.yaml`,
 * `validator_v1_0.yaml`, and strict v1.0 cases of `message_processor_v1_0.yaml`)
 * against `crates/gen-ui-host/src/admission/` across Node, Bun, and workerd.
 */
export function runUpstreamConformanceSuite(
  runtime: string,
  fixtures: UpstreamConformanceFixtures,
): UpstreamConformanceReport {
  const results: TestCaseResult[] = [];
  const manifestRecords: ExecutedCaseManifestRecord[] = [];
  const parityLog: string[] = [];

  function runCase(suite: string, caseName: string, fn: () => void): void {
    const label = `${suite.replace(/^core\//, "")}#${caseName}`;
    try {
      fn();
      results.push({ name: label, passed: true });
      manifestRecords.push({
        harness: VALIDATION_CONFORMANCE_HARNESS,
        suite,
        case: caseName,
        status: "passed",
      });
    } catch (err) {
      results.push({
        name: label,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
      manifestRecords.push({
        harness: VALIDATION_CONFORMANCE_HARNESS,
        suite,
        case: caseName,
        status: "failed",
      });
    }
  }

  // 1. core/common_types.yaml (all v1.0 validate_common_type cases)
  for (const tc of fixtures.commonTypesCases) {
    if (tc.protocolVersion !== "1.0") {
      manifestRecords.push({
        harness: VALIDATION_CONFORMANCE_HARNESS,
        suite: "core/common_types.yaml",
        case: tc.name,
        status: "skipped",
        reason: `gen-ui implements A2UI v1.0 only (protocolVersion "${String(tc.protocolVersion)}" is out of scope)`,
      });
      continue;
    }
    if (tc.action !== "validate_common_type") {
      manifestRecords.push({
        harness: VALIDATION_CONFORMANCE_HARNESS,
        suite: "core/common_types.yaml",
        case: tc.name,
        status: "skipped",
        reason: "gen-ui interprets A2UI v1.0 common_types directly rather than generating common_types.json from model classes",
      });
      continue;
    }
    runCase("core/common_types.yaml", tc.name, () => {
      const defName = tc.definition as CommonTypeName;
      (tc.steps ?? []).forEach((step, idx) => {
        const errs = validateCommonType(defName, step.value);
        for (const err of errs) {
          assert(CLOSED_ERROR_SET.has(err.code), `${tc.name}[${idx}]: non-closed code ${err.code}`);
        }
        if (step.expectError) {
          assert(
            errs.length > 0,
            `${tc.name}[${idx}]: expected rejection for ${JSON.stringify(step.value)}`,
          );
          parityLog.push(`ct:${tc.name}[${idx}]=>${errs[0]!.code}@${errs[0]!.pointer}`);
        } else {
          assert(
            errs.length === 0,
            `${tc.name}[${idx}]: expected acceptance for ${JSON.stringify(step.value)}, got ${JSON.stringify(errs)}`,
          );
          parityLog.push(`ct:${tc.name}[${idx}]=>ok`);
        }
      });
    });
  }

  // 2. core/validator_v1_0.yaml (all 50 cases)
  for (const tc of fixtures.validatorCases) {
    runCase("core/validator_v1_0.yaml", tc.name, () => {
      const { catalogs, basicCatalogId } = buildCatalogMap(tc, fixtures.catalogsByRelPath);
      const defaultCfg: ValidationConfig =
        tc.strictMode === false
          ? {
              allowOrphanComponents: true,
              allowDanglingReferences: true,
              allowMissingRoot: true,
              allowUnknownElements: true,
            }
          : {};
      const validator = new A2uiV1MessageValidator(catalogs, defaultCfg);

      for (let sIdx = 0; sIdx < (tc.steps ?? []).length; sIdx += 1) {
        const step = tc.steps![sIdx]!;
        const msgs = basicCatalogId
          ? normalizeLegacyBasicCatalogUrl(step.messages, basicCatalogId)
          : step.messages;
        const res = validator.validateMessages(msgs);
        if (step.expectError) {
          assert(!res.ok, `${tc.name}[${sIdx}]: expected failure`);
          assertExpectedError(res.errors, step.expectError, `${tc.name}[${sIdx}]`);
          parityLog.push(`val:${tc.name}[${sIdx}]=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
        } else {
          assert(
            res.ok,
            `${tc.name}[${sIdx}]: expected success, got ${!res.ok ? JSON.stringify(res.errors) : ""}`,
          );
          parityLog.push(`val:${tc.name}[${sIdx}]=>ok`);
        }
      }
    });
  }

  // 3. core/message_processor_v1_0.yaml (all process_messages & validate cases)
  for (const tc of fixtures.messageProcessorCases) {
    if (tc.action !== "process_messages" && tc.action !== "validate") {
      manifestRecords.push({
        harness: VALIDATION_CONFORMANCE_HARNESS,
        suite: "core/message_processor_v1_0.yaml",
        case: tc.name,
        status: "skipped",
        reason: `Renderer action "${tc.action}" belongs to the renderer runtime, not the UI-free Host validation entry`,
      });
      continue;
    }
    runCase("core/message_processor_v1_0.yaml", tc.name, () => {
      const { catalogs, basicCatalogId } = buildCatalogMap(tc, fixtures.catalogsByRelPath, true);
      const schemaLessInlineCatalogs =
        tc.strictMode === undefined &&
        Array.isArray(tc.catalogs) &&
        tc.catalogs.length > 0 &&
        tc.catalogs.every((c) => !c.components);
      const defaultCfg: ValidationConfig =
        tc.strictMode === false || schemaLessInlineCatalogs
          ? {
              allowOrphanComponents: true,
              allowDanglingReferences: true,
              allowMissingRoot: true,
              allowUnknownElements: true,
            }
          : tc.validationConfig ?? {};

      const steps: readonly (ValidatorStep & { readonly validationConfig?: ValidationConfig })[] =
        tc.steps && tc.steps.length > 0
          ? (tc.steps as readonly (ValidatorStep & { readonly validationConfig?: ValidationConfig })[])
          : [{ messages: tc.messages, expectError: tc.expectError, validationConfig: tc.validationConfig }];

      if (STRICT_V1_INTENTIONAL_REJECTIONS.has(tc.name)) {
        const validator = new A2uiV1MessageValidator(catalogs, defaultCfg);
        // Strict v1.0 has no pre-1.0 / wrapper / legacy bare-mixin compatibility path: at least one step MUST reject.
        let sawReject = false;
        for (const step of steps) {
          const msgs = basicCatalogId
            ? normalizeLegacyBasicCatalogUrl(step.messages, basicCatalogId)
            : step.messages;
          const res = validator.validateMessages(msgs, step.validationConfig);
          if (!res.ok) {
            sawReject = true;
            for (const err of res.errors) {
              assert(CLOSED_ERROR_SET.has(err.code), `${tc.name}: non-closed code ${err.code}`);
            }
            parityLog.push(`mp-strict-reject:${tc.name}=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
          }
        }
        assert(sawReject, `${tc.name}: strict v1.0 must reject legacy/wrapper/pre-1.0 compatibility fixture`);
        return;
      }

      if (LEGACY_COMPONENT_CATALOG_ID_TWIN_CASES.has(tc.name)) {
        // Phase A: raw legacy bare `catalogId` on a component MUST be rejected strictly.
        const rawValidator = new A2uiV1MessageValidator(catalogs, defaultCfg);
        let rawRejected = false;
        for (const step of steps) {
          if (step.messages === undefined) continue;
          const rawMsgs = basicCatalogId
            ? normalizeLegacyBasicCatalogUrl(step.messages, basicCatalogId)
            : step.messages;
          const rawRes = rawValidator.validateMessages(rawMsgs, step.validationConfig);
          if (!rawRes.ok) {
            rawRejected = true;
            for (const err of rawRes.errors) {
              assert(CLOSED_ERROR_SET.has(err.code), `${tc.name} (raw): non-closed code ${err.code}`);
            }
          }
        }
        assert(
          rawRejected,
          `${tc.name}: strict v1.0 must reject raw fixture carrying legacy bare component catalogId`,
        );

        // Phase B: canonical `@catalogId` twin MUST satisfy every step's exact upstream expectation.
        const twinValidator = new A2uiV1MessageValidator(catalogs, defaultCfg);
        for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
          const step = steps[sIdx]!;
          if (step.messages === undefined) continue;
          const normalized = basicCatalogId
            ? normalizeLegacyBasicCatalogUrl(step.messages, basicCatalogId)
            : step.messages;
          const twinMsgs = rewriteComponentBareCatalogIdToAt(normalized);
          const res = twinValidator.validateMessages(twinMsgs, step.validationConfig);
          if (step.expectError !== undefined) {
            assert(!res.ok, `${tc.name}[${sIdx}] (canonical @catalogId twin): expected failure`);
            assertExpectedError(res.errors, step.expectError, `${tc.name}[${sIdx}] (twin)`);
            parityLog.push(`mp-twin:${tc.name}[${sIdx}]=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
          } else {
            assert(
              res.ok,
              `${tc.name}[${sIdx}] (canonical @catalogId twin): expected success, got ${!res.ok ? JSON.stringify(res.errors) : ""}`,
            );
            parityLog.push(`mp-twin:${tc.name}[${sIdx}]=>ok`);
          }
        }
        return;
      }

      const validator = new A2uiV1MessageValidator(catalogs, defaultCfg);
      for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
        const step = steps[sIdx]!;
        if (step.messages === undefined) continue;
        const msgs = basicCatalogId
          ? normalizeLegacyBasicCatalogUrl(step.messages, basicCatalogId)
          : step.messages;
        const res = validator.validateMessages(msgs, step.validationConfig);

        // Some message_processor cases assert error via expect.errors instead of expectError.
        const stepRec = step as unknown as {
          expect?: { errors?: unknown[]; error?: unknown };
        };
        const tcRec = tc as unknown as {
          expect?: { errors?: unknown[]; error?: unknown };
        };
        const expectsErrors =
          step.expectError !== undefined ||
          (Array.isArray(stepRec.expect?.errors) && stepRec.expect!.errors.length > 0) ||
          (sIdx === steps.length - 1 &&
            Array.isArray(tcRec.expect?.errors) &&
            tcRec.expect!.errors.length > 0);

        if (expectsErrors) {
          assert(!res.ok, `${tc.name}[${sIdx}]: expected validation/integrity error`);
          for (const err of res.errors) {
            assert(CLOSED_ERROR_SET.has(err.code), `${tc.name}[${sIdx}]: non-closed code ${err.code}`);
          }
          if (
            step.expectError &&
            typeof step.expectError === "object" &&
            (step.expectError.category === "RecursionError" || step.expectError.category === "CatalogError")
          ) {
            const expCat = step.expectError.category;
            assert(
              res.errors.some((e) => e.category === expCat),
              `${tc.name}[${sIdx}]: expected category ${expCat}, got ${JSON.stringify(res.errors)}`,
            );
          }
          parityLog.push(`mp:${tc.name}[${sIdx}]=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
        } else {
          assert(
            res.ok,
            `${tc.name}[${sIdx}]: expected success, got ${!res.ok ? JSON.stringify(res.errors) : ""}`,
          );
          parityLog.push(`mp:${tc.name}[${sIdx}]=>ok`);
        }
      }
    });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    runtime,
    passed,
    failed,
    results,
    manifestRecords,
    parityFingerprint: parityLog.join("|"),
  };
}
