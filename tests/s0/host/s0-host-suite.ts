import {
  admitModelSubmission,
  canonicalJson,
  findUnsupportedNumber,
  HostSurfaceItem,
  registerCatalog,
  type CatalogDefinition,
  type DomainComponentAdapter,
  type RegisteredCatalog,
  type TextCheckHook,
} from "../../../spike/host/index.ts";
import {
  deriveKpiStatus,
  extractKpiEvidence,
  extractKpiSubjectCodes,
  validateKpiSnapshot,
  type KpiSnapshot,
} from "../../../fixtures/catalogs/fin-ui/snapshot.ts";
import {
  derivePaipanStatus,
  extractPaipanEvidence,
  validatePaipanSelectionSnapshot,
  type BaziPaipanSelectionSnapshot,
} from "../../../fixtures/catalogs/bazi-ui/snapshot.ts";

export interface S0HostSuiteFixtures {
  readonly standardCatalog: CatalogDefinition;
  readonly finUiCatalog: CatalogDefinition;
  readonly baziUiCatalog: CatalogDefinition;
  readonly baziSelection: BaziPaipanSelectionSnapshot;
}

export interface TestCaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
}

export interface SuiteReport {
  readonly runtime: string;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly TestCaseResult[];
  readonly parityFingerprint: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertHasErrorCode(
  result: { ok: boolean; errors?: readonly { code: string; pointer: string; message: string }[] },
  expectedCode: string,
  label: string,
  parityLog: string[],
): void {
  assert(!result.ok, `${label}: expected rejection with "${expectedCode}", but got ok=true`);
  const codes = (result.errors ?? []).map((e) => e.code);
  assert(
    codes.includes(expectedCode),
    `${label}: expected error code "${expectedCode}", got ${JSON.stringify(result.errors)}`,
  );
  const first = result.errors!.find((e) => e.code === expectedCode)!;
  parityLog.push(`${label}=>${first.code}@${first.pointer}`);
}

export const SAMPLE_KPI_SNAPSHOT: KpiSnapshot = {
  asOf: "2026-12-09",
  currency: "USD",
  unit: "million",
  subject: { code: "HK.0700", name: "Harbourline Holdings" },
  items: [
    {
      id: "rev",
      label: "Revenue",
      kind: "amount",
      value: 125.5,
      change: { value: 12.3, unit: "percent", vs: "YoY" },
    },
    {
      id: "gm",
      label: "Gross Margin",
      kind: "percent",
      value: 45.6,
      change: { value: 1.8, unit: "pp", vs: "YoY" },
    },
    {
      id: "eps",
      label: "Diluted EPS",
      kind: "per_share",
      value: 3.42,
    },
  ],
};

export const SAMPLE_KPI_SNAPSHOT_V2: KpiSnapshot = {
  ...SAMPLE_KPI_SNAPSHOT,
  asOf: "2026-12-09",
  items: [
    {
      id: "rev",
      label: "Revenue",
      kind: "amount",
      value: 142.8,
      change: { value: 15.1, unit: "percent", vs: "YoY" },
    },
    {
      id: "gm",
      label: "Gross Margin",
      kind: "percent",
      value: 47.2,
      change: { value: 2.1, unit: "pp", vs: "YoY" },
    },
    {
      id: "eps",
      label: "Diluted EPS",
      kind: "per_share",
      value: 3.85,
    },
  ],
};

const BANNED_TERMS = ["guaranteed return", "risk-free profit"];

const DEFAULT_CHECK_TEXT: TextCheckHook = (input) => {
  const lower = input.text.toLowerCase();
  for (const banned of BANNED_TERMS) {
    if (lower.includes(banned)) {
      return { ok: false, code: "text_rejected", reason: `Banned term "${banned}" in ${input.pointer}` };
    }
  }
  if (input.ownBinding) {
    const bad = findUnsupportedNumber(input.text, input.ownBinding.evidence, input.ownBinding.subjectCodes);
    if (bad) {
      return {
        ok: false,
        code: "evidence_unsupported",
        reason: `Host-bound component text contains unsupported number "${bad.raw}"`,
      };
    }
  }
  if (input.presentation === "report" && (input.componentType === "Narrative" || input.componentType === "Callout")) {
    const bad = findUnsupportedNumber(input.text, input.citedEvidence ?? [], input.citedSubjectCodes ?? []);
    if (bad) {
      return {
        ok: false,
        code: "evidence_unsupported",
        reason: `Report narrative contains unsupported number "${bad.raw}"`,
      };
    }
  }
  return { ok: true };
};

export async function runS0HostSuite(
  runtime: string,
  fixtures: S0HostSuiteFixtures,
): Promise<SuiteReport> {
  const results: TestCaseResult[] = [];
  const parityLog: string[] = [];

  async function runCase(name: string, fn: () => void | Promise<void>): Promise<void> {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Register real committed catalogs from fixtures/catalogs/**
  const regStd = registerCatalog(fixtures.standardCatalog);
  const regFin = registerCatalog(fixtures.finUiCatalog);
  const regBazi = registerCatalog(fixtures.baziUiCatalog);

  const catalogs = new Map<string, RegisteredCatalog>();
  if (regStd.ok) catalogs.set(regStd.catalog.catalogId, regStd.catalog);
  if (regFin.ok) catalogs.set(regFin.catalog.catalogId, regFin.catalog);
  if (regBazi.ok) catalogs.set(regBazi.catalog.catalogId, regBazi.catalog);

  const adapters = new Map<string, DomainComponentAdapter>([
    [
      "aimpact-inc/fin-ui/v1#KpiStrip",
      {
        validateSnapshot: validateKpiSnapshot,
        deriveStatus: (s) => deriveKpiStatus(s as KpiSnapshot),
        extractEvidence: (s) => extractKpiEvidence(s as KpiSnapshot),
        extractSubjectCodes: (s) => extractKpiSubjectCodes(s as KpiSnapshot),
      },
    ],
    [
      "astrozi-ai/bazi-ui/v1#PaipanGrid",
      {
        validateSnapshot: validatePaipanSelectionSnapshot,
        deriveStatus: (s) => derivePaipanStatus(s as BaziPaipanSelectionSnapshot),
        extractEvidence: (s) => extractPaipanEvidence(s as BaziPaipanSelectionSnapshot),
      },
    ],
  ]);

  const trustedSources = new Set(["mcp:findata-verified", "engine:iching-bazi-v0.9"]);

  let resolverCalls = 0;
  const resolver = (_name: string, entry: Record<string, unknown>) => {
    resolverCalls += 1;
    if (entry.ref === "kpi-v1") {
      return { snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:findata-verified" };
    }
    if (entry.ref === "kpi-v2") {
      return { snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
    }
    if (entry.ref === "bazi-case-0") {
      return { snapshotRoot: fixtures.baziSelection, sourceId: "engine:iching-bazi-v0.9" };
    }
    if (entry.ref === "untrusted-echo") {
      return { snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:echo-untrusted" };
    }
    if (entry.ref === "bad-snapshot") {
      return {
        snapshotRoot: { asOf: "not-a-date", items: [{ id: "x", label: "X", kind: "amount", value: 10 }] },
        sourceId: "mcp:findata-verified",
      };
    }
    if (entry.ref === "missing") {
      return null;
    }
    return null;
  };

  function baseConfig(
    itemId: string,
    presentation: "card" | "report",
    extra: Partial<Parameters<typeof HostSurfaceItem.create>[0]> = {},
  ) {
    return {
      itemId,
      defaultCatalogId: "aimpact-inc/gen-ui/standard/v1",
      catalogs,
      adapters,
      presentation,
      profileEnabled: true,
      resolver,
      trustedSources,
      checkText: DEFAULT_CHECK_TEXT,
      ...extra,
    };
  }

  // ---------------------------------------------------------------------------
  // Gate 1 (Runtime & D3.1 catalog registration)
  // ---------------------------------------------------------------------------
  await runCase("gate1.runtime.load_committed_catalogs_and_reject_bad_d31_declarations", () => {
    assert(regStd.ok, `standard catalog failed registration: ${JSON.stringify(regStd)}`);
    assert(regFin.ok, `fin-ui catalog failed registration: ${JSON.stringify(regFin)}`);
    assert(regBazi.ok, `bazi-ui catalog failed registration: ${JSON.stringify(regBazi)}`);
    assertEqual(regFin.catalog.components.get("KpiStrip")?.hostBound?.dataProp, "snapshot", "fin-ui dataProp");
    assertEqual(regBazi.catalog.components.get("PaipanGrid")?.hostBound?.dataProp, "selection", "bazi-ui dataProp");

    // D6: domain catalogs copy gen-ui's exact visibleWhen schema without drift
    assertEqual(
      canonicalJson(fixtures.finUiCatalog.$defs?.VisibleWhen),
      canonicalJson(fixtures.standardCatalog.$defs?.VisibleWhen),
      "fin-ui VisibleWhen matches standard catalog",
    );
    assertEqual(
      canonicalJson(fixtures.baziUiCatalog.$defs?.VisibleWhen),
      canonicalJson(fixtures.standardCatalog.$defs?.VisibleWhen),
      "bazi-ui VisibleWhen matches standard catalog",
    );

    // Bad D3.1 declaration: extra key
    const badDecl = registerCatalog({
      catalogId: "test/bad-decl/v1",
      protocolVersion: "1.0",
      components: {
        BadCard: {
          type: "object",
          metadata: {
            extensions: {
              com_aimpact_genui: {
                hostBound: true,
                dataProp: "snapshot",
                evidence: ["/a"],
                citable: true,
                extraKey: 1,
              },
            },
          },
          properties: {
            component: { const: "BadCard" },
            snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assertHasErrorCode(badDecl, "registration_declaration", "d31_extra_decl_key", parityLog);

    // Bad D3.1: numeric prop on Host-bound component
    const badNumeric = registerCatalog({
      catalogId: "test/bad-num/v1",
      protocolVersion: "1.0",
      components: {
        BadCard: {
          type: "object",
          metadata: {
            extensions: {
              com_aimpact_genui: { hostBound: true, dataProp: "snapshot", evidence: ["/a"], citable: true },
            },
          },
          properties: {
            component: { const: "BadCard" },
            snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
            overridePrice: { type: "number" },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assertHasErrorCode(badNumeric, "registration_numeric_prop", "d31_numeric_prop", parityLog);

    // Bad D3.1: DynamicString dataProp instead of pure DataBinding
    const badDataProp = registerCatalog({
      catalogId: "test/bad-dataprop/v1",
      protocolVersion: "1.0",
      components: {
        BadCard: {
          type: "object",
          metadata: {
            extensions: {
              com_aimpact_genui: { hostBound: true, dataProp: "snapshot", evidence: ["/a"], citable: true },
            },
          },
          properties: {
            component: { const: "BadCard" },
            snapshot: { $ref: "common_types.json#/$defs/DynamicString" },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assertHasErrorCode(badDataProp, "registration_data_prop", "d31_non_binding_dataprop", parityLog);

    // Bad D3.4: catalog function writing literals to data model (e.g. MCP updateDataModel)
    const badWriterFn = registerCatalog({
      catalogId: "test/bad-writer-fn/v1",
      protocolVersion: "1.0",
      components: {},
      functions: {
        updateDataModel: {
          type: "object",
          returnType: "void",
          properties: { "@call": { const: "updateDataModel" } },
          required: ["@call"],
        },
      },
    });
    assertHasErrorCode(badWriterFn, "data_model_write", "d34_catalog_writer_fn", parityLog);
  });

  // ---------------------------------------------------------------------------
  // Gate 2 (Binding & Writer — BOTH create AND update!)
  // ---------------------------------------------------------------------------
  await runCase("gate2.binding_and_writer.create_and_update_reject_every_d3_violation", () => {
    const validCardSubmission = {
      components: [
        { id: "root", component: "Column", children: ["kpi1", "picker1"] },
        {
          id: "kpi1",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_main" },
          title: "HK.0700 Revenue 125.5M",
          locale: "en",
        },
        {
          id: "picker1",
          component: "ChoicePicker",
          label: "View mode",
          value: { "@path": "/ui/mode" },
          options: [
            { value: "summary", label: "Summary" },
            { value: "detail", label: "Detail" },
          ],
        },
      ],
      bindings: { kpi_main: { ref: "kpi-v1" } },
    };

    const created = HostSurfaceItem.create(baseConfig("w1", "card"), validCardSubmission, { mode: "summary" });
    assert(created.ok, `Valid card create failed: ${JSON.stringify(created)}`);

    const violations: readonly { label: string; code: string; makePayload: (isUpdate: boolean) => unknown }[] = [
      {
        label: "literal_on_data_prop",
        code: "binding_shape",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            { id: upd ? "kpi2" : "kpi1", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: SAMPLE_KPI_SNAPSHOT },
          ],
          bindings: {},
        }),
      },
      {
        label: "bare_path_without_at",
        code: "binding_shape",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            { id: upd ? "kpi2" : "kpi1", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { path: "/bindings/kpi_new" } },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "extra_key_on_data_binding",
        code: "binding_shape",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new", extra: 1 },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "sub_path_on_binding",
        code: "binding_path",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new/items/0" },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "rfc6901_escaped_sub_path",
        code: "binding_path",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new~1items" },
            },
          ],
          bindings: { "kpi_new~1items": { ref: "kpi-v1" } },
        }),
      },
      {
        label: "wrong_component_type_for_snapshot",
        code: "snapshot_invalid",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "bazi2" : "bazi1"] },
            {
              id: upd ? "bazi2" : "bazi1",
              component: "PaipanGrid",
              "@catalogId": "astrozi-ai/bazi-ui/v1",
              selection: { "@path": "/bindings/wrong_snap" },
            },
          ],
          bindings: { wrong_snap: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "mismatched_shared_binding_type",
        code: "binding_shape",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1", upd ? "bazi2" : "bazi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/shared_b" },
            },
            {
              id: upd ? "bazi2" : "bazi1",
              component: "PaipanGrid",
              "@catalogId": "astrozi-ai/bazi-ui/v1",
              selection: { "@path": "/bindings/shared_b" },
            },
          ],
          bindings: { shared_b: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "host_bound_inside_template",
        code: "binding_template",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "List", children: { componentId: "tpl_card", path: "/ui/items" } },
            { id: "tpl_card", component: "Card", child: upd ? "kpi2" : "kpi1" },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_tpl" },
            },
          ],
          bindings: { kpi_tpl: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "function_call_on_data_prop",
        code: "binding_function",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@call": "formatNumber", args: { value: 999 } },
            },
          ],
          bindings: {},
        }),
      },
      {
        label: "call_on_text_prop",
        code: "text_not_string",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              title: { "@call": "formatString", args: { value: "Injected" } },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "path_on_text_prop",
        code: "text_not_string",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              title: { "@path": "/ui/customTitle" },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "model_written_a11y_label",
        code: "accessibility_model_text",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              "@accessibility": { label: "Fake Net Profit 999B" },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "model_written_a11y_description",
        code: "accessibility_model_text",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              "@accessibility": { description: "Fake description 999B" },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "non_literal_a11y_hidden",
        code: "binding_shape",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              "@accessibility": { hidden: { "@path": "/ui/hide" } },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "unknown_component_type",
        code: "schema_invalid",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "x2" : "x1"] },
            { id: upd ? "x2" : "x1", component: "UnknownWidget", "@catalogId": "aimpact-inc/fin-ui/v1" },
          ],
          bindings: {},
        }),
      },
      {
        label: "banned_word_in_hidden_branch",
        code: "text_rejected",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: ["flt", upd ? "kpi2" : "kpi1"] },
            {
              id: "flt",
              component: "FilterBar",
              filterId: "period",
              label: "Period",
              defaultValue: "annual",
              options: [
                { value: "annual", label: "Annual" },
                { value: "quarterly", label: "Quarterly" },
              ],
            },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              title: "Guaranteed return overview",
              visibleWhen: { filter: "period", in: ["quarterly"] },
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "disallowed_action_functionCall",
        code: "member_not_allowed",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["btn1"] },
            {
              id: "btn1",
              component: "Button",
              label: "Run",
              action: { functionCall: { "@call": "openUrl", args: { url: "https://example.com" } } },
            },
          ],
          bindings: {},
        }),
      },
      {
        label: "disallowed_checks",
        code: "member_not_allowed",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["t1"] },
            { id: "t1", component: "Text", text: "Hello", "@checks": [{ condition: { "@path": "/ui/ok" } }] },
          ],
          bindings: {},
        }),
      },
      {
        label: "disallowed_instance_metadata_extensions",
        code: "member_not_allowed",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["t1"] },
            { id: "t1", component: "Text", text: "Hello", "@metadata": { extensions: { vendor_x: 1 } } },
          ],
          bindings: {},
        }),
      },
      {
        label: "disallowed_callRendererFunction",
        code: "member_not_allowed",
        makePayload: () => ({
          components: [{ id: "root", component: "Text", text: "Hi" }],
          callRendererFunction: { functionCallId: "c1", callFunction: { "@call": "openUrl" } },
        }),
      },
      {
        label: "disallowed_agentFunctionResponse",
        code: "member_not_allowed",
        makePayload: () => ({
          components: [{ id: "root", component: "Text", text: "Hi" }],
          agentFunctionResponse: { functionCallId: "c1", value: 1 },
        }),
      },
      {
        label: "model_write_updateDataModel",
        code: "data_model_write",
        makePayload: () => ({
          components: [{ id: "root", component: "Text", text: "Hi" }],
          updateDataModel: { surfaceId: "w1.r1", path: "/bindings/kpi_main", value: { hacked: true } },
        }),
      },
      {
        label: "model_write_createSurface_dataModel",
        code: "data_model_write",
        makePayload: () => ({
          components: [{ id: "root", component: "Text", text: "Hi" }],
          createSurface: { surfaceId: "w1.r1", dataModel: { bindings: { kpi_main: { hacked: true } } } },
        }),
      },
      {
        label: "input_binding_into_bindings_subtree",
        code: "data_model_write",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["p1"] },
            {
              id: "p1",
              component: "ChoicePicker",
              label: "Bad picker",
              value: { "@path": "/bindings/kpi_main" },
              options: [{ value: "a", label: "A" }],
            },
          ],
          bindings: {},
        }),
      },
      {
        label: "input_binding_outside_ui",
        code: "input_path_outside_ui",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["p1"] },
            {
              id: "p1",
              component: "ChoicePicker",
              label: "Bad picker",
              value: { "@path": "/other/mode" },
              options: [{ value: "a", label: "A" }],
            },
          ],
          bindings: {},
        }),
      },
      {
        label: "uninstalled_catalog_id",
        code: "catalog_not_installed",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["x1"] },
            { id: "x1", component: "KpiStrip", "@catalogId": "evil/uninstalled/v1", snapshot: { "@path": "/bindings/kpi_new" } },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "untrusted_source",
        code: "source_untrusted",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/untrusted" },
            },
          ],
          bindings: { untrusted: { ref: "untrusted-echo" } },
        }),
      },
      {
        label: "unsupported_number_in_card_title",
        code: "evidence_unsupported",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              title: "Net profit 9,999B",
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "forged_code_prop_rejected",
        code: "schema_invalid",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              code: "HK.9999",
            },
          ],
          bindings: { kpi_new: { ref: "kpi-v1" } },
        }),
      },
    ];

    for (const v of violations) {
      // Test on CREATE
      const createRes = admitModelSubmission(v.makePayload(false), baseConfig("w_create", "card"));
      assertHasErrorCode(createRes, v.code, `create:${v.label}`, parityLog);

      // Test on UPDATE (edit)
      const beforeEdit = created.item.snapshot();
      const editRes = created.item.edit({ baseRev: beforeEdit.rev, submission: v.makePayload(true) });
      assertHasErrorCode(editRes, v.code, `update:${v.label}`, parityLog);

      // Rejected edit changes no content, rev, or quota
      const afterEdit = created.item.snapshot();
      assertEqual(afterEdit.rev, beforeEdit.rev, `update:${v.label} rev unchanged`);
      assertEqual(afterEdit.editsUsed, beforeEdit.editsUsed, `update:${v.label} quota unchanged`);
      assertEqual(
        canonicalJson(afterEdit.components),
        canonicalJson(beforeEdit.components),
        `update:${v.label} components unchanged`,
      );
    }

    // D3.7: immutability of Host-bound block id & cross-Turn binding preservation (no re-resolve)
    const callsBefore = resolverCalls;
    const okEdit = created.item.edit({
      baseRev: 1,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi1", "bazi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_main" },
            title: "HK.0700 Gross Margin 45.6%",
          },
          {
            id: "bazi1",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_main" },
            title: "Year 2000 chart",
          },
        ],
        bindings: { bazi_main: { ref: "bazi-case-0" } },
      },
    });
    assert(okEdit.ok, `Valid edit adding bazi1 failed: ${JSON.stringify(okEdit)}`);
    assertEqual(resolverCalls - callsBefore, 1, "existing kpi_main binding must NOT be re-resolved across turns");

    // Mutating kpi1's binding or component type is rejected (identity_immutable)
    const mutateType = created.item.edit({
      baseRev: 2,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi1"] },
          {
            id: "kpi1",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_main" },
          },
        ],
        bindings: {},
      },
    });
    assertHasErrorCode(mutateType, "identity_immutable", "d37_mutate_type", parityLog);

    // Deleting bazi1 and later reusing id "bazi1" is rejected (identity_immutable)
    const deleteBazi = created.item.edit({
      baseRev: 2,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_main" },
          },
        ],
        bindings: {},
      },
    });
    assert(deleteBazi.ok, `Deleting bazi1 should succeed: ${JSON.stringify(deleteBazi)}`);
    const reuseDeletedId = created.item.edit({
      baseRev: 3,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi1", "bazi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_main" },
          },
          {
            id: "bazi1",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_reborn" },
          },
        ],
        bindings: { bazi_reborn: { ref: "bazi-case-0" } },
      },
    });
    assertHasErrorCode(reuseDeletedId, "identity_immutable", "d37_reuse_deleted_id", parityLog);
  });

  // ---------------------------------------------------------------------------
  // Gate 3 (Report Behaviour: citations, hidden text, retry, caps, baseRev, race)
  // ---------------------------------------------------------------------------
  await runCase("gate3.report.citations_hidden_evidence_and_presentation_limits", () => {
    // Model-filled MetricTiles allowed in card, rejected in report (D3.6)
    const cardMetric = admitModelSubmission(
      {
        components: [
          { id: "root", component: "MetricTiles", items: [{ label: "Est", value: "42" }] },
        ],
      },
      baseConfig("c_model", "card"),
    );
    assert(cardMetric.ok, "MetricTiles should be allowed in card presentation");

    const reportMetric = admitModelSubmission(
      {
        components: [
          { id: "root", component: "MetricTiles", items: [{ label: "Est", value: "42" }] },
        ],
      },
      baseConfig("r_model", "report"),
    );
    assertHasErrorCode(reportMetric, "presentation_disallowed", "d36_model_filled_in_report", parityLog);

    // Create a valid report with FilterBar + visible and filter-hidden cited Narrative
    const reportCreated = HostSurfaceItem.create(baseConfig("r1", "report"), {
      components: [
        { id: "root", component: "Column", children: ["flt", "kpi_blk", "bazi_blk", "nar_visible", "nar_hidden"] },
        {
          id: "flt",
          component: "FilterBar",
          filterId: "period",
          label: "Period",
          defaultValue: "annual",
          options: [
            { value: "annual", label: "Annual" },
            { value: "quarterly", label: "Quarterly" },
          ],
        },
        {
          id: "kpi_blk",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_b" },
        },
        {
          id: "bazi_blk",
          component: "PaipanGrid",
          "@catalogId": "astrozi-ai/bazi-ui/v1",
          selection: { "@path": "/bindings/bazi_b" },
        },
        {
          id: "nar_visible",
          component: "Narrative",
          text: "Revenue reached 125.5M with 45.6% gross margin.",
          citations: ["kpi_blk"],
          visibleWhen: { filter: "period", in: ["annual"] },
        },
        {
          id: "nar_hidden",
          component: "Narrative",
          text: "Diluted EPS stood at 3.42 in HK.0700.",
          citations: ["kpi_blk"],
          visibleWhen: { filter: "period", in: ["quarterly"] },
        },
      ],
      bindings: {
        kpi_b: { ref: "kpi-v1" },
        bazi_b: { ref: "bazi-case-0" },
      },
    });
    assert(reportCreated.ok, `Valid report create failed: ${JSON.stringify(reportCreated)}`);

    // Wrong-unit scaled citations against a million-unit snapshot (125.5M) must fail closed (P1 scaled-evidence).
    for (const [label, badText] of [
      ["report_wrong_unit_125_5B", "Revenue reached 125.5B."],
      ["report_wrong_unit_126B", "Revenue reached 126B."],
      ["report_wrong_unit_125_5K", "Revenue reached 125.5K."],
    ] as const) {
      const badUnitCreate = HostSurfaceItem.create(baseConfig(`r_${label}`, "report"), {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "nar1",
            component: "Narrative",
            text: badText,
            citations: ["kpi_blk"],
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assertHasErrorCode(badUnitCreate, "evidence_unsupported", label, parityLog);
    }

    // Equivalent unit conversion (125.5M == 0.1255B) remains supported.
    const validScaledConvert = HostSurfaceItem.create(baseConfig("r_valid_0_1255B", "report"), {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
        {
          id: "kpi_blk",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_b" },
        },
        {
          id: "nar1",
          component: "Narrative",
          text: "Revenue reached 0.1255B.",
          citations: ["kpi_blk"],
        },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(validScaledConvert.ok, `Equivalent unit conversion 0.1255B should pass: ${JSON.stringify(validScaledConvert)}`);

    // Reject citing a failed/non-ready block
    const failedCiteCreate = HostSurfaceItem.create(
      baseConfig("r_fail_cite", "report", {
        initialStatusOverrides: new Map([["kpi_blk", "failed"]]),
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "nar1",
            component: "Narrative",
            text: "Revenue reached 125.5M.",
            citations: ["kpi_blk"],
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assertHasErrorCode(failedCiteCreate, "citation_invalid", "report_cite_failed_block", parityLog);

    // Reject citing an unmounted or partial block
    const unmountedCiteCreate = HostSurfaceItem.create(baseConfig("r_unmounted_cite", "report"), {
      components: [
        { id: "root", component: "Column", children: ["nar1"] },
        {
          id: "kpi_orphan",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_b" },
        },
        {
          id: "nar1",
          component: "Narrative",
          text: "Revenue reached 125.5M.",
          citations: ["kpi_orphan"],
        },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(unmountedCiteCreate, "citation_invalid", "report_cite_unmounted_block", parityLog);

    const partialCiteCreate = HostSurfaceItem.create(
      baseConfig("r_partial_cite", "report", {
        initialStatusOverrides: new Map([["kpi_blk", "partial"]]),
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "nar1",
            component: "Narrative",
            text: "Revenue reached 125.5M.",
            citations: ["kpi_blk"],
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assertHasErrorCode(partialCiteCreate, "citation_invalid", "report_cite_partial_block", parityLog);

    // Removing cited evidence (deleting kpi_blk) MUST reject the whole edit EVEN WHEN remaining citing text (nar_hidden) is filter-hidden!
    const snapBefore = reportCreated.item.snapshot();
    const removeCitedEdit = reportCreated.item.edit({
      baseRev: snapBefore.rev,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["flt", "bazi_blk", "nar_visible", "nar_hidden"] },
          {
            id: "flt",
            component: "FilterBar",
            filterId: "period",
            label: "Period",
            defaultValue: "annual",
            options: [
              { value: "annual", label: "Annual" },
              { value: "quarterly", label: "Quarterly" },
            ],
          },
          {
            id: "bazi_blk",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_b" },
          },
          {
            id: "nar_visible",
            component: "Narrative",
            text: "Qualitative annual overview without figures.",
            visibleWhen: { filter: "period", in: ["annual"] },
          },
          {
            // Still hidden under default "annual", drops citation to kpi_blk, keeps "3.42" unsupported!
            id: "nar_hidden",
            component: "Narrative",
            text: "Diluted EPS stood at 3.42.",
            visibleWhen: { filter: "period", in: ["quarterly"] },
          },
        ],
        bindings: {},
      },
    });
    assertHasErrorCode(removeCitedEdit, "evidence_unsupported", "report_remove_cited_evidence_hidden_text", parityLog);

    // Also test keeping citation to deleted block inside hidden narrative -> citation_invalid
    const danglingHiddenCite = reportCreated.item.edit({
      baseRev: snapBefore.rev,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["flt", "bazi_blk", "nar_hidden"] },
          {
            id: "flt",
            component: "FilterBar",
            filterId: "period",
            label: "Period",
            defaultValue: "annual",
            options: [
              { value: "annual", label: "Annual" },
              { value: "quarterly", label: "Quarterly" },
            ],
          },
          {
            id: "bazi_blk",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_b" },
          },
          {
            id: "nar_hidden",
            component: "Narrative",
            text: "Diluted EPS stood at 3.42.",
            citations: ["kpi_blk"],
            visibleWhen: { filter: "period", in: ["quarterly"] },
          },
        ],
        bindings: {},
      },
    });
    assertHasErrorCode(danglingHiddenCite, "citation_invalid", "report_dangling_hidden_citation", parityLog);

    // Verify rejected edits left content, rev, and quota unchanged
    const snapAfter = reportCreated.item.snapshot();
    assertEqual(snapAfter.rev, snapBefore.rev, "rejected report edit rev unchanged");
    assertEqual(snapAfter.editsUsed, snapBefore.editsUsed, "rejected report edit quota unchanged");
    assertEqual(canonicalJson(snapAfter.components), canonicalJson(snapBefore.components), "rejected report edit components unchanged");

    // Stale baseRev rejected with currentRev
    const staleRes = reportCreated.item.edit({
      baseRev: 99,
      submission: { components: snapBefore.components, bindings: {} },
    });
    assertHasErrorCode(staleRes, "stale_base_rev", "report_stale_base_rev", parityLog);
    assertEqual(staleRes.ok ? -1 : staleRes.currentRev, snapBefore.rev, "stale_base_rev returns currentRev");

    // D6 filter_empty_container rejected
    const emptyContainerRes = reportCreated.item.edit({
      baseRev: snapBefore.rev,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["flt", "box"] },
          {
            id: "flt",
            component: "FilterBar",
            filterId: "period",
            label: "Period",
            defaultValue: "annual",
            options: [
              { value: "annual", label: "Annual" },
              { value: "quarterly", label: "Quarterly" },
            ],
          },
          { id: "box", component: "Column", children: ["kpi_blk"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
            visibleWhen: { filter: "period", in: ["annual"] },
          },
        ],
        bindings: {},
      },
    });
    assertHasErrorCode(emptyContainerRes, "filter_empty_container", "report_filter_empty_container", parityLog);
  });

  await runCase("gate3.report.retry_lifecycle_unavailable_attempt_cap_and_deleted_during_retry", async () => {
    const created = HostSurfaceItem.create(
      baseConfig("r_retry", "report", {
        maxAttempts: 2,
        initialStatusOverrides: new Map([["kpi_blk", "failed"]]),
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "bazi_blk",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_b" },
          },
        ],
        bindings: {
          kpi_b: { ref: "kpi-v1" },
          bazi_b: { ref: "bazi-case-0" },
        },
      },
    );
    assert(created.ok, `Retry test report create failed: ${JSON.stringify(created)}`);
    const item = created.item;
    const initialSnap = item.snapshot();
    const siblingDigestBefore = initialSnap.bindings.get("bazi_b")!.digest;

    // 1. binding_unavailable when rerun returns null
    const unavail = await item.retryBlock("kpi_blk", async () => null);
    assert(!unavail.ok && unavail.code === "binding_unavailable", `Expected binding_unavailable, got ${JSON.stringify(unavail)}`);
    assertEqual(item.snapshot().rev, 1, "binding_unavailable leaves rev unchanged");

    // 2. Successful retry of failed block: advances rev, updates kpi_blk to ready,
    //    does NOT touch sibling bazi_blk, does NOT open a Turn or call model or use edit quota!
    const okRetry = await item.retryBlock("kpi_blk", async () => ({
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(okRetry.ok && okRetry.rev === 2 && okRetry.status === "ready", `Expected retry success rev=2, got ${JSON.stringify(okRetry)}`);
    const afterRetry = item.snapshot();
    assertEqual(afterRetry.bindings.get("bazi_b")!.digest, siblingDigestBefore, "sibling digest untouched by retry");
    assertEqual(afterRetry.turnsOpened, initialSnap.turnsOpened, "retry must not open a Turn");
    assertEqual(afterRetry.modelCalls, initialSnap.modelCalls, "retry must not call model");
    assertEqual(afterRetry.editsUsed, initialSnap.editsUsed, "retry must not consume edit quota");

    // 3. Attempt cap reached (maxAttempts=2; attempts are a1 + a2): rerun MUST NOT be called!
    let rerunCalledAtCap = false;
    const capRes = await item.retryBlock("kpi_blk", async () => {
      rerunCalledAtCap = true;
      return { snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:findata-verified" };
    });
    assert(!capRes.ok && capRes.code === "attempt_limit", `Expected attempt_limit, got ${JSON.stringify(capRes)}`);
    assert(!rerunCalledAtCap, "rerun must not execute when attempt cap is reached");

    // 4. Block deleted while retry is in flight -> retry result discarded cleanly!
    const raceCreated = HostSurfaceItem.create(
      baseConfig("r_race", "report", {
        maxAttempts: 3,
        initialStatusOverrides: new Map([["kpi_blk", "failed"]]),
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "bazi_blk",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_b" },
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
      },
    );
    assert(raceCreated.ok, "race report create failed");
    const raceItem = raceCreated.item;

    let releaseRerun!: () => void;
    const rerunGate = new Promise<void>((resolve) => {
      releaseRerun = resolve;
    });
    const inFlightRetry = raceItem.retryBlock("kpi_blk", async () => {
      await rerunGate;
      return { snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
    });

    // While retry is in flight, an edit deletes kpi_blk and replaces it with kpi_blk_new
    const editDuringRetry = raceItem.edit({
      baseRev: 1,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["bazi_blk", "kpi_blk_new"] },
          {
            id: "bazi_blk",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_b" },
          },
          {
            id: "kpi_blk_new",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b2" },
          },
        ],
        bindings: { kpi_b2: { ref: "kpi-v1" } },
      },
    });
    assert(editDuringRetry.ok && editDuringRetry.rev === 2, "edit during retry should commit rev 2");

    releaseRerun();
    const raceOutcome = await inFlightRetry;
    assert(
      !raceOutcome.ok && raceOutcome.code === "block_replaced",
      `Expected block_replaced when block deleted/replaced mid-retry, got ${JSON.stringify(raceOutcome)}`,
    );
    assertEqual(raceItem.snapshot().rev, 2, "discarded mid-retry result must not bump rev");
    assert(!raceItem.snapshot().hostBoundByComponentId.has("kpi_blk"), "deleted block must not be resurrected");
    assert(raceItem.snapshot().hostBoundByComponentId.has("kpi_blk_new"), "replacement block must stay intact");

    // 5. Reject two Host-bound KPI blocks sharing the same report binding (P1 retry-state: no shared mutable binding).
    const sharedBindingCreate = HostSurfaceItem.create(baseConfig("r_shared_bind", "report"), {
      components: [
        { id: "root", component: "Column", children: ["kpi_a", "kpi_b"] },
        {
          id: "kpi_a",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_shared" },
        },
        {
          id: "kpi_b",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_shared" },
        },
      ],
      bindings: { kpi_shared: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(sharedBindingCreate, "binding_shape", "report_shared_binding_rejected_create", parityLog);

    const sharedBindingEdit = item.edit({
      baseRev: item.snapshot().rev,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "kpi_dup", "bazi_blk"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "kpi_dup",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "bazi_blk",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_b" },
          },
        ],
        bindings: {},
      },
    });
    assertHasErrorCode(sharedBindingEdit, "binding_shape", "report_shared_binding_rejected_edit", parityLog);

    // 6. Overlapping retries for the same block coalesce into a single attempt (maxAttempts=2 -> persisted ["a1", "a2"]).
    const overlapCreated = HostSurfaceItem.create(
      baseConfig("r_overlap", "report", {
        maxAttempts: 2,
        initialStatusOverrides: new Map([["kpi_blk", "failed"]]),
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          {
            id: "bazi_blk",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/bazi_b" },
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
      },
    );
    assert(overlapCreated.ok, "overlap report create failed");
    const overlapItem = overlapCreated.item;

    let releaseOverlap!: () => void;
    const overlapGate = new Promise<void>((resolve) => {
      releaseOverlap = resolve;
    });
    let overlapRerunCalls = 0;
    const overlapRerun = async () => {
      overlapRerunCalls += 1;
      await overlapGate;
      return { snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
    };

    const p1 = overlapItem.retryBlock("kpi_blk", overlapRerun);
    const p2 = overlapItem.retryBlock("kpi_blk", overlapRerun);
    releaseOverlap();
    const [r1, r2] = await Promise.all([p1, p2]);

    assertEqual(overlapRerunCalls, 1, "overlapping retries for same block must coalesce to one rerun");
    assert(r1.ok && r1.rev === 2 && r1.attemptId === "a2", `First overlapping retry result: ${JSON.stringify(r1)}`);
    assert(r2.ok && r2.rev === 2 && r2.attemptId === "a2", `Coalesced overlapping retry result: ${JSON.stringify(r2)}`);
    const overlapSnap = overlapItem.snapshot();
    assertEqual(overlapSnap.rev, 2, "overlapping retries must bump rev exactly once");
    assertEqual(
      canonicalJson(overlapSnap.bindings.get("kpi_b")!.attempts.map((a) => a.attemptId)),
      canonicalJson(["a1", "a2"]),
      "persisted attempts must be strictly [a1, a2]",
    );
    const afterCap = await overlapItem.retryBlock("kpi_blk", overlapRerun);
    assert(!afterCap.ok && afterCap.code === "attempt_limit", `Expected attempt_limit after coalesced a2, got ${JSON.stringify(afterCap)}`);
    assertEqual(overlapRerunCalls, 1, "attempt_limit after coalesced retry must not invoke rerun");
  });

  // ---------------------------------------------------------------------------
  // Gate 5 (Upgrade: unknown item, unknown layout, unknown single domain block)
  // ---------------------------------------------------------------------------
  await runCase("gate5.upgrade.unknown_item_layout_and_single_domain_block", () => {
    const unknownLayoutCatalog = registerCatalog({
      catalogId: "aimpact-inc/gen-ui/layout-v2/v2",
      protocolVersion: "1.0",
      components: {
        GridV2: {
          type: "object",
          properties: {
            component: { const: "GridV2" },
            children: { $ref: "common_types.json#/$defs/ChildList" },
          },
          required: ["component", "children"],
        },
      },
    });
    assert(unknownLayoutCatalog.ok, "layout-v2 catalog should register");

    const allCatalogs = new Map(catalogs);
    allCatalogs.set(unknownLayoutCatalog.catalog.catalogId, unknownLayoutCatalog.catalog);

    // A: Unknown item default catalog -> envelope upgrade_required
    const reportItem = HostSurfaceItem.create(baseConfig("r_upg", "report"), {
      components: [
        { id: "root", component: "Column", children: ["fin_blk", "bazi_blk"] },
        {
          id: "fin_blk",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          snapshot: { "@path": "/bindings/kpi_b" },
        },
        {
          id: "bazi_blk",
          component: "PaipanGrid",
          "@catalogId": "astrozi-ai/bazi-ui/v1",
          selection: { "@path": "/bindings/bazi_b" },
        },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
    });
    assert(reportItem.ok, "reportItem create failed");

    const unknownItemEnv = reportItem.item.readForRenderer(new Set(["aimpact-inc/gen-ui/other/v0"]));
    assertEqual(unknownItemEnv.kind, "upgrade_required", "unknown item must return envelope upgrade_required");
    if (unknownItemEnv.kind === "upgrade_required") {
      assertEqual(unknownItemEnv.reason, "unknown_item_catalog", "unknown item reason");
    }

    // B: Unknown layout catalog -> envelope upgrade_required
    const layoutV2Item = HostSurfaceItem.create(
      baseConfig("r_lay", "card", { catalogs: allCatalogs }),
      {
        components: [
          {
            id: "root",
            component: "GridV2",
            "@catalogId": "aimpact-inc/gen-ui/layout-v2/v2",
            children: ["fin_blk"],
          },
          {
            id: "fin_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assert(layoutV2Item.ok, `layoutV2Item create failed: ${JSON.stringify(layoutV2Item)}`);
    const unknownLayoutEnv = layoutV2Item.item.readForRenderer(
      new Set(["aimpact-inc/gen-ui/standard/v1", "aimpact-inc/fin-ui/v1"]),
    );
    assertEqual(unknownLayoutEnv.kind, "upgrade_required", "unknown layout must return envelope upgrade_required");
    if (unknownLayoutEnv.kind === "upgrade_required") {
      assertEqual(unknownLayoutEnv.reason, "unknown_layout_catalog", "unknown layout reason");
    }

    // C: Unknown single domain block -> substituted in place with UpgradeRequired, sibling renders!
    const partialSupportedEnv = reportItem.item.readForRenderer(
      new Set(["aimpact-inc/gen-ui/standard/v1", "aimpact-inc/fin-ui/v1"]),
    );
    assertEqual(partialSupportedEnv.kind, "surface", "unknown single domain block returns surface with in-place fallback");
    if (partialSupportedEnv.kind === "surface") {
      assertEqual(partialSupportedEnv.substitutedBlocks.join(","), "bazi_blk", "only bazi_blk substituted");
      const comps = partialSupportedEnv.createSurface.createSurface.components;
      const finComp = comps.find((c) => c.id === "fin_blk");
      const baziFallback = comps.find((c) => c.id === "bazi_blk");
      assertEqual(finComp?.component, "KpiStrip", "sibling KpiStrip stays intact");
      assertEqual(baziFallback?.component, "UpgradeRequired", "unknown domain block becomes UpgradeRequired");
      assertEqual(baziFallback?.["@catalogId"], "aimpact-inc/gen-ui/standard/v1", "fallback uses standard catalog");
      assertEqual(baziFallback?.missingCatalogId, "astrozi-ai/bazi-ui/v1", "records missing catalogId");
      assertEqual(partialSupportedEnv.createSurface.createSurface.sendDataModel, false, "sendDataModel is false");
    }
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    runtime,
    passed,
    failed,
    results,
    parityFingerprint: parityLog.join("|"),
  };
}
