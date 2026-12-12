import {
  canonicalJson,
  snapshotDigest,
  type CatalogDefinition,
  type ComponentInstance,
  type RegisteredCatalog,
} from "../../../src/host/admission/index.ts";
import {
  registerCatalog,
  type CheckTextHook,
} from "../../../src/host/profile/index.ts";
import {
  classifyComponentKind,
  createPresentationPolicy,
  getPresentationPolicy,
  isHostBoundComponent,
  TurnQuotaTracker,
  type PresentationPolicy,
  type PresentationsConfig,
} from "../../../src/host/presentation/index.ts";
import {
  admitReportSubmission,
  createNumberComparator,
  createReportNumberCheckHook,
  HostSurfaceItem,
  replaceVisibleWhen,
  type BlockStatus,
  type DomainComponentAdapter,
  type HostItemConfig,
  type NumberCheckHook,
} from "../../../src/host/report/index.ts";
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
import {
  createTestFinUiComparatorConfig,
  TEST_FIN_UI_UNITS,
} from "./number-comparator-golden.ts";

export interface ReportSuiteFixtures {
  readonly standardCatalog: CatalogDefinition;
  readonly publishedStandardCatalog: CatalogDefinition;
  readonly finUiCatalog: CatalogDefinition;
  readonly baziUiCatalog: CatalogDefinition;
  readonly baziSelection: BaziPaipanSelectionSnapshot;
}

export interface TestCaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
}

export interface ReportSuiteResult {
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
  result: { readonly ok: boolean; readonly errors?: readonly { readonly code: string; readonly pointer: string; readonly message: string }[] },
  expectedCode: string,
  label: string,
  parityLog: string[],
): void {
  assert(!result.ok, `${label}: expected rejection with "${expectedCode}", got ok=true`);
  const codes = (result.errors ?? []).map((e) => e.code);
  assert(
    codes.includes(expectedCode),
    `${label}: expected error code "${expectedCode}", got ${JSON.stringify(result.errors)}`,
  );
  const first = result.errors!.find((e) => e.code === expectedCode)!;
  parityLog.push(`${label}=>${first.code}@${first.pointer}`);
}

const SAMPLE_KPI_SNAPSHOT: KpiSnapshot = {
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

const SAMPLE_KPI_SNAPSHOT_V2: KpiSnapshot = {
  ...SAMPLE_KPI_SNAPSHOT,
  asOf: "2026-12-10",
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

const SAMPLE_KPI_PARTIAL: KpiSnapshot = {
  ...SAMPLE_KPI_SNAPSHOT,
  items: [
    SAMPLE_KPI_SNAPSHOT.items[0]!,
    { ...SAMPLE_KPI_SNAPSHOT.items[1]!, value: null },
    SAMPLE_KPI_SNAPSHOT.items[2]!,
  ],
};

const SAMPLE_KPI_EMPTY: KpiSnapshot = {
  ...SAMPLE_KPI_SNAPSHOT,
  items: SAMPLE_KPI_SNAPSHOT.items.map((item) => ({ ...item, value: null })),
};

const BANNED_TERMS = ["guaranteed return", "risk-free profit"];

const APP_CHECK_TEXT: CheckTextHook = (input) => {
  const lower = input.text.toLowerCase();
  for (const banned of BANNED_TERMS) {
    if (lower.includes(banned)) {
      return { ok: false, reason: `Banned term "${banned}" in ${input.pointer}` };
    }
  }
  return { ok: true };
};

/**
 * Test-only fin-ui comparator hook: compiles finance units once and extracts subject codes
 * strictly from the Host-pinned ready snapshots passed in `scope.sourceBlocks` (ADR-068 D3.5).
 */
const FIN_COMPARATOR = createNumberComparator({ extraUnits: TEST_FIN_UI_UNITS });

const FIN_UI_NUMBER_HOOK: NumberCheckHook = createReportNumberCheckHook({
  comparator: FIN_COMPARATOR,
  exemptionForScope: (scope) => {
    const codes: string[] = [];
    for (const block of scope.sourceBlocks) {
      if (block.catalogId === "aimpact-inc/fin-ui/v1" && block.componentType === "KpiStrip") {
        codes.push(...extractKpiSubjectCodes(block.snapshotRoot as KpiSnapshot));
      }
    }
    return createTestFinUiComparatorConfig(codes).isExempt;
  },
});

export async function runReportSuite(
  runtime: string,
  fixtures: ReportSuiteFixtures,
): Promise<ReportSuiteResult> {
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

  // Register standard, fin-ui, bazi-ui, plus a non-citable Host-bound fixture catalog.
  const regStd = registerCatalog(fixtures.standardCatalog);
  const regFin = registerCatalog(fixtures.finUiCatalog);
  const regBazi = registerCatalog(fixtures.baziUiCatalog);
  const regNonCitable = registerCatalog({
    catalogId: "example.org/non-citable/v1",
    protocolVersion: "1.0",
    components: {
      InternalGauge: {
        type: "object",
        metadata: {
          extensions: {
            com_aimpact_genui: {
              hostBound: true,
              dataProp: "snapshot",
              evidence: ["/value"],
              citable: false,
            },
          },
        },
        properties: {
          component: { const: "InternalGauge" },
          snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
          title: { type: "string" },
        },
        required: ["component", "snapshot"],
        additionalProperties: false,
      },
    },
  });

  assert(regStd.ok && regFin.ok && regBazi.ok && regNonCitable.ok, "Fixture catalogs must register");

  const catalogs = new Map<string, RegisteredCatalog>([
    [regStd.catalog.catalogId, regStd.catalog],
    [regFin.catalog.catalogId, regFin.catalog],
    [regBazi.catalog.catalogId, regBazi.catalog],
    [regNonCitable.catalog.catalogId, regNonCitable.catalog],
  ]);

  function makeAdapters(
    initialStatusOverrides?: ReadonlyMap<string, BlockStatus>,
  ): Map<string, DomainComponentAdapter> {
    const remainingOverrides = initialStatusOverrides ? new Map(initialStatusOverrides) : undefined;
    const consumeOverride = (componentId: string): BlockStatus | undefined => {
      if (!remainingOverrides?.has(componentId)) return undefined;
      const val = remainingOverrides.get(componentId);
      remainingOverrides.delete(componentId);
      return val;
    };
    return new Map<string, DomainComponentAdapter>([
      [
        "aimpact-inc/fin-ui/v1#KpiStrip",
        {
          validateSnapshot: validateKpiSnapshot,
          deriveStatus: (s, ctx) =>
            consumeOverride(ctx.componentId) ?? deriveKpiStatus(s as KpiSnapshot),
          extractEvidence: (s) => extractKpiEvidence(s as KpiSnapshot),
        },
      ],
      [
        "astrozi-ai/bazi-ui/v1#PaipanGrid",
        {
          validateSnapshot: validatePaipanSelectionSnapshot,
          deriveStatus: (s, ctx) =>
            consumeOverride(ctx.componentId) ??
            derivePaipanStatus(s as BaziPaipanSelectionSnapshot),
          extractEvidence: (s) => extractPaipanEvidence(s as BaziPaipanSelectionSnapshot),
        },
      ],
      [
        "example.org/non-citable/v1#InternalGauge",
        {
          validateSnapshot: (raw) =>
            typeof raw === "object" &&
            raw !== null &&
            typeof (raw as { value?: unknown }).value === "number"
              ? { ok: true }
              : { ok: false, error: "InternalGauge snapshot requires numeric value" },
          deriveStatus: () => "ready",
          extractEvidence: (s) => [{ value: (s as { value: number }).value, unit: "plain" }],
        },
      ],
    ]);
  }

  const trustedSources = new Set(["mcp:findata-verified", "engine:iching-bazi-v0.9", "internal:gauge"]);

  function makeResolver(counter?: { calls: number }) {
    return (entry: Readonly<Record<string, unknown>>, _bindingName: string) => {
      if (counter) counter.calls += 1;
      if (entry.ref === "kpi-v1") {
        return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:findata-verified" };
      }
      if (entry.ref === "kpi-v2") {
        return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
      }
      if (entry.ref === "kpi-partial") {
        return { ok: true as const, snapshotRoot: SAMPLE_KPI_PARTIAL, sourceId: "mcp:findata-verified" };
      }
      if (entry.ref === "kpi-empty") {
        return { ok: true as const, snapshotRoot: SAMPLE_KPI_EMPTY, sourceId: "mcp:findata-verified" };
      }
      if (entry.ref === "bazi-case-0") {
        return { ok: true as const, snapshotRoot: fixtures.baziSelection, sourceId: "engine:iching-bazi-v0.9" };
      }
      if (entry.ref === "gauge-77") {
        return { ok: true as const, snapshotRoot: { value: 77 }, sourceId: "internal:gauge" };
      }
      return { ok: false as const, reason: `Unknown binding ref ${String(entry.ref)}` };
    };
  }

  const defaultPresentations: PresentationsConfig = {
    card: createPresentationPolicy("card", {
      limits: {
        maxComponents: 20,
        maxHostBoundBlocks: 4,
        maxNewBindingsPerTurn: 6,
        maxItemsPerTurn: 4,
        maxEditsPerTurn: 6,
        maxEditsPerItem: 20,
        maxRevsPerItem: 50,
        maxAttemptsPerBlock: 3,
      },
    }),
    report: createPresentationPolicy("report", {
      limits: {
        maxComponents: 40,
        maxHostBoundBlocks: 8,
        maxNewBindingsPerTurn: 8,
        maxItemsPerTurn: 2,
        maxEditsPerTurn: 4,
        maxEditsPerItem: 20,
        maxRevsPerItem: 50,
        maxAttemptsPerBlock: 3,
        maxFilters: 3,
        maxFilterOptions: 8,
      },
    }),
  };

  function makeConfig(
    itemId: string,
    presentation: "card" | "report",
    overrides: Partial<HostItemConfig> & {
      readonly policy?: PresentationPolicy;
      readonly statusOverrides?: ReadonlyMap<string, BlockStatus>;
      readonly resolveCounter?: { calls: number };
    } = {},
  ): HostItemConfig {
    const { statusOverrides, resolveCounter, ...rest } = overrides;
    return {
      itemId,
      defaultCatalogId: "aimpact-inc/gen-ui/standard/v1",
      catalogs,
      adapters: makeAdapters(statusOverrides),
      policy: overrides.policy ?? getPresentationPolicy(defaultPresentations, presentation),
      profileEnabled: true,
      resolver: makeResolver(resolveCounter),
      trustedSources,
      checkText: APP_CHECK_TEXT,
      numberComparator: FIN_UI_NUMBER_HOOK,
      ...rest,
    };
  }

  // ---------------------------------------------------------------------------
  // 1. Presentations, D3.1 classification, separate limits & Turn quotas
  // ---------------------------------------------------------------------------
  await runCase("presentation.d31_classification_and_allow_lists", () => {
    assertEqual(
      classifyComponentKind(catalogs, "aimpact-inc/fin-ui/v1", "KpiStrip"),
      "host_bound",
      "KpiStrip classified host_bound from D3.1 declaration",
    );
    assertEqual(
      classifyComponentKind(catalogs, "astrozi-ai/bazi-ui/v1", "PaipanGrid"),
      "host_bound",
      "PaipanGrid classified host_bound from D3.1 declaration",
    );
    assertEqual(
      classifyComponentKind(catalogs, "aimpact-inc/gen-ui/standard/v1", "MetricTiles"),
      "model_filled",
      "MetricTiles classified model_filled from D3.1 declaration",
    );
    assertEqual(
      classifyComponentKind(catalogs, "aimpact-inc/gen-ui/standard/v1", "DoesNotExist"),
      undefined,
      "Unknown component classified undefined",
    );
    assert(isHostBoundComponent(catalogs, "aimpact-inc/fin-ui/v1", "KpiStrip"), "isHostBoundComponent true");
    assert(!isHostBoundComponent(catalogs, "aimpact-inc/gen-ui/standard/v1", "Narrative"), "Narrative not host-bound");

    // Card permits model-filled MetricTiles; report rejects MetricTiles without resolving bindings.
    const cardMetric = admitReportSubmission(
      {
        components: [{ id: "root", component: "MetricTiles", items: [{ label: "Est", value: "42" }] }],
      },
      makeConfig("c_metric", "card"),
    );
    assert(cardMetric.ok, `MetricTiles should be allowed in card: ${JSON.stringify(cardMetric)}`);

    const resolveCounter = { calls: 0 };
    const reportMetric = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["m1", "k1"] },
          { id: "m1", component: "MetricTiles", items: [{ label: "Est", value: "42" }] },
          {
            id: "k1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/k_b" },
          },
        ],
        bindings: { k_b: { ref: "kpi-v1" } },
      },
      makeConfig("r_metric", "report", { resolveCounter }),
    );
    assertHasErrorCode(reportMetric, "presentation_disallowed", "report_disallows_metric_tiles", parityLog);
    assertEqual(resolveCounter.calls, 0, "disallowed component in report must fail before resolver");

    // Even if an app mistakenly lists MetricTiles in report.allowedComponents, D3.6 still rejects it.
    const permissiveReportPolicy = createPresentationPolicy("report", {
      allowedComponents: new Set(["Column", "MetricTiles", "KpiStrip"]),
    });
    const reportStillBlocked = admitReportSubmission(
      {
        components: [{ id: "root", component: "MetricTiles", items: [{ label: "Est", value: "42" }] }],
      },
      makeConfig("r_d36_guard", "report", { policy: permissiveReportPolicy }),
    );
    assertHasErrorCode(reportStillBlocked, "presentation_disallowed", "report_d36_cannot_be_weakened", parityLog);

    // App-configured allowedComponents can narrow both card and report further.
    const narrowCardPolicy = createPresentationPolicy("card", {
      allowedComponents: new Set(["Column", "aimpact-inc/fin-ui/v1#KpiStrip"]),
    });
    const narrowedCard = admitReportSubmission(
      {
        components: [{ id: "root", component: "MetricTiles", items: [{ label: "Est", value: "42" }] }],
      },
      makeConfig("c_narrow", "card", { policy: narrowCardPolicy }),
    );
    assertHasErrorCode(narrowedCard, "presentation_disallowed", "card_narrow_allowed_components", parityLog);
  });

  await runCase("presentation.separate_limits_and_turn_quotas_charge_only_on_commit", async () => {
    const turnQuota = new TurnQuotaTracker("turn-1");
    const tightCardPolicy = createPresentationPolicy("card", {
      limits: {
        maxHostBoundBlocks: 1,
        maxNewBindingsPerTurn: 1,
        maxItemsPerTurn: 1,
        maxEditsPerTurn: 1,
        maxRevsPerItem: 2,
        maxAttemptsPerBlock: 3,
      },
    });
    const tightReportPolicy = createPresentationPolicy("report", {
      limits: {
        maxHostBoundBlocks: 2,
        maxNewBindingsPerTurn: 2,
        maxItemsPerTurn: 1,
        maxEditsPerTurn: 1,
        maxEditsPerItem: 1,
        maxRevsPerItem: 2,
        maxAttemptsPerBlock: 3,
      },
    });

    // Exceeding maxHostBoundBlocks on card fails before calling resolver and charges nothing.
    const counter = { calls: 0 };
    const overCardBlocks = HostSurfaceItem.create(
      makeConfig("c_over", "card", { policy: tightCardPolicy, resolveCounter: counter }),
      {
        components: [
          { id: "root", component: "Column", children: ["k1", "k2"] },
          { id: "k1", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/b1" } },
          { id: "k2", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/b2" } },
        ],
        bindings: { b1: { ref: "kpi-v1" }, b2: { ref: "kpi-v2" } },
      },
      { turnQuota },
    );
    assertHasErrorCode(overCardBlocks, "limit_exceeded", "card_max_host_bound_blocks", parityLog);
    assertEqual(counter.calls, 0, "over maxHostBoundBlocks must not invoke resolver");
    assertEqual(turnQuota.usage("card").itemsCreated, 0, "rejected create charges no card quota");
    assertEqual(turnQuota.usage("card").newBindingsResolved, 0, "rejected create charges no new bindings");

    // Create 1 card (charges card bucket only).
    const cardOk = HostSurfaceItem.create(
      makeConfig("c_1", "card", { policy: tightCardPolicy }),
      {
        components: [
          { id: "root", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/b1" } },
        ],
        bindings: { b1: { ref: "kpi-v1" } },
      },
      { turnQuota },
    );
    assert(cardOk.ok, `Card 1 create failed: ${JSON.stringify(cardOk)}`);
    assertEqual(turnQuota.usage("card").itemsCreated, 1, "card created charged");
    assertEqual(turnQuota.usage("card").newBindingsResolved, 1, "card new binding charged");
    assertEqual(turnQuota.usage("report").itemsCreated, 0, "report quota unaffected by card");

    // Second card in same Turn hits maxItemsPerTurn.
    const card2 = HostSurfaceItem.create(
      makeConfig("c_2", "card", { policy: tightCardPolicy }),
      { components: [{ id: "root", component: "MetricTiles", items: [{ label: "A", value: "1" }] }] },
      { turnQuota },
    );
    assertHasErrorCode(card2, "quota_exceeded", "card_max_items_per_turn", parityLog);

    // Report creation in same Turn still succeeds because report has its own bucket!
    const reportOk = HostSurfaceItem.create(
      makeConfig("r_1", "report", {
        policy: tightReportPolicy,
        statusOverrides: new Map([["kpi_blk", "failed"]]),
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/k1" } },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/z1" } },
        ],
        bindings: { k1: { ref: "kpi-v1" }, z1: { ref: "bazi-case-0" } },
      },
      { turnQuota },
    );
    assert(reportOk.ok, `Report 1 create failed: ${JSON.stringify(reportOk)}`);
    assertEqual(turnQuota.usage("report").itemsCreated, 1, "report created charged");
    assertEqual(turnQuota.usage("report").newBindingsResolved, 2, "report new bindings charged");

    // Edit trying to add a 3rd new binding in this Turn hits maxNewBindingsPerTurn=2 without charging quota.
    const overNewBindingsEdit = reportOk.item.edit({
      baseRev: 1,
      turnQuota,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "kpi_blk_2"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/k1" } },
          { id: "kpi_blk_2", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/k2" } },
        ],
        bindings: { k2: { ref: "kpi-v2" } },
      },
    });
    assertHasErrorCode(overNewBindingsEdit, "quota_exceeded", "report_max_new_bindings_per_turn", parityLog);
    assertEqual(turnQuota.usage("report").editsCommitted, 0, "over new-binding quota edit charges nothing");

    // Structural limits: maxDepth, maxPayloadBytes, and optional requireReadyBlock.
    const depthExceeded = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["c1"] },
          { id: "c1", component: "Column", children: ["nar1"] },
          { id: "nar1", component: "Narrative", text: "Deep text." },
        ],
      },
      makeConfig("r_depth", "report", {
        policy: createPresentationPolicy("report", { limits: { maxDepth: 2 } }),
      }),
    );
    assertHasErrorCode(depthExceeded, "limit_exceeded", "report_max_depth_exceeded", parityLog);

    const bytesExceeded = admitReportSubmission(
      {
        components: [{ id: "root", component: "Narrative", text: "A".repeat(300) }],
      },
      makeConfig("r_bytes", "report", {
        policy: createPresentationPolicy("report", { limits: { maxPayloadBytes: 128 } }),
      }),
    );
    assertHasErrorCode(bytesExceeded, "limit_exceeded", "report_max_payload_bytes_exceeded", parityLog);

    const noReadyBlock = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/k1" } },
        ],
        bindings: { k1: { ref: "kpi-empty" } },
      },
      makeConfig("r_no_ready", "report", {
        policy: createPresentationPolicy("report", { limits: { requireReadyBlock: true } }),
      }),
    );
    assertHasErrorCode(noReadyBlock, "no_ready_block", "report_require_ready_block", parityLog);

    // Failed edit on report (banned word) must NOT consume edit quota!
    const rejectedEdit = reportOk.item.edit({
      baseRev: 1,
      turnQuota,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk", "nar"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/k1" } },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/z1" } },
          { id: "nar", component: "Narrative", text: "This promises guaranteed return." },
        ],
        bindings: {},
      },
    });
    assertHasErrorCode(rejectedEdit, "text_rejected", "rejected_edit_no_quota", parityLog);
    assertEqual(turnQuota.usage("report").editsCommitted, 0, "rejected edit does not charge Turn quota");
    assertEqual(reportOk.item.record().editsUsed, 0, "rejected edit does not charge item editsUsed");

    // Valid edit without new bindings succeeds (0 new bindings even though maxNewBindingsPerTurn=2 is full).
    const committedEdit = reportOk.item.edit({
      baseRev: 1,
      turnQuota,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk", "nar"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/k1" } },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/z1" } },
          { id: "nar", component: "Narrative", text: "Qualitative summary." },
        ],
        bindings: {},
      },
    });
    assert(committedEdit.ok && committedEdit.rev === 2, `Committed edit failed: ${JSON.stringify(committedEdit)}`);
    assertEqual(turnQuota.usage("report").editsCommitted, 1, "committed edit charged Turn quota");

    // Now rev === maxRevsPerItem (2) AND maxEditsPerTurn (1) is exhausted: next edit fails with quota_exceeded,
    // BUT retryBlock STILL succeeds because edit/rev quotas never block Host-driven retry (ADR-062 D5)!
    const overEditQuota = reportOk.item.edit({
      baseRev: 2,
      turnQuota,
      submission: { components: reportOk.item.record().components, bindings: {} },
    });
    assertHasErrorCode(overEditQuota, "quota_exceeded", "report_edit_quota_exhausted", parityLog);

    const retryAtRevCap = await reportOk.item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(
      retryAtRevCap.ok && retryAtRevCap.rev === 3 && retryAtRevCap.status === "ready",
      `Retry must not be blocked by edit/rev quotas: ${JSON.stringify(retryAtRevCap)}`,
    );
    assertEqual(turnQuota.usage("report").editsCommitted, 1, "retry does not touch Turn edit quota");
    assertEqual(turnQuota.usage("report").newBindingsResolved, 2, "retry does not touch Turn binding quota");
    assertEqual(reportOk.item.record().editsUsed, 1, "retry does not increment editsUsed");
    assertEqual(reportOk.item.record().turnsOpened, 1, "retry does not open a Turn");
    assertEqual(reportOk.item.record().modelCalls, 1, "retry does not call model");
  });

  // ---------------------------------------------------------------------------
  // 2. Citations, Evidence Scopes, Own-Binding Text, and Filter-Hidden Branches
  // ---------------------------------------------------------------------------
  await runCase("report.citations_evidence_scopes_and_hidden_branches", () => {
    // Valid report with mounted FilterBar, KpiStrip, PaipanGrid, visible & hidden narratives, and uncited Card title.
    const created = HostSurfaceItem.create(makeConfig("r_cite", "report"), {
      components: [
        { id: "root", component: "Column", children: ["flt", "card_wrap", "bazi_blk", "nar_visible", "nar_hidden"] },
        {
          id: "flt",
          component: "FilterBar",
          filterId: "period",
          label: "近 60 个交易日筛选",
          defaultValue: "annual",
          options: [
            { value: "annual", label: "Annual" },
            { value: "quarterly", label: "Quarterly" },
          ],
        },
        {
          id: "card_wrap",
          component: "Card",
          title: "Overview: 60 trading sessions, Revenue 125.5M",
          child: "kpi_blk",
        },
        {
          id: "kpi_blk",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          title: "HK.0700 KPIs (EPS 3.42)",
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
          text: "Revenue reached 125.5M (0.1255B) with 45.6% gross margin.",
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
      bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
    });
    assert(created.ok, `Valid report create failed: ${JSON.stringify(created)}`);

    // Summary envelope extracts `asOf` from D3.1 `asOf` pointer on ready KpiStrip.
    const summary = created.item.summaryEnvelope();
    assertEqual(summary.blockCount, 2, "summary blockCount");
    assertEqual(summary.readyBlockCount, 2, "summary readyBlockCount");
    assertEqual(summary.degradedBlockCount, 0, "summary degradedBlockCount");
    assertEqual(summary.asOf, "2026-12-09", "summary asOf from D3.1 pointer");

    // Wrong units rejected.
    for (const [label, badText] of [
      ["wrong_unit_125_5B", "Revenue reached 125.5B."],
      ["wrong_unit_126B", "Revenue reached 126B."],
      ["wrong_unit_125_5K", "Revenue reached 125.5K."],
      ["period_count_in_cited_narrative", "近 60 个交易日 Revenue 125.5M."],
      ["forged_subject_code", "EPS 3.42 for HK.9999."],
    ] as const) {
      const res = HostSurfaceItem.create(makeConfig(`r_${label}`, "report"), {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
          { id: "nar1", component: "Narrative", text: badText, citations: ["kpi_blk"] },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assertHasErrorCode(res, "evidence_unsupported", label, parityLog);
    }

    // Callout citations & title/text evidence checks (both title and body require cited evidence).
    const calloutOk = HostSurfaceItem.create(makeConfig("r_callout_ok", "report"), {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk", "cal1"] },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        {
          id: "cal1",
          component: "Callout",
          title: "Margin 45.6%",
          text: "Revenue reached 125.5M.",
          tone: "positive",
          citations: ["kpi_blk"],
        },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(calloutOk.ok, `Valid Callout citing ready block failed: ${JSON.stringify(calloutOk)}`);

    const calloutBadTitle = HostSurfaceItem.create(makeConfig("r_callout_bad", "report"), {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk", "cal1"] },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        {
          id: "cal1",
          component: "Callout",
          title: "Margin 99.9%",
          text: "Qualitative note.",
          tone: "warning",
        },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(calloutBadTitle, "evidence_unsupported", "callout_uncited_number_in_title", parityLog);

    // Uncited FilterBar option label with unsupported number is rejected (report-layout.test parity).
    const badFilterLabel = HostSurfaceItem.create(makeConfig("r_bad_flt_label", "report"), {
      components: [
        { id: "root", component: "Column", children: ["flt", "kpi_blk"] },
        {
          id: "flt",
          component: "FilterBar",
          filterId: "period",
          label: "Period",
          defaultValue: "annual",
          options: [
            { value: "annual", label: "Annual" },
            { value: "quarterly", label: "增长 20%" },
          ],
        },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(badFilterLabel, "evidence_unsupported", "report_uncited_filter_option_number", parityLog);

    // Host-bound component own title checked against own binding even in `card` presentation (D3.5).
    const badCardTitle = HostSurfaceItem.create(makeConfig("c_bad_title", "card"), {
      components: [
        {
          id: "root",
          component: "KpiStrip",
          "@catalogId": "aimpact-inc/fin-ui/v1",
          title: "Net profit 9,999亿",
          snapshot: { "@path": "/bindings/kpi_b" },
        },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(badCardTitle, "evidence_unsupported", "card_host_bound_title_unsupported_number", parityLog);

    // Citing failed, partial, empty, unmounted, or non-citable blocks rejected with `citation_invalid`.
    const failedCite = HostSurfaceItem.create(
      makeConfig("r_fail_cite", "report", { statusOverrides: new Map([["kpi_blk", "failed"]]) }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
          { id: "nar1", component: "Narrative", text: "Revenue 125.5M.", citations: ["kpi_blk"] },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assertHasErrorCode(failedCite, "citation_invalid", "cite_failed_block", parityLog);

    const partialCite = HostSurfaceItem.create(makeConfig("r_partial_cite", "report"), {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        { id: "nar1", component: "Narrative", text: "Revenue 125.5M.", citations: ["kpi_blk"] },
      ],
      bindings: { kpi_b: { ref: "kpi-partial" } },
    });
    assertHasErrorCode(partialCite, "citation_invalid", "cite_partial_block", parityLog);

    const emptyCite = HostSurfaceItem.create(makeConfig("r_empty_cite", "report"), {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        { id: "nar1", component: "Narrative", text: "Qualitative.", citations: ["kpi_blk"] },
      ],
      bindings: { kpi_b: { ref: "kpi-empty" } },
    });
    assertHasErrorCode(emptyCite, "citation_invalid", "cite_empty_block", parityLog);

    const unmountedCite = HostSurfaceItem.create(makeConfig("r_unmounted_cite", "report"), {
      components: [
        { id: "root", component: "Column", children: ["nar1"] },
        { id: "kpi_orphan", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        { id: "nar1", component: "Narrative", text: "Revenue 125.5M.", citations: ["kpi_orphan"] },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(unmountedCite, "citation_invalid", "cite_unmounted_block", parityLog);

    const nonCitableCite = HostSurfaceItem.create(makeConfig("r_noncitable", "report"), {
      components: [
        { id: "root", component: "Column", children: ["g1", "nar1"] },
        { id: "g1", component: "InternalGauge", "@catalogId": "example.org/non-citable/v1", snapshot: { "@path": "/bindings/g_b" } },
        { id: "nar1", component: "Narrative", text: "Score is 77.", citations: ["g1"] },
      ],
      bindings: { g_b: { ref: "gauge-77" } },
    });
    assertHasErrorCode(nonCitableCite, "citation_invalid", "cite_non_citable_block", parityLog);

    // Non-citable block must also NOT leak evidence into uncited report titles.
    const nonCitableUncited = HostSurfaceItem.create(makeConfig("r_noncitable_title", "report"), {
      components: [
        { id: "root", component: "Card", title: "Score is 77", child: "g1" },
        { id: "g1", component: "InternalGauge", "@catalogId": "example.org/non-citable/v1", snapshot: { "@path": "/bindings/g_b" } },
      ],
      bindings: { g_b: { ref: "gauge-77" } },
    });
    assertHasErrorCode(nonCitableUncited, "evidence_unsupported", "non_citable_excluded_from_uncited", parityLog);

    // Stray uncited orphan block is still rejected by strict A2UI topology.
    const strayOrphan = HostSurfaceItem.create(makeConfig("r_stray_orphan", "report"), {
      components: [
        { id: "root", component: "Column", children: ["nar1"] },
        { id: "kpi_orphan", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        { id: "nar1", component: "Narrative", text: "Qualitative only." },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(strayOrphan, "schema_invalid", "stray_orphan_rejected", parityLog);

    // Narrative citing only bazi_blk cannot use numbers from uncited sibling kpi_blk.
    const crossBlockCite = HostSurfaceItem.create(makeConfig("r_cross_cite", "report"), {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk", "nar1"] },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
        { id: "nar1", component: "Narrative", text: "Gross margin 45.6%.", citations: ["bazi_blk"] },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
    });
    assertHasErrorCode(crossBlockCite, "evidence_unsupported", "narrative_cannot_use_uncited_sibling", parityLog);

    // Removing cited evidence rejects even when the remaining text is filter-hidden, and mutates nothing.
    const snapBefore = created.item.record();
    const removeEvidenceHidden = created.item.edit({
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
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
          { id: "nar_visible", component: "Narrative", text: "Qualitative overview.", visibleWhen: { filter: "period", in: ["annual"] } },
          { id: "nar_hidden", component: "Narrative", text: "Diluted EPS stood at 3.42.", visibleWhen: { filter: "period", in: ["quarterly"] } },
        ],
        bindings: {},
      },
    });
    assertHasErrorCode(removeEvidenceHidden, "evidence_unsupported", "remove_cited_evidence_hidden_text", parityLog);

    const snapAfter = created.item.record();
    assertEqual(snapAfter.rev, snapBefore.rev, "rejected edit leaves rev unchanged");
    assertEqual(snapAfter.editsUsed, snapBefore.editsUsed, "rejected edit leaves editsUsed unchanged");
    assertEqual(canonicalJson(snapAfter.components), canonicalJson(snapBefore.components), "rejected edit leaves components unchanged");
  });

  // ---------------------------------------------------------------------------
  // 3. Edit & Retry Lifecycle Contract (shared rev, baseRev, immutability, races)
  // ---------------------------------------------------------------------------
  await runCase("report.edit_and_retry_contract", async () => {
    const resolveCounter = { calls: 0 };
    const created = HostSurfaceItem.create(
      makeConfig("r_lifecycle", "report", {
        policy: createPresentationPolicy("report", { limits: { maxAttemptsPerBlock: 3 } }),
        statusOverrides: new Map([["kpi_blk", "failed"]]),
        resolveCounter,
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
      },
    );
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    assertEqual(resolveCounter.calls, 2, "two initial bindings resolved once");

    const item = created.item;
    const snap1 = item.record();
    const baziDigest1 = snap1.bindings["bazi_b"]!.digest;
    const kpiDigest1 = snap1.bindings["kpi_b"]!.digest;

    // Stale baseRev returns stale_base_rev + currentRev.
    const stale1 = item.edit({ baseRev: 99, submission: { components: snap1.components, bindings: {} } });
    assertHasErrorCode(stale1, "stale_base_rev", "stale_base_rev_on_edit", parityLog);
    assertEqual(stale1.ok ? -1 : stale1.currentRev, 1, "stale_base_rev reports currentRev");

    // Pre-checks on canRetryBlock.
    assertEqual(item.canRetryBlock("missing"), "unknown_block", "canRetryBlock unknown_block");
    assertEqual(item.canRetryBlock("bazi_blk"), "block_ready", "canRetryBlock block_ready");
    assertEqual(item.canRetryBlock("kpi_blk"), null, "canRetryBlock eligible for failed block");

    // Retrying an already-ready block returns block_ready and never invokes rerun.
    let readyRerunCalled = false;
    const readyRetry = await item.retryBlock("bazi_blk", async () => {
      readyRerunCalled = true;
      return { kind: "unavailable" };
    });
    assert(!readyRetry.ok && readyRetry.code === "block_ready", `Expected block_ready, got ${JSON.stringify(readyRetry)}`);
    assert(!readyRerunCalled, "rerun must not be called for ready block");

    // Unavailable retry returns typed `binding_unavailable`, leaves rev and attempts unchanged.
    const unavail = await item.retryBlock("kpi_blk", async () => ({ kind: "unavailable" }));
    assert(!unavail.ok && unavail.code === "binding_unavailable", `Expected binding_unavailable, got ${JSON.stringify(unavail)}`);
    assertEqual(item.record().rev, 1, "binding_unavailable leaves rev unchanged");
    assertEqual(item.record().bindings["kpi_b"]!.attempts.length, 1, "binding_unavailable records no attempt");

    // Untrusted retry source & invalid retry snapshot fail closed without bumping rev.
    const untrustedRetry = await item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:untrusted",
    }));
    assert(!untrustedRetry.ok && untrustedRetry.code === "source_untrusted", "untrusted retry source rejected");
    const invalidSnapRetry = await item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: { bad: true },
      sourceId: "mcp:findata-verified",
    }));
    assert(!invalidSnapRetry.ok && invalidSnapRetry.code === "snapshot_invalid", "invalid retry snapshot rejected");
    assertEqual(item.record().rev, 1, "rejected retries leave rev unchanged");

    // Failed retry attempt records a2 (failed) and bumps rev -> 2.
    const failedAttempt = await item.retryBlock("kpi_blk", async () => ({
      kind: "failed",
      failureCode: "UPSTREAM_TIMEOUT",
    }));
    assert(failedAttempt.ok && failedAttempt.rev === 2 && failedAttempt.attemptId === "a2" && failedAttempt.status === "failed", "failed attempt committed rev=2");

    // Stale baseRev=1 after retry bumped rev to 2 is rejected with currentRev=2!
    const staleAfterRetry = item.edit({ baseRev: 1, submission: { components: snap1.components, bindings: {} } });
    assertHasErrorCode(staleAfterRetry, "stale_base_rev", "stale_base_rev_after_retry", parityLog);
    assertEqual(staleAfterRetry.ok ? -1 : staleAfterRetry.currentRev, 2, "stale_base_rev after retry reports currentRev=2");

    // Successful retry a3 -> rev=3, status=ready, new digest, sibling digest untouched, no Turn/model/quota.
    const okRetry = await item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(okRetry.ok && okRetry.rev === 3 && okRetry.attemptId === "a3" && okRetry.status === "ready", "retry a3 succeeded");
    const snap3 = item.record();
    assertEqual(snap3.bindings["bazi_b"]!.digest, baziDigest1, "sibling digest untouched by retry");
    assert(snap3.bindings["kpi_b"]!.digest !== kpiDigest1, "retried block digest updated");
    assertEqual(snap3.turnsOpened, 1, "retry does not open Turn");
    assertEqual(snap3.modelCalls, 1, "retry does not call model");
    assertEqual(snap3.editsUsed, 0, "retry does not consume edit quota");

    // At attempt cap (3/3), retry returns attempt_limit and never invokes rerun.
    let atCapCalled = false;
    const capRes = await item.retryBlock("kpi_blk", async () => {
      atCapCalled = true;
      return { kind: "unavailable" };
    });
    assert(!capRes.ok && capRes.code === "attempt_limit", `Expected attempt_limit, got ${JSON.stringify(capRes)}`);
    assert(!atCapCalled, "rerun must not execute at attempt cap");

    // Edit at baseRev=3 keeps untouched bindings without re-resolving and preserves full attempt history!
    const editAddNar = item.edit({
      baseRev: 3,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk", "nar1"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
          { id: "nar1", component: "Narrative", text: "Updated Revenue 142.8M and EPS 3.85.", citations: ["kpi_blk"] },
        ],
        bindings: {},
      },
    });
    assert(editAddNar.ok && editAddNar.rev === 4, `Edit using retried v2 evidence failed: ${JSON.stringify(editAddNar)}`);
    assertEqual(resolveCounter.calls, 2, "untouched bindings must NOT be re-resolved on edit");
    const snap4 = item.record();
    assertEqual(snap4.bindings["bazi_b"]!.digest, baziDigest1, "untouched binding keeps digest across edit");
    assertEqual(snap4.bindings["kpi_b"]!.attempts.length, 3, "untouched binding keeps full attempt history");

    // Delete kpi_blk at rev=4 -> rev=5, then attempt to reuse kpi_blk id -> identity_immutable!
    const delEdit = item.edit({
      baseRev: 4,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["bazi_blk"] },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
        ],
        bindings: {},
      },
    });
    assert(delEdit.ok && delEdit.rev === 5, `Delete kpi_blk failed: ${JSON.stringify(delEdit)}`);

    const reuseId = item.edit({
      baseRev: 5,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["bazi_blk", "kpi_blk"] },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b_new" } },
        ],
        bindings: { kpi_b_new: { ref: "kpi-v1" } },
      },
    });
    assertHasErrorCode(reuseId, "identity_immutable", "reused_host_bound_id_rejected", parityLog);
  });

  await runCase("report.record_restore_round_trip_edit_and_retry", async () => {
    const resolveCounter = { calls: 0 };
    const config = makeConfig("r_restore", "report", {
      statusOverrides: new Map([["kpi_blk", "failed"]]),
      resolveCounter,
    });
    const created = HostSurfaceItem.create(
      config,
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
      },
      { uiInitial: { theme: "dark" } },
    );
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    const original = created.item;
    // Deleting bazi_blk retires its id, so the record carries a non-empty retired list.
    const delEdit = original.edit({
      baseRev: 1,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
          { id: "nar1", component: "Narrative", text: "Figures pending refresh." },
        ],
        bindings: {},
      },
    });
    assert(delEdit.ok && delEdit.rev === 2, `Delete edit failed: ${JSON.stringify(delEdit)}`);

    const stored = JSON.stringify(original.record());
    const parsed = JSON.parse(stored) as ReturnType<HostSurfaceItem["record"]>;
    assertEqual(JSON.stringify(parsed), stored, "record survives a JSON round trip unchanged");
    assertEqual(canonicalJson(parsed.retiredHostBoundIds), canonicalJson(["bazi_blk"]), "record lists retired ids");

    const callsBeforeRestore = resolveCounter.calls;
    const restoredResult = HostSurfaceItem.restore(config, parsed);
    assert(restoredResult.ok, `Restore failed: ${JSON.stringify(restoredResult)}`);
    const restored = restoredResult.item;
    assertEqual(resolveCounter.calls, callsBeforeRestore, "restore calls no resolver");
    assertEqual(JSON.stringify(restored.record()), stored, "restored item records the same state");

    const supported = new Set(["aimpact-inc/gen-ui/standard/v1", "aimpact-inc/fin-ui/v1", "astrozi-ai/bazi-ui/v1"]);
    assertEqual(
      JSON.stringify(restored.readForRenderer(supported)),
      JSON.stringify(original.readForRenderer(supported)),
      "restored readForRenderer matches the original",
    );
    assertEqual(
      JSON.stringify(restored.summaryEnvelope()),
      JSON.stringify(original.summaryEnvelope()),
      "restored summaryEnvelope matches the original",
    );

    const staleEdit = restored.edit({ baseRev: 1, submission: { components: parsed.components, bindings: {} } });
    assertHasErrorCode(staleEdit, "stale_base_rev", "restored_stale_base_rev", parityLog);
    assertEqual(staleEdit.ok ? -1 : staleEdit.currentRev, 2, "stale edit after restore reports the recorded rev");

    const recordedRevEdit = restored.edit({ baseRev: 2, submission: { components: parsed.components, bindings: {} } });
    assert(recordedRevEdit.ok && recordedRevEdit.rev === 3, `Edit at recorded rev failed: ${JSON.stringify(recordedRevEdit)}`);

    const retry = await restored.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(retry.ok && retry.rev === 4 && retry.attemptId === "a2" && retry.status === "ready", `Retry after restore failed: ${JSON.stringify(retry)}`);
    const afterRetry = restored.record();
    assertEqual(resolveCounter.calls, callsBeforeRestore, "edit and retry after restore call no resolver");
    assertEqual(afterRetry.editsUsed, parsed.editsUsed + 1, "only the edit charges editsUsed");
    assertEqual(afterRetry.turnsOpened, parsed.turnsOpened, "restore and retry open no Turn");
    assertEqual(afterRetry.modelCalls, parsed.modelCalls, "restore and retry call no model");
  });

  await runCase("report.edit_sets_ui_initial_of_the_new_rev", async () => {
    // An edit's uiInitial is the new rev's /ui; omitted, the new rev has none. The previous rev's
    // never carries over, and record/restore keep the current rev's.
    const config = makeConfig("r_ui_edit", "card");
    const supported = new Set(["aimpact-inc/gen-ui/standard/v1", "aimpact-inc/fin-ui/v1"]);
    const uiOf = (item: HostSurfaceItem) => {
      const read = item.readForRenderer(supported);
      return read.kind === "surface" ? canonicalJson(read.createSurface.createSurface.dataModel.ui) : read.kind;
    };
    const kpiBlock = { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } };
    const single = { id: "period", component: "ChoicePicker", label: "Period", value: { "@path": "/ui/period" }, options: [{ value: "annual", label: "Annual" }, { value: "quarterly", label: "Quarterly" }] };
    const multi = { ...single, value: { "@path": "/ui/periods" } };
    const created = HostSurfaceItem.create(
      config,
      { components: [{ id: "root", component: "Column", children: ["kpi_blk", "period"] }, kpiBlock, single], bindings: { kpi_b: { ref: "kpi-v1" } } },
      { uiInitial: { period: "annual" } },
    );
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    const item = created.item;
    assertEqual(uiOf(item), canonicalJson({ period: "annual" }), "rev 1 reads its uiInitial");

    const toMulti = item.edit({
      baseRev: 1,
      submission: { components: [{ id: "root", component: "Column", children: ["kpi_blk", "period"] }, kpiBlock, multi], bindings: {} },
      uiInitial: { periods: ["annual"] },
    });
    assert(toMulti.ok && toMulti.rev === 2, `Edit with uiInitial failed: ${JSON.stringify(toMulti)}`);
    assertEqual(uiOf(item), canonicalJson({ periods: ["annual"] }), "the edit's uiInitial reaches rev 2 and rev 1's does not carry over");
    const restored = HostSurfaceItem.restore(config, JSON.parse(JSON.stringify(item.record())));
    assert(restored.ok, `Restore failed: ${JSON.stringify(restored)}`);
    assertEqual(uiOf(restored.item), canonicalJson({ periods: ["annual"] }), "record and restore keep rev 2's uiInitial");

    const withoutUi = item.edit({
      baseRev: 2,
      submission: { components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock], bindings: {} },
    });
    assert(withoutUi.ok && withoutUi.rev === 3, `Edit without uiInitial failed: ${JSON.stringify(withoutUi)}`);
    assertEqual(uiOf(item), canonicalJson({}), "an edit without uiInitial starts rev 3 with none");
    assertEqual(canonicalJson(item.record().uiInitial), canonicalJson({}), "record carries rev 3's empty uiInitial");
    parityLog.push(`edit_ui_initial=>${uiOf(item)}`);
  });

  await runCase("report.retry_rejected_by_text_check_commits_nothing", async () => {
    // The app accepts a KPI title only for the 2026-12-09 observation; a retry that pins a
    // later snapshot must fail the same check admission runs, or its record could not restore.
    const config = makeConfig("r_retry_text", "report", {
      statusOverrides: new Map([["kpi_blk", "failed"]]),
      checkText: (input) =>
        input.ownBinding && (input.ownBinding.snapshotRoot as KpiSnapshot).asOf !== "2026-12-09"
          ? { ok: false, reason: "title is only valid for the 2026-12-09 observation" }
          : APP_CHECK_TEXT(input),
    });
    const created = HostSurfaceItem.create(config, {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk"] },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", title: "Quarterly KPIs", snapshot: { "@path": "/bindings/kpi_b" } },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    const before = JSON.stringify(created.item.record());

    const retry = await created.item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(!retry.ok && retry.code === "text_rejected", `Expected text_rejected retry, got ${JSON.stringify(retry)}`);
    assertEqual(retry.currentRev, 1, "rejected retry reports the unchanged rev");
    parityLog.push(`retry_text_rejected=>${retry.code}`);
    assertEqual(JSON.stringify(created.item.record()), before, "rejected retry commits nothing");
    assert(HostSurfaceItem.restore(config, JSON.parse(before)).ok, "record after the rejected retry restores");
  });

  await runCase("report.retry_discarded_after_reentrant_edit", async () => {
    // An app callback that commits an edit while retry re-admits its candidate leaves the
    // candidate built on a revision that no longer exists; the retry must commit nothing.
    for (const result of [
      { kind: "failed", failureCode: "upstream_timeout" },
      { kind: "snapshot", snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" },
    ] as const) {
      let item: HostSurfaceItem | undefined;
      let trap: (() => void) | undefined;
      const config = makeConfig(`r_retry_reentrant_${result.kind}`, "report", {
        statusOverrides: new Map([["kpi_blk", "failed"]]),
        checkText: (input) => {
          const fire = trap;
          trap = undefined;
          fire?.();
          return APP_CHECK_TEXT(input);
        },
      });
      const created = HostSurfaceItem.create(config, {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", title: "Quarterly KPIs", snapshot: { "@path": "/bindings/kpi_b" } },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
      item = created.item;
      let replaced: unknown;
      const retry = await item.retryBlock("kpi_blk", async () => {
        trap = () => {
          replaced = item!.edit({
            baseRev: 1,
            submission: {
              components: [
                { id: "root", component: "Column", children: ["nar1"] },
                { id: "nar1", component: "Narrative", text: "Figures pending refresh." },
              ],
              bindings: {},
            },
          });
        };
        return result;
      });
      assert(
        typeof replaced === "object" && replaced !== null && (replaced as { ok: boolean }).ok,
        `Reentrant edit (${result.kind}) did not commit: ${JSON.stringify(replaced)}`,
      );
      assert(!retry.ok && retry.code === "block_replaced" && retry.currentRev === 2, `Expected block_replaced at rev 2 (${result.kind}), got ${JSON.stringify(retry)}`);
      const rec = item.record();
      assertEqual(rec.rev, 2, `only the reentrant edit committed (${result.kind})`);
      assertEqual(Object.keys(rec.bindings).length, 0, `the replaced block's binding is gone (${result.kind})`);
      assert(HostSurfaceItem.restore(config, JSON.parse(JSON.stringify(rec))).ok, `record after the discarded retry restores (${result.kind})`);
      parityLog.push(`retry_reentrant_${result.kind}=>${retry.code}`);
    }
  });

  await runCase("report.retry_stale_revision_precedes_callback_failure", async () => {
    // Each app callback a retry runs after its rerun resumes commits an edit replacing the block
    // and then makes the retry fail; the stale revision must be reported, not the callback's failure.
    const kpiKey = "aimpact-inc/fin-ui/v1#KpiStrip";
    const hugeKpi: KpiSnapshot = {
      ...SAMPLE_KPI_SNAPSHOT,
      items: [{ id: "rev", label: "Revenue", kind: "amount", value: 1e303 }],
    };
    const points = [
      "validateSnapshot",
      "extractEvidence_scaled_to_infinity",
      "extractEvidence_extra_member",
      "checkText",
      "numberComparator",
    ] as const;
    for (const point of points) {
      let item: HostSurfaceItem | undefined;
      let trap: (() => void) | undefined;
      let fired = false;
      const fireAt = (at: string): boolean => {
        if (!point.startsWith(at) || !trap) return false;
        const edit = trap;
        trap = undefined;
        fired = true;
        edit();
        return true;
      };
      const adapters = makeAdapters(new Map([["kpi_blk", "failed"]]));
      const kpi = adapters.get(kpiKey)!;
      adapters.set(kpiKey, {
        validateSnapshot: (raw) =>
          fireAt("validateSnapshot") ? { ok: false, error: "rejected after an edit" } : kpi.validateSnapshot(raw),
        deriveStatus: (snap, ctx) => kpi.deriveStatus(snap, ctx),
        extractEvidence: (snap) => {
          const rows = kpi.extractEvidence(snap);
          return fireAt("extractEvidence") && point === "extractEvidence_extra_member"
            ? rows.map((row) => ({ ...row, label: "Revenue" }))
            : rows;
        },
      });
      const config = makeConfig(`r_retry_stale_${point}`, "report", {
        adapters,
        checkText: (input) => (fireAt("checkText") ? { ok: false, reason: "rejected after an edit" } : APP_CHECK_TEXT(input)),
        numberComparator: (scope) => {
          fireAt("numberComparator");
          return FIN_UI_NUMBER_HOOK(scope);
        },
      });
      const created = HostSurfaceItem.create(config, {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", title: "Quarterly KPIs", snapshot: { "@path": "/bindings/kpi_b" } },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
      item = created.item;
      const retry = await item.retryBlock("kpi_blk", async () => {
        trap = () => {
          const replaced = item!.edit({
            baseRev: 1,
            submission: {
              components: [
                { id: "root", component: "Column", children: ["nar1"] },
                { id: "nar1", component: "Narrative", text: "Figures pending refresh." },
              ],
              bindings: {},
            },
          });
          assert(replaced.ok, `Reentrant edit (${point}) did not commit: ${JSON.stringify(replaced)}`);
        };
        return {
          kind: "snapshot",
          snapshotRoot: point === "extractEvidence_scaled_to_infinity" ? hugeKpi : SAMPLE_KPI_SNAPSHOT_V2,
          sourceId: "mcp:findata-verified",
        };
      });
      assert(fired, `${point} was not called after the rerun resumed`);
      assert(!retry.ok && retry.code === "block_replaced" && retry.currentRev === 2, `${point}: expected block_replaced at rev 2, got ${JSON.stringify(retry)}`);
      const rec = item.record();
      assertEqual(rec.rev, 2, `only the reentrant edit committed (${point})`);
      assert(HostSurfaceItem.restore(config, JSON.parse(JSON.stringify(rec))).ok, `record after the discarded retry restores (${point})`);
      parityLog.push(`retry_stale_${point}=>${retry.code}`);
    }
  });

  await runCase("report.committed_state_is_json_projection", async () => {
    // Live state equals what record() writes: a snapshot or evidence row is committed as its JSON
    // projection, so restore reads back exactly the state the original item checks against.
    const kpiKey = "aimpact-inc/fin-ui/v1#KpiStrip";
    const kpiBlock = { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", title: "Quarterly KPIs", snapshot: { "@path": "/bindings/kpi_b" } };
    const baziBlock = { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } };
    const roundTrips = (config: HostItemConfig, item: HostSurfaceItem, label: string) => {
      const stored = JSON.stringify(item.record());
      const restored = HostSurfaceItem.restore(config, JSON.parse(stored));
      assert(restored.ok, `${label}: restore failed: ${JSON.stringify(restored)}`);
      assertEqual(JSON.stringify(restored.item.record()), stored, `${label} round trips`);
      return restored.item;
    };

    // 1. An own undefined member is dropped before the digest is computed.
    const percentOnly = {
      asOf: "2026-12-09",
      currency: undefined,
      subject: SAMPLE_KPI_SNAPSHOT.subject,
      items: [{ id: "gm", label: "Gross Margin", kind: "percent", value: 45.6 }],
    };
    const baseResolver = makeResolver();
    const percentConfig = makeConfig("r_projection", "report", {
      resolver: (entry, name) =>
        entry.ref === "kpi-v1" ? { ok: true, snapshotRoot: percentOnly, sourceId: "mcp:findata-verified" } : baseResolver(entry, name),
    });
    const created = HostSurfaceItem.create(percentConfig, {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    roundTrips(percentConfig, created.item, "create with an undefined member");
    const editBase = HostSurfaceItem.create(percentConfig, {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "bazi-case-0" } },
    });
    assert(editBase.ok, `Create failed: ${JSON.stringify(editBase)}`);
    const added = editBase.item.edit({
      baseRev: 1,
      submission: {
        components: [{ id: "root", component: "Column", children: ["bazi_blk", "kpi_blk"] }, baziBlock, kpiBlock],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    });
    assert(added.ok, `Adding edit failed: ${JSON.stringify(added)}`);
    roundTrips(percentConfig, editBase.item, "adding edit with an undefined member");

    // 2. Signed zeros from a retry extractor are committed as 0, so a comparator that tells
    //    -0 from 0 judges the original and the restored item alike.
    let strict = false;
    const signedAdapters = makeAdapters(new Map([["kpi_blk", "failed"]]));
    const signedKpi = signedAdapters.get(kpiKey)!;
    signedAdapters.set(kpiKey, {
      ...signedKpi,
      extractEvidence: (snap) => [
        ...signedKpi.extractEvidence(snap),
        { value: -0, unit: "plain" },
        { value: -Number.MIN_VALUE / 100, unit: "plain" },
      ],
    });
    const signedConfig = makeConfig("r_projection", "report", {
      adapters: signedAdapters,
      numberComparator: (scope) =>
        strict && scope.evidence.some((e) => Object.is(e.value, -0))
          ? { ok: false, token: "-0", reason: "evidence holds a signed zero" }
          : FIN_UI_NUMBER_HOOK(scope),
    });
    const signed = HostSurfaceItem.create(signedConfig, {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(signed.ok, `Create failed: ${JSON.stringify(signed)}`);
    const signedRetry = await signed.item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(signedRetry.ok, `Retry failed: ${JSON.stringify(signedRetry)}`);
    const signedRestored = roundTrips(signedConfig, signed.item, "signed-zero evidence");
    strict = true;
    const sameEdit = { baseRev: 2, submission: { components: signed.item.record().components, bindings: {} } };
    const originalEdit = signed.item.edit(sameEdit);
    const restoredEdit = signedRestored.edit(sameEdit);
    assert(originalEdit.ok && restoredEdit.ok, `original and restored item judge the edit alike: ${JSON.stringify([originalEdit, restoredEdit])}`);
    // JSON.parse reads "-0" as -0; restore commits and checks the projection, as create does.
    const signedText = JSON.stringify(signed.item.record()).replaceAll('{"value":0,"unit":"plain"}', '{"value":-0,"unit":"plain"}');
    assert(signedText.includes('"value":-0'), "record text carries a signed zero");
    const fromSignedText = HostSurfaceItem.restore(signedConfig, JSON.parse(signedText));
    assert(fromSignedText.ok, `Restore with -0 evidence failed: ${JSON.stringify(fromSignedText)}`);
    const signedTextEdit = fromSignedText.item.edit({ ...sameEdit, baseRev: fromSignedText.item.record().rev });
    assert(signedTextEdit.ok, `Restored item judges -0 evidence as committed 0: ${JSON.stringify(signedTextEdit)}`);

    // 3. The item keeps no reference to an evidence row the extractor caches.
    const cachedRow = { value: 7, unit: "plain" as const };
    const cachingAdapters = makeAdapters(new Map([["kpi_blk", "failed"]]));
    const cachingKpi = cachingAdapters.get(kpiKey)!;
    cachingAdapters.set(kpiKey, { ...cachingKpi, extractEvidence: (snap) => [...cachingKpi.extractEvidence(snap), cachedRow] });
    const cachingConfig = makeConfig("r_projection", "report", { adapters: cachingAdapters });
    const caching = HostSurfaceItem.create(cachingConfig, {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(caching.ok, `Create failed: ${JSON.stringify(caching)}`);
    const cachingRetry = await caching.item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(cachingRetry.ok, `Retry failed: ${JSON.stringify(cachingRetry)}`);
    cachedRow.value = Infinity;
    assertEqual(caching.item.record().bindings.kpi_b!.evidence.at(-1)!.value, 7, "committed evidence ignores the cached row");
    roundTrips(cachingConfig, caching.item, "evidence after the cached row changed");
    // 4. The checks run on the snapshot as the app returned it: an unexpected own key is
    //    rejected even when it holds undefined, which the projection would drop.
    const undefinedKey = { ...SAMPLE_KPI_SNAPSHOT, unexpected: undefined };
    const undefinedConfig = (failed: boolean) =>
      makeConfig("r_projection", "report", {
        statusOverrides: failed ? new Map([["kpi_blk", "failed"]]) : undefined,
        resolver: (entry, name) =>
          !failed && entry.ref === "kpi-v1"
            ? { ok: true, snapshotRoot: undefinedKey, sourceId: "mcp:findata-verified" }
            : baseResolver(entry, name),
      });
    const undefinedCreate = HostSurfaceItem.create(undefinedConfig(false), {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(undefinedCreate, "snapshot_invalid", "create_raw_unexpected_key", parityLog);
    const undefinedEditBase = HostSurfaceItem.create(undefinedConfig(false), {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "bazi-case-0" } },
    });
    assert(undefinedEditBase.ok, `Create failed: ${JSON.stringify(undefinedEditBase)}`);
    const undefinedEdit = undefinedEditBase.item.edit({
      baseRev: 1,
      submission: {
        components: [{ id: "root", component: "Column", children: ["bazi_blk", "kpi_blk"] }, baziBlock, kpiBlock],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    });
    assertHasErrorCode(undefinedEdit, "snapshot_invalid", "edit_raw_unexpected_key", parityLog);
    assertEqual(undefinedEditBase.item.record().rev, 1, "rejected adding edit commits nothing");
    const undefinedRetryBase = HostSurfaceItem.create(undefinedConfig(true), {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(undefinedRetryBase.ok, `Create failed: ${JSON.stringify(undefinedRetryBase)}`);
    const undefinedRetry = await undefinedRetryBase.item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: undefinedKey,
      sourceId: "mcp:findata-verified",
    }));
    assert(!undefinedRetry.ok && undefinedRetry.code === "snapshot_invalid", `Expected snapshot_invalid retry, got ${JSON.stringify(undefinedRetry)}`);
    parityLog.push(`retry_raw_unexpected_key=>${undefinedRetry.code}`);

    // 5. A scalar root is projected too: -0 is committed, derived from and extracted from as 0.
    const seen: unknown[] = [];
    const scalarAdapters = makeAdapters();
    scalarAdapters.set("astrozi-ai/bazi-ui/v1#PaipanGrid", {
      validateSnapshot: (raw) => (typeof raw === "number" ? { ok: true } : { ok: false, error: "number root expected" }),
      deriveStatus: (snap) => {
        seen.push(snap);
        return "partial";
      },
      extractEvidence: (snap) => {
        seen.push(snap);
        return [];
      },
    });
    const scalarConfig = makeConfig("r_projection", "report", {
      adapters: scalarAdapters,
      resolver: (entry, name) =>
        entry.ref === "bazi-case-0" ? { ok: true, snapshotRoot: -0, sourceId: "engine:iching-bazi-v0.9" } : baseResolver(entry, name),
    });
    const scalar = HostSurfaceItem.create(scalarConfig, {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "bazi-case-0" } },
    });
    assert(scalar.ok, `Create with a -0 root failed: ${JSON.stringify(scalar)}`);
    const scalarRetry = await scalar.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: -0,
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(scalarRetry.ok, `Retry with a -0 root failed: ${JSON.stringify(scalarRetry)}`);
    assert(seen.length >= 2 && seen.every((v) => Object.is(v, 0)), `committed-state checks saw ${seen.map((v) => (Object.is(v, -0) ? "-0" : String(v))).join(", ")}`);
    roundTrips(scalarConfig, scalar.item, "-0 snapshot root");
    // 6. Both the value as returned and its projection must pass the adapter validator.
    const withPaipanValidator = (validateSnapshot: (raw: unknown) => { ok: true } | { ok: false; error: string }, root: unknown) => {
      const adapters = makeAdapters();
      adapters.set("astrozi-ai/bazi-ui/v1#PaipanGrid", {
        validateSnapshot,
        deriveStatus: () => "partial",
        extractEvidence: () => [],
      });
      return makeConfig("r_projection", "report", {
        adapters,
        resolver: (entry, name) =>
          entry.ref === "bazi-case-0" ? { ok: true, snapshotRoot: root, sourceId: "engine:iching-bazi-v0.9" } : baseResolver(entry, name),
      });
    };
    const refuseSignedZero = (raw: unknown) =>
      typeof raw === "number" && !Object.is(raw, -0) ? { ok: true as const } : { ok: false as const, error: "-0 is not a selection" };
    const requireNote = (raw: unknown) =>
      typeof raw === "object" && raw !== null && Object.hasOwn(raw, "note") ? { ok: true as const } : { ok: false as const, error: "note member required" };
    const refuseZero = (raw: unknown) =>
      typeof raw === "number" && !Object.is(raw, 0) ? { ok: true as const } : { ok: false as const, error: "0 is not a selection" };
    for (const [label, validate, root] of [
      ["raw_signed_zero", refuseSignedZero, -0],
      ["projection_drops_required_member", requireNote, { note: undefined }],
    ] as const) {
      const config = withPaipanValidator(validate, root);
      const createdBad = HostSurfaceItem.create(config, {
        components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
        bindings: { bazi_b: { ref: "bazi-case-0" } },
      });
      assertHasErrorCode(createdBad, "snapshot_invalid", `create_${label}`, parityLog);
      const base = HostSurfaceItem.create(config, {
        components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assert(base.ok, `Create failed: ${JSON.stringify(base)}`);
      const addEdit = base.item.edit({
        baseRev: 1,
        submission: {
          components: [{ id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] }, kpiBlock, baziBlock],
          bindings: { bazi_b: { ref: "bazi-case-0" } },
        },
      });
      assertHasErrorCode(addEdit, "snapshot_invalid", `edit_${label}`, parityLog);
      assertEqual(base.item.record().rev, 1, `rejected adding edit commits nothing (${label})`);
    }
    const zeroConfig = withPaipanValidator(refuseZero, 1);
    const fromOne = HostSurfaceItem.create(zeroConfig, {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "bazi-case-0" } },
    });
    assert(fromOne.ok, `Create with root 1 failed: ${JSON.stringify(fromOne)}`);
    const beforeZeroRetry = JSON.stringify(fromOne.item.record());
    const toSignedZero = await fromOne.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: -0,
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(!toSignedZero.ok && toSignedZero.code === "snapshot_invalid", `Expected snapshot_invalid retry, got ${JSON.stringify(toSignedZero)}`);
    assertEqual(JSON.stringify(fromOne.item.record()), beforeZeroRetry, "rejected -0 retry commits nothing");
    parityLog.push(`retry_projection_rejected=>${toSignedZero.code}`);
    // 7. A resolution's value and projection belong to that resolution alone: a rejected
    //    resolution (untrusted, so never validated) leaves nothing a later operation can read.
    const plusZeroOnly = (raw: unknown) =>
      typeof raw === "number" && !Object.is(raw, -0) ? { ok: true as const } : { ok: false as const, error: "-0 is not a selection" };
    const scopedAdapters = makeAdapters();
    scopedAdapters.set("astrozi-ai/bazi-ui/v1#PaipanGrid", {
      validateSnapshot: plusZeroOnly,
      deriveStatus: () => "partial",
      extractEvidence: () => [],
    });
    const scopedRoots: Readonly<Record<string, { readonly root: number; readonly sourceId: string }>> = {
      "bazi-case-0": { root: 1, sourceId: "engine:iching-bazi-v0.9" },
      "untrusted-neg": { root: -0, sourceId: "untrusted:feed" },
      "trusted-zero": { root: 0, sourceId: "engine:iching-bazi-v0.9" },
    };
    const scopedConfig = makeConfig("r_projection", "report", {
      adapters: scopedAdapters,
      resolver: (entry) => {
        const hit = scopedRoots[entry.ref as string];
        return hit ? { ok: true, snapshotRoot: hit.root, sourceId: hit.sourceId } : { ok: false };
      },
    });
    const secondBazi = { id: "bazi_two", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_c" } };
    const addSecond = (ref: string) => ({
      components: [{ id: "root", component: "Column", children: ["bazi_blk", "bazi_two"] }, baziBlock, secondBazi],
      bindings: { bazi_c: { ref } },
    });
    const scoped = HostSurfaceItem.create(scopedConfig, {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "bazi-case-0" } },
    });
    assert(scoped.ok, `Create failed: ${JSON.stringify(scoped)}`);
    const untrustedEdit = scoped.item.edit({ baseRev: 1, submission: addSecond("untrusted-neg") });
    assertHasErrorCode(untrustedEdit, "source_untrusted", "edit_untrusted_signed_zero", parityLog);
    const zeroRetry = await scoped.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: 0,
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(zeroRetry.ok && zeroRetry.rev === 2, `Retry with +0 after a rejected edit failed: ${JSON.stringify(zeroRetry)}`);

    const untrustedCreate = HostSurfaceItem.create(scopedConfig, {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "untrusted-neg" } },
    });
    assertHasErrorCode(untrustedCreate, "source_untrusted", "create_untrusted_signed_zero", parityLog);
    const afterRejectedCreate = HostSurfaceItem.create(scopedConfig, {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "bazi-case-0" } },
    });
    assert(afterRejectedCreate.ok, `Create failed: ${JSON.stringify(afterRejectedCreate)}`);
    const zeroEdit = afterRejectedCreate.item.edit({ baseRev: 1, submission: addSecond("trusted-zero") });
    assert(zeroEdit.ok && zeroEdit.rev === 2, `Adding edit with +0 after a rejected create failed: ${JSON.stringify(zeroEdit)}`);

    // 8. checkText reads the committed projection at create and at restore alike.
    const signedKpiSnapshot = { ...SAMPLE_KPI_SNAPSHOT, items: [{ id: "rev", label: "Revenue", kind: "amount", value: -0 }] };
    const sawSignedZero: boolean[] = [];
    const signTextConfig = makeConfig("r_projection", "report", {
      resolver: (entry, name) =>
        entry.ref === "kpi-v1" ? { ok: true, snapshotRoot: signedKpiSnapshot, sourceId: "mcp:findata-verified" } : baseResolver(entry, name),
      checkText: (input) => {
        if (input.ownBinding) sawSignedZero.push(Object.is((input.ownBinding.snapshotRoot as KpiSnapshot).items[0]!.value, -0));
        return APP_CHECK_TEXT(input);
      },
    });
    const signText = HostSurfaceItem.create(signTextConfig, {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(signText.ok, `Create failed: ${JSON.stringify(signText)}`);
    const atCreate = sawSignedZero.splice(0);
    roundTrips(signTextConfig, signText.item, "checkText over a -0 member");
    assert(
      atCreate.length > 0 && sawSignedZero.length > 0 && [...atCreate, ...sawSignedZero].every((seen) => !seen),
      `checkText saw -0 at create ${JSON.stringify(atCreate)} and at restore ${JSON.stringify(sawSignedZero)}`,
    );
    parityLog.push("committed_json_projection=>ok");
  });

  await runCase("report.projection_accepts_only_plain_json", async () => {
    // The persisted form is built without running app code: a toJSON member (whatever it
    // returns, however often it is called) is rejected where JSON.stringify would have used it.
    const nest = (levels: number): unknown => {
      let value: unknown = 0;
      for (let i = 0; i < levels; i += 1) value = [value];
      return value;
    };
    const withToJson = (toJSON: () => unknown) => Object.defineProperty({ tree: [] as unknown[] }, "toJSON", { value: toJSON });
    const variants: readonly (readonly [string, () => object])[] = [
      ["toJSON_depth_65", () => withToJson(() => ({ tree: nest(64) }))],
      [
        "toJSON_second_call_invalid",
        () => {
          let calls = 0;
          return withToJson(() => ((calls += 1) === 1 ? { tree: [] } : { tree: "not an array" }));
        },
      ],
      ["toJSON_undefined", () => withToJson(() => undefined)],
      ["toJSON_infinity", () => withToJson(() => ({ tree: [Infinity] }))],
      [
        "sparse_array_with_extra_member",
        () => {
          const tree: unknown[] = [0, 0, 0];
          delete tree[1];
          return { tree: Object.assign(tree, { x: 0 }) };
        },
      ],
      ["sparse_array_with_minus_one_member", () => ({ tree: Object.assign(new Array(1), { "-1": 0 }) })],
    ];
    const outcome = async (run: () => unknown): Promise<unknown> => {
      try {
        return await run();
      } catch (error) {
        return { thrown: String(error) };
      }
    };
    const rejectedWith = (res: unknown, code: string): boolean => {
      const r = res as { ok?: boolean; code?: string; errors?: { code: string }[] };
      return r.ok === false && (r.code === code || (r.errors ?? []).some((e) => e.code === code));
    };
    const treeOnly = (raw: unknown) =>
      typeof raw === "object" && raw !== null && Object.keys(raw).join() === "tree" && Array.isArray((raw as { tree: unknown }).tree)
        ? { ok: true as const }
        : { ok: false as const, error: "exactly one array member named tree" };
    const kpiBlock = { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } };
    const baziBlock = { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } };
    const baseResolver = makeResolver();
    for (const [label, make] of variants) {
      const adapters = makeAdapters();
      adapters.set("astrozi-ai/bazi-ui/v1#PaipanGrid", { validateSnapshot: treeOnly, deriveStatus: () => "partial", extractEvidence: () => [] });
      const config = makeConfig("r_plain_json", "report", {
        adapters,
        resolver: (entry, name) =>
          entry.ref === "bazi-bad"
            ? { ok: true, snapshotRoot: make(), sourceId: "engine:iching-bazi-v0.9" }
            : entry.ref === "bazi-ok"
              ? { ok: true, snapshotRoot: { tree: [] }, sourceId: "engine:iching-bazi-v0.9" }
              : baseResolver(entry, name),
      });
      const created = await outcome(() =>
        HostSurfaceItem.create(config, {
          components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
          bindings: { bazi_b: { ref: "bazi-bad" } },
        }),
      );
      assert(rejectedWith(created, "snapshot_invalid"), `create ${label}: ${JSON.stringify(created)}`);

      const editBase = HostSurfaceItem.create(config, {
        components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assert(editBase.ok, `Create failed: ${JSON.stringify(editBase)}`);
      const edited = await outcome(() =>
        editBase.item.edit({
          baseRev: 1,
          submission: {
            components: [{ id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] }, kpiBlock, baziBlock],
            bindings: { bazi_b: { ref: "bazi-bad" } },
          },
        }),
      );
      assert(rejectedWith(edited, "snapshot_invalid"), `edit ${label}: ${JSON.stringify(edited)}`);
      assertEqual(editBase.item.record().rev, 1, `rejected edit commits nothing (${label})`);

      const retryBase = HostSurfaceItem.create(config, {
        components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
        bindings: { bazi_b: { ref: "bazi-ok" } },
      });
      assert(retryBase.ok, `Create failed: ${JSON.stringify(retryBase)}`);
      const beforeRetry = JSON.stringify(retryBase.item.record());
      const retried = await outcome(() =>
        retryBase.item.retryBlock("bazi_blk", async () => ({ kind: "snapshot", snapshotRoot: make(), sourceId: "engine:iching-bazi-v0.9" })),
      );
      assert(rejectedWith(retried, "snapshot_invalid"), `retry ${label}: ${JSON.stringify(retried)}`);
      assertEqual(JSON.stringify(retryBase.item.record()), beforeRetry, `rejected retry commits nothing (${label})`);

      const uiCreated = await outcome(() =>
        HostSurfaceItem.create(config, {
          components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
          bindings: { kpi_b: { ref: "kpi-v1" } },
        }, { uiInitial: make() as Record<string, unknown> }),
      );
      assert(rejectedWith(uiCreated, "schema_invalid"), `uiInitial ${label}: ${JSON.stringify(uiCreated)}`);
      const uiEdited = await outcome(() =>
        editBase.item.edit({
          baseRev: 1,
          submission: { components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock], bindings: {} },
          uiInitial: make() as Record<string, unknown>,
        }),
      );
      assertEqual(
        JSON.stringify((uiEdited as { errors?: unknown }).errors),
        JSON.stringify((uiCreated as { errors?: unknown }).errors),
        `edit refuses uiInitial ${label} as create does`,
      );
      assertEqual(editBase.item.record().rev, 1, `edit with uiInitial ${label} commits nothing`);
      parityLog.push(`plain_json_${label}=>rejected`);
    }
  });

  await runCase("report.persisted_depth_limit", async () => {
    // One JSON nesting bound (64 levels, root = 1) for uiInitial and every snapshot: depth 64
    // commits and round trips; depth 65 is rejected at create, retry and restore alike.
    const limit = 64;
    const nest = (levels: number): unknown => {
      let value: unknown = 0;
      for (let i = 0; i < levels; i += 1) value = [value];
      return value;
    };
    const deepSelection = (depth: number) => ({ ...fixtures.baziSelection, interactions: nest(depth - 1) });
    const tooDeepAt = (pointer: string) => `${pointer}${"/0".repeat(limit - 1)}`;
    const submission = {
      components: [
        { id: "root", component: "Column", children: ["bazi_blk"] },
        { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/panel" } },
      ],
      bindings: { panel: { ref: "bazi-case-0" } },
    };
    const config = makeConfig("r_depth", "report", { statusOverrides: new Map([["bazi_blk", "failed"]]) });
    const roundTrip = (item: HostSurfaceItem, label: string): string => {
      const stored = JSON.stringify(item.record());
      const restored = HostSurfaceItem.restore(config, JSON.parse(stored));
      assert(restored.ok, `${label} restore failed: ${JSON.stringify(restored)}`);
      assertEqual(JSON.stringify(restored.item.record()), stored, `${label} round trips`);
      return stored;
    };

    const created = HostSurfaceItem.create(config, submission, { uiInitial: { tree: nest(limit - 1) } });
    assert(created.ok, `Create at depth ${limit} failed: ${JSON.stringify(created)}`);
    const createdRecord = roundTrip(created.item, `uiInitial at depth ${limit}`);
    const retry = await created.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: deepSelection(limit),
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(retry.ok && retry.rev === 2, `Retry at depth ${limit} failed: ${JSON.stringify(retry)}`);
    const retriedRecord = roundTrip(created.item, `snapshot at depth ${limit}`);

    const deepUi = HostSurfaceItem.create(config, submission, { uiInitial: { tree: nest(limit) } });
    const deepResolved = HostSurfaceItem.create(
      makeConfig("r_depth", "report", {
        resolver: () => ({ ok: true, snapshotRoot: deepSelection(limit + 1), sourceId: "engine:iching-bazi-v0.9" }),
      }),
      submission,
    );
    const restoreUi = HostSurfaceItem.restore(config, { ...JSON.parse(createdRecord), uiInitial: { tree: nest(limit) } });
    const deepSnapshotRecord = JSON.parse(retriedRecord);
    deepSnapshotRecord.bindings.panel.snapshotRoot = deepSelection(limit + 1);
    deepSnapshotRecord.bindings.panel.digest = snapshotDigest(deepSnapshotRecord.bindings.panel.snapshotRoot);
    deepSnapshotRecord.bindings.panel.attempts.at(-1).digest = deepSnapshotRecord.bindings.panel.digest;
    const restoreSnapshot = HostSurfaceItem.restore(config, deepSnapshotRecord);
    const deepComponentRecord = JSON.parse(createdRecord);
    // Admission caps components itself, but only after its byte check, which overflows the call
    // stack on this input; the bound rejects it first instead of throwing out of restore.
    deepComponentRecord.components[1].extra = nest(100000);
    const byteCapped = createPresentationPolicy("report", {
      limits: { ...getPresentationPolicy(defaultPresentations, "report").limits, maxPayloadBytes: 1_000_000 },
    });
    const restoreComponent = HostSurfaceItem.restore(makeConfig("r_depth", "report", { policy: byteCapped }), deepComponentRecord);
    const baseResolver = makeResolver();
    const editTarget = HostSurfaceItem.create(
      makeConfig("r_depth", "report", {
        resolver: (entry, name) =>
          entry.ref === "deep"
            ? { ok: true, snapshotRoot: deepSelection(limit + 1), sourceId: "engine:iching-bazi-v0.9" }
            : baseResolver(entry, name),
      }),
      submission,
    );
    assert(editTarget.ok, `Create failed: ${JSON.stringify(editTarget)}`);
    const deepEdit = editTarget.item.edit({
      baseRev: 1,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["bazi_blk", "bazi_deep"] },
          submission.components[1]!,
          { id: "bazi_deep", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/deep_b" } },
        ],
        bindings: { deep_b: { ref: "deep" } },
      },
    });
    assertEqual(editTarget.item.record().rev, 1, "rejected deep edit commits nothing");
    const rejected = [
      ["create_ui_too_deep", deepUi, "schema_invalid", tooDeepAt("/uiInitial/tree")],
      ["edit_snapshot_too_deep", deepEdit, "snapshot_invalid", "/bindings/deep_b"],
      ["create_snapshot_too_deep", deepResolved, "snapshot_invalid", "/bindings/panel"],
      ["restore_ui_too_deep", restoreUi, "schema_invalid", tooDeepAt("/uiInitial/tree")],
      ["restore_snapshot_too_deep", restoreSnapshot, "snapshot_invalid", tooDeepAt("/bindings/panel/snapshotRoot/interactions")],
      ["restore_component_too_deep", restoreComponent, "schema_invalid", tooDeepAt("/components/1/extra")],
    ] as const;
    for (const [label, res, code, pointer] of rejected) {
      assertHasErrorCode(res, code, label, parityLog);
      assert(
        !res.ok && res.errors.some((e) => e.code === code && e.pointer === pointer),
        `${label}: expected ${code}@${pointer}, got ${JSON.stringify(res).slice(0, 300)}`,
      );
    }
    const retryTarget = HostSurfaceItem.create(
      makeConfig("r_depth", "report", { statusOverrides: new Map([["bazi_blk", "failed"]]) }),
      submission,
    );
    assert(retryTarget.ok, `Create failed: ${JSON.stringify(retryTarget)}`);
    const beforeDeepRetry = JSON.stringify(retryTarget.item.record());
    const deepRetry = await retryTarget.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: deepSelection(limit + 1),
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(!deepRetry.ok && deepRetry.code === "snapshot_invalid", `Expected snapshot_invalid retry, got ${JSON.stringify(deepRetry).slice(0, 300)}`);
    assertEqual(JSON.stringify(retryTarget.item.record()), beforeDeepRetry, "rejected deep retry commits nothing");
    parityLog.push(`retry_snapshot_too_deep=>${deepRetry.code}`);
  });

  await runCase("report.non_finite_numbers_rejected_at_every_persist_point", async () => {
    // JSON.parse yields Infinity for 1e400 and JSON.stringify writes it back as null, so create,
    // retry and restore all reject a non-finite number instead of committing a value record() loses.
    const submission = {
      components: [
        { id: "root", component: "Column", children: ["bazi_blk"] },
        { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/panel" } },
      ],
      bindings: { panel: { ref: "bazi-case-0" } },
    };
    const nonFiniteSelection = () => ({ ...fixtures.baziSelection, interactions: JSON.parse("-1e400") as number });
    const failedConfig = () => makeConfig("r_nonfinite", "report", { statusOverrides: new Map([["bazi_blk", "failed"]]) });
    const config = failedConfig();
    const created = HostSurfaceItem.create(config, submission);
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    const stored = JSON.stringify(created.item.record());

    const createUi = HostSurfaceItem.create(failedConfig(), submission, { uiInitial: { limit: JSON.parse("1e400") as number } });
    const createSnapshot = HostSurfaceItem.create(
      makeConfig("r_nonfinite", "report", {
        resolver: () => ({ ok: true, snapshotRoot: nonFiniteSelection(), sourceId: "engine:iching-bazi-v0.9" }),
      }),
      submission,
    );
    const restoreUi = HostSurfaceItem.restore(config, JSON.parse(stored.replace(`"uiInitial":{}`, `"uiInitial":{"limit":1e400}`)));
    const snapshotRecord = JSON.parse(stored);
    snapshotRecord.bindings.panel.snapshotRoot = nonFiniteSelection();
    snapshotRecord.bindings.panel.digest = snapshotDigest(snapshotRecord.bindings.panel.snapshotRoot);
    snapshotRecord.bindings.panel.attempts.at(-1).digest = snapshotRecord.bindings.panel.digest;
    const restoreSnapshot = HostSurfaceItem.restore(config, snapshotRecord);
    const rejected = [
      ["create_ui_non_finite", createUi, "schema_invalid", "/uiInitial/limit"],
      ["create_snapshot_non_finite", createSnapshot, "snapshot_invalid", "/bindings/panel"],
      ["restore_ui_non_finite", restoreUi, "schema_invalid", "/uiInitial/limit"],
      ["restore_snapshot_non_finite", restoreSnapshot, "snapshot_invalid", "/bindings/panel/snapshotRoot/interactions"],
    ] as const;
    for (const [label, res, code, pointer] of rejected) {
      assertHasErrorCode(res, code, label, parityLog);
      assert(
        !res.ok && res.errors.some((e) => e.code === code && e.pointer === pointer),
        `${label}: expected ${code}@${pointer}, got ${JSON.stringify(res).slice(0, 300)}`,
      );
    }
    const retry = await created.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: nonFiniteSelection(),
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(!retry.ok && retry.code === "snapshot_invalid", `Expected snapshot_invalid retry, got ${JSON.stringify(retry)}`);
    assertEqual(JSON.stringify(created.item.record()), stored, "rejected non-finite retry commits nothing");
    parityLog.push(`retry_snapshot_non_finite=>${retry.code}`);

    // The adapter validator sees a snapshot as returned before it is projected: a trusted
    // non-finite snapshot reaches it at create, edit and retry before admission rejects it.
    const gridKey = "astrozi-ai/bazi-ui/v1#PaipanGrid";
    const seen: unknown[] = [];
    const tracedAdapters = (statusOverrides?: ReadonlyMap<string, BlockStatus>) => {
      const adapters = makeAdapters(statusOverrides);
      const grid = adapters.get(gridKey)!;
      adapters.set(gridKey, {
        ...grid,
        validateSnapshot: (raw) => {
          seen.push(raw);
          return grid.validateSnapshot(raw);
        },
      });
      return adapters;
    };
    const baseResolver = makeResolver();
    const badSelection = nonFiniteSelection();
    const tracedConfig = (statusOverrides?: ReadonlyMap<string, BlockStatus>) =>
      makeConfig("r_nonfinite", "report", {
        adapters: tracedAdapters(statusOverrides),
        resolver: (entry, name) =>
          entry.ref === "bad" ? { ok: true, snapshotRoot: badSelection, sourceId: "engine:iching-bazi-v0.9" } : baseResolver(entry, name),
      });
    const createTraced = HostSurfaceItem.create(tracedConfig(), { ...submission, bindings: { panel: { ref: "bad" } } });
    assert(!createTraced.ok && createTraced.errors.some((e) => e.code === "snapshot_invalid"), `create: ${JSON.stringify(createTraced)}`);
    assert(seen.includes(badSelection), "create validates the non-finite snapshot as returned");
    seen.length = 0;
    const kpiBlock = { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } };
    const editTraced = HostSurfaceItem.create(tracedConfig(), {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(editTraced.ok, `Create failed: ${JSON.stringify(editTraced)}`);
    const addBad = editTraced.item.edit({
      baseRev: 1,
      submission: {
        components: [{ id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] }, kpiBlock, submission.components[1]!],
        bindings: { panel: { ref: "bad" } },
      },
    });
    assert(!addBad.ok && addBad.code === "snapshot_invalid", `edit: ${JSON.stringify(addBad)}`);
    assert(seen.includes(badSelection), "edit validates the non-finite snapshot as returned");
    seen.length = 0;
    const retryTraced = HostSurfaceItem.create(tracedConfig(new Map([["bazi_blk", "failed"]])), submission);
    assert(retryTraced.ok, `Create failed: ${JSON.stringify(retryTraced)}`);
    const retryBad = await retryTraced.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: badSelection,
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(!retryBad.ok && retryBad.code === "snapshot_invalid", `retry: ${JSON.stringify(retryBad)}`);
    assert(seen.includes(badSelection), "retry validates the non-finite snapshot as returned");

    // Admission's own order: validate as returned, project only what passed, validate the projection.
    for (const accept of [true, false]) {
      const trace: string[] = [];
      const adapters = makeAdapters();
      const grid = adapters.get(gridKey)!;
      adapters.set(gridKey, {
        ...grid,
        validateSnapshot: (raw) => {
          trace.push("validate");
          return accept ? grid.validateSnapshot(raw) : { ok: false, error: "rejected" };
        },
      });
      const admitted = admitReportSubmission(submission, {
        ...makeConfig("r_nonfinite", "report", { adapters }),
        projectSnapshot: (raw) => {
          trace.push("project");
          return { ok: true, value: raw };
        },
      });
      assertEqual(admitted.ok, accept, `admission result when the validator ${accept ? "accepts" : "rejects"}`);
      assertEqual(trace.join(","), accept ? "validate,project,validate" : "validate", "validate before project");
      parityLog.push(`validate_then_project_${accept}=>${trace.join(",")}`);
    }
  });

  await runCase("report.adapter_methods_keep_their_receiver", async () => {
    // An adapter is an object whose methods may read `this`; create, edit and retry call them
    // as methods, so a validator that accepts its own readyValue judges every path alike.
    const gridKey = "astrozi-ai/bazi-ui/v1#PaipanGrid";
    const adapters = makeAdapters();
    adapters.set(gridKey, {
      readyValue: 2,
      validateSnapshot(raw: unknown) {
        return raw === 1 || raw === (this as { readyValue?: unknown } | undefined)?.readyValue
          ? { ok: true as const }
          : { ok: false as const, error: "unexpected selection" };
      },
      deriveStatus: () => "partial" as const,
      extractEvidence: () => [],
    } as DomainComponentAdapter);
    const config = makeConfig("r_receiver", "report", {
      adapters,
      resolver: (entry) => ({ ok: true, snapshotRoot: entry.ref === "two" ? 2 : 1, sourceId: "engine:iching-bazi-v0.9" }),
    });
    const baziBlock = { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } };
    const submission = (ref: string) => ({
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref } },
    });
    const createdTwo = HostSurfaceItem.create(config, submission("two"));
    assert(createdTwo.ok, `create with readyValue failed: ${JSON.stringify(createdTwo)}`);
    const created = HostSurfaceItem.create(config, submission("one"));
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    const retried = await created.item.retryBlock("bazi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: 2,
      sourceId: "engine:iching-bazi-v0.9",
    }));
    assert(retried.ok && retried.rev === 2, `retry with readyValue failed: ${JSON.stringify(retried)}`);
    parityLog.push(`adapter_receiver=>${retried.ok}`);
  });

  await runCase("report.shipped_adapters_never_throw_on_shadowed_members", async () => {
    // The shipped adapters read app data, so an own member named like an array method must not
    // make them throw: the validator answers, and admission rejects or accepts as usual.
    const outcome = async (run: () => unknown): Promise<unknown> => {
      try {
        return await run();
      } catch (error) {
        return { thrown: String(error) };
      }
    };
    const rejectedWith = (res: unknown, code: string): boolean => {
      const r = res as { ok?: boolean; code?: string; errors?: { code: string }[] };
      return r.ok === false && (r.code === code || (r.errors ?? []).some((e) => e.code === code));
    };
    const shadowedSelection = () => ({
      ...fixtures.baziSelection,
      shenSha: { ...fixtures.baziSelection.shenSha, liunian: Object.assign([...fixtures.baziSelection.shenSha.liunian], { some: 1 }) },
    });
    assertEqual(validatePaipanSelectionSnapshot(shadowedSelection()).ok, true, "PaipanGrid validator ignores an own some member");
    // Without a projection (hostless admission) the validator keeps its earlier answer for holes:
    // like list.some, the intrinsic skips them, so a one-slot empty shenSha list is accepted.
    for (const field of ["liunian", "dayun", "year", "month", "day", "hour"] as const) {
      const holey = { ...fixtures.baziSelection, shenSha: { ...fixtures.baziSelection.shenSha, [field]: Array(1) } };
      assertEqual(validatePaipanSelectionSnapshot(holey).ok, true, `PaipanGrid validator skips a hole in shenSha.${field}`);
    }
    const baseResolver = makeResolver();
    const config = (statusOverrides?: ReadonlyMap<string, BlockStatus>) =>
      makeConfig("r_shadowed", "report", {
        statusOverrides,
        resolver: (entry, name) =>
          entry.ref === "shadowed"
            ? { ok: true, snapshotRoot: shadowedSelection(), sourceId: "engine:iching-bazi-v0.9" }
            : baseResolver(entry, name),
      });
    const baziBlock = { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } };
    const kpiBlock = { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } };
    const created = await outcome(() =>
      HostSurfaceItem.create(config(), {
        components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
        bindings: { bazi_b: { ref: "shadowed" } },
      }),
    );
    assert(rejectedWith(created, "snapshot_invalid"), `create: ${JSON.stringify(created)}`);
    const editBase = HostSurfaceItem.create(config(), {
      components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(editBase.ok, `Create failed: ${JSON.stringify(editBase)}`);
    const edited = await outcome(() =>
      editBase.item.edit({
        baseRev: 1,
        submission: {
          components: [{ id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] }, kpiBlock, baziBlock],
          bindings: { bazi_b: { ref: "shadowed" } },
        },
      }),
    );
    assert(rejectedWith(edited, "snapshot_invalid"), `edit: ${JSON.stringify(edited)}`);
    const retryBase = HostSurfaceItem.create(config(new Map([["bazi_blk", "failed"]])), {
      components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
      bindings: { bazi_b: { ref: "bazi-case-0" } },
    });
    assert(retryBase.ok, `Create failed: ${JSON.stringify(retryBase)}`);
    const before = JSON.stringify(retryBase.item.record());
    const retried = await outcome(() =>
      retryBase.item.retryBlock("bazi_blk", async () => ({ kind: "snapshot", snapshotRoot: shadowedSelection(), sourceId: "engine:iching-bazi-v0.9" })),
    );
    assert(rejectedWith(retried, "snapshot_invalid"), `retry: ${JSON.stringify(retried)}`);
    assertEqual(JSON.stringify(retryBase.item.record()), before, "rejected retry commits nothing");

    // KpiStrip status and evidence walk the validated items by index; admission without a
    // projection hands them the snapshot as returned.
    const shadowedItems = [
      ["filter", (items: unknown[]) => Object.assign(items, { filter: 1 })],
      ["iterator", (items: unknown[]) => Object.assign(items, { [Symbol.iterator]: 1 })],
      ["species", (items: unknown[]) => Object.assign(items, { constructor: { [Symbol.species]: Uint8Array } })],
    ] as const;
    for (const [label, shadow] of shadowedItems) {
      const snapshot = { ...SAMPLE_KPI_SNAPSHOT, items: shadow([...SAMPLE_KPI_SNAPSHOT.items]) };
      const admitted = await outcome(() =>
        admitReportSubmission(
          { components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock], bindings: { kpi_b: { ref: "kpi-v1" } } },
          makeConfig("r_shadowed", "report", {
            resolver: () => ({ ok: true, snapshotRoot: snapshot, sourceId: "mcp:findata-verified" }),
          }),
        ),
      );
      const ok = (admitted as { ok?: boolean }).ok === true;
      assert(ok, `KpiStrip with shadowed items.${label}: ${JSON.stringify(admitted)}`);
      const evidence = ok ? (admitted as { bindings: Map<string, { evidence: unknown }> }).bindings.get("kpi_b")!.evidence : null;
      assertEqual(JSON.stringify(evidence), JSON.stringify(extractKpiEvidence(SAMPLE_KPI_SNAPSHOT)), `KpiStrip evidence with shadowed items.${label}`);
      parityLog.push(`shadowed_kpi_${label}=>${ok}`);
    }
    parityLog.push(`shadowed_paipan=>rejected`);
  });

  await runCase("report.components_commit_as_projection", () => {
    // create and edit admit and commit the JSON projection of each submitted component, so what
    // they accept is exactly what record() writes and restore reads back.
    const regWidget = registerCatalog({
      catalogId: "example.org/widget/v1",
      protocolVersion: "1.0",
      components: {
        Widget: {
          type: "object",
          properties: {
            component: { const: "Widget" },
            payload: {
              type: "object",
              properties: {
                datum: { not: { type: "null" } },
                rows: { type: "array", items: { not: { type: "null" } } },
                note: { type: "string" },
              },
              required: ["datum", "rows"],
              additionalProperties: false,
            },
          },
          required: ["component", "payload"],
          additionalProperties: false,
        },
      },
    });
    assert(regWidget.ok, `Widget catalog must register: ${JSON.stringify(regWidget)}`);
    const config = makeConfig("r_widget", "card", { catalogs: new Map([...catalogs, [regWidget.catalog.catalogId, regWidget.catalog]]) });
    const widget = (payload: unknown) => ({
      components: [{ id: "root", component: "Widget", "@catalogId": "example.org/widget/v1", payload }],
      bindings: {},
    });
    const roundTrips = (item: HostSurfaceItem, label: string) => {
      const stored = JSON.stringify(item.record());
      const restored = HostSurfaceItem.restore(config, JSON.parse(stored));
      assert(restored.ok, `${label}: restore failed: ${JSON.stringify(restored)}`);
      assertEqual(JSON.stringify(restored.item.record()), stored, `${label} round trips`);
    };
    const rejected = [
      ["undefined_required_member", () => ({ datum: undefined, rows: [] }), "/components/0/payload/datum"],
      ["non_finite_member", () => JSON.parse('{"datum":1e400,"rows":[]}'), "/components/0/payload/datum"],
      ["undefined_array_item", () => ({ datum: 1, rows: [undefined] }), "/components/0/payload/rows/0"],
    ] as const;
    for (const [label, payload, pointer] of rejected) {
      const created = HostSurfaceItem.create(config, widget(payload()));
      assert(
        !created.ok && created.errors.some((e) => e.code === "schema_invalid" && e.pointer === pointer),
        `create ${label}: expected schema_invalid@${pointer}, got ${JSON.stringify(created).slice(0, 300)}`,
      );
      const base = HostSurfaceItem.create(config, widget({ datum: 1, rows: [] }));
      assert(base.ok, `Create failed: ${JSON.stringify(base)}`);
      const before = JSON.stringify(base.item.record());
      const edited = base.item.edit({ baseRev: 1, submission: widget(payload()) });
      assert(
        !edited.ok && edited.code === "schema_invalid" && edited.errors.some((e) => e.pointer === pointer),
        `edit ${label}: expected schema_invalid@${pointer}, got ${JSON.stringify(edited).slice(0, 300)}`,
      );
      assertEqual(JSON.stringify(base.item.record()), before, `rejected edit changes nothing (${label})`);
      parityLog.push(`component_projection_${label}=>${created.ok ? "ok" : created.errors[0]!.code}`);
    }
    // A plain object with a numeric key and a `length` member is ordinary JSON: the walk reads its
    // keys, never its `length`, so create, edit and restore answer instead of throwing.
    const arrayLikeText = '{"datum":{"0":1,"length":{"toString":null}},"rows":[]}';
    const catching = (run: () => unknown): any => {
      try {
        return run();
      } catch (error) {
        return { thrown: String(error) };
      }
    };
    const arrayLikeCreate = catching(() => HostSurfaceItem.create(config, widget(JSON.parse(arrayLikeText))));
    assert(arrayLikeCreate.ok === true, `create with an array-like object: ${JSON.stringify(arrayLikeCreate).slice(0, 300)}`);
    roundTrips(arrayLikeCreate.item, "create with an array-like object");
    const arrayLikeBase = HostSurfaceItem.create(config, widget({ datum: 1, rows: [] }));
    assert(arrayLikeBase.ok, `Create failed: ${JSON.stringify(arrayLikeBase)}`);
    const arrayLikeRecord = JSON.parse(JSON.stringify(arrayLikeBase.item.record()));
    const arrayLikeEdit = catching(() => arrayLikeBase.item.edit({ baseRev: 1, submission: widget(JSON.parse(arrayLikeText)) }));
    assert(arrayLikeEdit.ok === true, `edit with an array-like object: ${JSON.stringify(arrayLikeEdit).slice(0, 300)}`);
    roundTrips(arrayLikeBase.item, "edit with an array-like object");
    arrayLikeRecord.components[0].payload = JSON.parse(arrayLikeText);
    const arrayLikeRestore = catching(() => HostSurfaceItem.restore(config, arrayLikeRecord));
    assert(arrayLikeRestore.ok === true, `restore with an array-like object: ${JSON.stringify(arrayLikeRestore).slice(0, 300)}`);
    parityLog.push(`component_projection_array_like=>${arrayLikeRestore.ok}`);

    // An optional member set to undefined projects to a valid component: committed without it.
    const optional = HostSurfaceItem.create(config, widget({ datum: 1, rows: [2], note: undefined }));
    assert(optional.ok, `create with an undefined optional member: ${JSON.stringify(optional)}`);
    roundTrips(optional.item, "create with an undefined optional member");
    const optionalBase = HostSurfaceItem.create(config, widget({ datum: 1, rows: [] }));
    assert(optionalBase.ok, `Create failed: ${JSON.stringify(optionalBase)}`);
    const optionalEdit = optionalBase.item.edit({ baseRev: 1, submission: widget({ datum: 2, rows: [], note: undefined }) });
    assert(optionalEdit.ok, `edit with an undefined optional member: ${JSON.stringify(optionalEdit)}`);
    roundTrips(optionalBase.item, "edit with an undefined optional member");
  });

  await runCase("report.uncommittable_evidence_rejected", async () => {
    // Evidence is extracted from a valid snapshot, so the extractor can still produce rows
    // record() cannot write back: 1e303 million scales to Infinity, and an extra member is not
    // the closed row shape. create, edit and retry reject the snapshot and commit nothing.
    const hugeKpi: KpiSnapshot = {
      ...SAMPLE_KPI_SNAPSHOT,
      items: [{ id: "rev", label: "Revenue", kind: "amount", value: 1e303 }],
    };
    const baseResolver = makeResolver();
    const taggedRowsAdapters = (statusOverrides?: ReadonlyMap<string, BlockStatus>) => {
      // A tagged array fails the projection; admission must reject it, not spread the tag away
      // and commit (and compare against) the unprojected -0 rows.
      const adapters = makeAdapters(statusOverrides);
      const kpi = adapters.get("aimpact-inc/fin-ui/v1#KpiStrip")!;
      adapters.set("aimpact-inc/fin-ui/v1#KpiStrip", {
        ...kpi,
        extractEvidence: (snap) =>
          Object.assign(kpi.extractEvidence(snap).map((row) => ({ ...row, value: -0 })), { tag: "rows" }),
      });
      return adapters;
    };
    const labelledAdapters = (
      statusOverrides?: ReadonlyMap<string, BlockStatus>,
      extra: Record<string, unknown> = { label: "Revenue" },
    ) => {
      const adapters = makeAdapters(statusOverrides);
      const kpi = adapters.get("aimpact-inc/fin-ui/v1#KpiStrip")!;
      adapters.set("aimpact-inc/fin-ui/v1#KpiStrip", {
        ...kpi,
        extractEvidence: (snap) => kpi.extractEvidence(snap).map((row) => ({ ...row, ...extra })),
      });
      return adapters;
    };
    const variants = [
      {
        name: "tagged_rows",
        config: (failed: boolean) =>
          makeConfig("r_evidence", "report", {
            adapters: taggedRowsAdapters(failed ? new Map([["kpi_blk", "failed"]]) : undefined),
          }),
        retrySnapshot: SAMPLE_KPI_SNAPSHOT_V2,
      },
      {
        name: "scaled_to_infinity",
        config: (failed: boolean) =>
          makeConfig("r_evidence", "report", {
            statusOverrides: failed ? new Map([["kpi_blk", "failed"]]) : undefined,
            resolver: (entry, name) => (failed || entry.ref !== "kpi-v1" ? baseResolver(entry, name) : { ok: true, snapshotRoot: hugeKpi, sourceId: "mcp:findata-verified" }),
          }),
        retrySnapshot: hugeKpi,
      },
      {
        name: "extra_member",
        config: (failed: boolean) =>
          makeConfig("r_evidence", "report", {
            adapters: labelledAdapters(failed ? new Map([["kpi_blk", "failed"]]) : undefined),
          }),
        retrySnapshot: SAMPLE_KPI_SNAPSHOT_V2,
      },
      {
        name: "undefined_extra_member",
        config: (failed: boolean) =>
          makeConfig("r_evidence", "report", {
            adapters: labelledAdapters(failed ? new Map([["kpi_blk", "failed"]]) : undefined, { label: undefined }),
          }),
        retrySnapshot: SAMPLE_KPI_SNAPSHOT_V2,
      },
    ];
    const kpiBlock = { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } };
    const baziBlock = { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } };
    for (const variant of variants) {
      const created = HostSurfaceItem.create(variant.config(false), {
        components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assertHasErrorCode(created, "snapshot_invalid", `create_evidence_${variant.name}`, parityLog);
      assert(!created.ok && created.errors.some((e) => e.pointer === "/bindings/kpi_b"), `create ${variant.name}: ${JSON.stringify(created)}`);

      const editBase = HostSurfaceItem.create(variant.config(false), {
        components: [{ id: "root", component: "Column", children: ["bazi_blk"] }, baziBlock],
        bindings: { bazi_b: { ref: "bazi-case-0" } },
      });
      assert(editBase.ok, `Create failed: ${JSON.stringify(editBase)}`);
      const beforeEdit = JSON.stringify(editBase.item.record());
      const edited = editBase.item.edit({
        baseRev: 1,
        submission: {
          components: [{ id: "root", component: "Column", children: ["bazi_blk", "kpi_blk"] }, baziBlock, kpiBlock],
          bindings: { kpi_b: { ref: "kpi-v1" } },
        },
      });
      assertHasErrorCode(edited, "snapshot_invalid", `edit_evidence_${variant.name}`, parityLog);
      assert(!edited.ok && edited.errors.some((e) => e.pointer === "/bindings/kpi_b"), `edit ${variant.name}: ${JSON.stringify(edited)}`);
      assertEqual(JSON.stringify(editBase.item.record()), beforeEdit, `rejected edit commits nothing (${variant.name})`);

      const retryBase = HostSurfaceItem.create(variant.config(true), {
        components: [{ id: "root", component: "Column", children: ["kpi_blk"] }, kpiBlock],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      });
      assert(retryBase.ok, `Create failed: ${JSON.stringify(retryBase)}`);
      const beforeRetry = JSON.stringify(retryBase.item.record());
      const retry = await retryBase.item.retryBlock("kpi_blk", async () => ({
        kind: "snapshot",
        snapshotRoot: variant.retrySnapshot,
        sourceId: "mcp:findata-verified",
      }));
      assert(!retry.ok && retry.code === "snapshot_invalid", `retry ${variant.name}: ${JSON.stringify(retry)}`);
      assertEqual(JSON.stringify(retryBase.item.record()), beforeRetry, `rejected retry commits nothing (${variant.name})`);
      parityLog.push(`retry_evidence_${variant.name}=>${retry.code}`);
    }
  });

  await runCase("report.restore_fails_closed", () => {
    const config = makeConfig("r_restore_neg", "report");
    const created = HostSurfaceItem.create(config, {
      components: [
        { id: "root", component: "Column", children: ["kpi_blk"] },
        { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(created.ok, `Create failed: ${JSON.stringify(created)}`);
    type MutableRecord = Record<string, any>;
    const fresh = (): MutableRecord => JSON.parse(JSON.stringify(created.item.record())) as MutableRecord;

    const danglingCitation = (): MutableRecord => {
      const rec = fresh();
      rec.components[0].children.push("nar_bad");
      rec.components.push({ id: "nar_bad", component: "Narrative", text: "See block.", citations: ["ghost_blk"] });
      return rec;
    };
    const createWithDangling = HostSurfaceItem.create(makeConfig("r_restore_neg", "report"), {
      components: danglingCitation().components,
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(!createWithDangling.ok, "create rejects a dangling citation");
    const admissionError = createWithDangling.errors[0]!;

    // A wide array yields one diagnostic per item; collecting them must not spread the whole list
    // into one call, so a 140000-item citation list fails closed instead of throwing a RangeError.
    const wideCitations = (): MutableRecord => {
      const rec = fresh();
      rec.components[0].children.push("nar_wide");
      rec.components.push({ id: "nar_wide", component: "Narrative", text: "See block.", citations: Array(140000).fill(null) });
      return rec;
    };
    const outcome = (run: () => unknown): any => {
      try {
        return run();
      } catch (error) {
        return { thrown: String(error) };
      }
    };
    const wideRestore = outcome(() => HostSurfaceItem.restore(config, wideCitations()));
    assert(wideRestore.ok === false && wideRestore.errors.length > 0, `restore with 140000 citations: ${JSON.stringify(wideRestore).slice(0, 200)}`);
    const wideCreate = outcome(() =>
      HostSurfaceItem.create(makeConfig("r_restore_neg", "report"), { components: wideCitations().components, bindings: { kpi_b: { ref: "kpi-v1" } } }),
    );
    assert(wideCreate.ok === false && wideCreate.errors.length > 0, `create with 140000 citations: ${JSON.stringify(wideCreate).slice(0, 200)}`);
    assertEqual(wideRestore.errors[0].code, wideCreate.errors[0].code, "restore and create report the same admission error");
    parityLog.push(`wide_citations=>${wideRestore.errors[0].code}:${wideRestore.errors.length}`);

    // With unknown elements allowed, admission drops unrecognized components. create and edit
    // never commit an empty component list, and restore rejects a record it would silently shrink.
    const lenient = makeConfig("r_restore_neg", "report", { validationConfig: { allowUnknownElements: true } });
    const unknownOnly = { components: [{ id: "root", component: "FutureWidget" }], bindings: {} };
    const unknownCreate = HostSurfaceItem.create(lenient, unknownOnly);
    assert(
      !unknownCreate.ok && unknownCreate.errors.some((e) => e.code === "schema_invalid" && e.pointer === "/components"),
      `create with only unknown components: ${JSON.stringify(unknownCreate)}`,
    );
    const lenientBase = HostSurfaceItem.create(lenient, {
      components: fresh().components,
      bindings: { kpi_b: { ref: "kpi-v1" } },
    });
    assert(lenientBase.ok, `Create failed: ${JSON.stringify(lenientBase)}`);
    const lenientBefore = JSON.stringify(lenientBase.item.record());
    const unknownEdit = lenientBase.item.edit({ baseRev: 1, submission: unknownOnly });
    assert(
      !unknownEdit.ok && unknownEdit.code === "schema_invalid" && unknownEdit.errors.some((e) => e.pointer === "/components"),
      `edit with only unknown components: ${JSON.stringify(unknownEdit)}`,
    );
    assertEqual(JSON.stringify(lenientBase.item.record()), lenientBefore, "rejected all-unknown edit changes nothing");
    const mixedRecord = JSON.parse(lenientBefore);
    mixedRecord.components.push({ id: "future", component: "FutureWidget" });
    const mixedRestore = HostSurfaceItem.restore(lenient, mixedRecord);
    const droppedPointer = `/components/${mixedRecord.components.length - 1}`;
    assert(
      !mixedRestore.ok && mixedRestore.errors.some((e) => e.code === "schema_invalid" && e.pointer === droppedPointer),
      `restore that would drop an unknown component: ${JSON.stringify(mixedRestore)}`,
    );
    parityLog.push(`unknown_components=>${unknownCreate.ok}:${unknownEdit.ok}:${mixedRestore.ok}`);

    const withoutFinUi = new Map([...catalogs].filter(([id]) => id !== "aimpact-inc/fin-ui/v1"));
    const cases: readonly {
      readonly label: string;
      readonly record: MutableRecord;
      readonly config?: HostItemConfig;
      readonly code: string;
      readonly pointer: string;
    }[] = [
      { label: "restore_record_version", record: { ...fresh(), recordVersion: 2 }, code: "schema_invalid", pointer: "/recordVersion" },
      { label: "restore_item_id_mismatch", record: fresh(), config: makeConfig("r_other", "report"), code: "schema_invalid", pointer: "/itemId" },
      { label: "restore_presentation_mismatch", record: fresh(), config: makeConfig("r_restore_neg", "card"), code: "schema_invalid", pointer: "/presentation" },
      {
        label: "restore_digest_mismatch",
        record: (() => {
          const rec = fresh();
          rec.bindings.kpi_b.snapshotRoot.asOf = "2027-01-01";
          return rec;
        })(),
        code: "snapshot_invalid",
        pointer: "/bindings/kpi_b/digest",
      },
      {
        label: "restore_source_untrusted",
        record: fresh(),
        config: makeConfig("r_restore_neg", "report", { trustedSources: new Set(["engine:iching-bazi-v0.9"]) }),
        code: "source_untrusted",
        pointer: "/bindings/kpi_b/sourceId",
      },
      {
        label: "restore_adapter_missing",
        record: fresh(),
        config: makeConfig("r_restore_neg", "report", {
          adapters: new Map([...makeAdapters()].filter(([key]) => key !== "aimpact-inc/fin-ui/v1#KpiStrip")),
        }),
        code: "snapshot_invalid",
        pointer: "/bindings/kpi_b",
      },
      {
        label: "restore_snapshot_validator_rejects",
        record: (() => {
          const rec = fresh();
          rec.bindings.kpi_b.snapshotRoot = { bad: true };
          rec.bindings.kpi_b.digest = snapshotDigest(rec.bindings.kpi_b.snapshotRoot);
          rec.bindings.kpi_b.attempts[0].digest = rec.bindings.kpi_b.digest;
          return rec;
        })(),
        code: "snapshot_invalid",
        pointer: "/bindings/kpi_b/snapshotRoot",
      },
      {
        label: "restore_binding_owner_mismatch",
        record: (() => {
          const rec = fresh();
          rec.bindings.kpi_b.componentType = "PaipanGrid";
          return rec;
        })(),
        code: "schema_invalid",
        pointer: "/bindings/kpi_b/componentType",
      },
      ...(
        [
          ["restore_attempts_empty", (b: MutableRecord) => { b.attempts = []; }, "/bindings/kpi_b/attempts"],
          ["restore_attempts_duplicate_id", (b: MutableRecord) => { b.attempts.push({ ...b.attempts[0] }); }, "/bindings/kpi_b/attempts/1/attemptId"],
          ["restore_attempt_status_conflict", (b: MutableRecord) => { b.attempts[0].status = "partial"; }, "/bindings/kpi_b/attempts/0/status"],
          ["restore_attempt_digest_conflict", (b: MutableRecord) => { b.attempts[0].digest = "fnv1a64:0000000000000000"; }, "/bindings/kpi_b/attempts/0/digest"],
          [
            "restore_attempt_initial_unpinned",
            (b: MutableRecord) => {
              b.attempts = [
                { attemptId: "a1", status: "failed", failureCode: "upstream_timeout" },
                { ...b.attempts[0], attemptId: "a2" },
              ];
            },
            "/bindings/kpi_b/attempts/0/digest",
          ],
          [
            "restore_attempt_historical_digest_format",
            (b: MutableRecord) => {
              b.attempts = [
                { attemptId: "a1", status: "partial", digest: "sha256:not-a-snapshot-digest" },
                { ...b.attempts[0], attemptId: "a2" },
              ];
            },
            "/bindings/kpi_b/attempts/0/digest",
          ],
          ["restore_attempt_digest_and_failure", (b: MutableRecord) => { b.attempts[0].failureCode = "upstream_timeout"; }, "/bindings/kpi_b/attempts/0"],
          [
            "restore_attempt_failure_not_failed",
            (b: MutableRecord) => {
              b.status = "partial";
              b.evidence = [];
              b.attempts[0].status = "partial";
              b.attempts.push({ attemptId: "a2", status: "partial", failureCode: "upstream_timeout" });
            },
            "/bindings/kpi_b/attempts/1/status",
          ],
          [
            "restore_attempt_after_ready",
            (b: MutableRecord) => {
              b.status = "failed";
              b.evidence = [];
              b.attempts.push({ attemptId: "a2", status: "failed", failureCode: "upstream_timeout" });
            },
            "/bindings/kpi_b/attempts/1",
          ],
          [
            "restore_evidence_on_non_ready",
            (b: MutableRecord) => {
              b.status = "failed";
              b.attempts[0].status = "failed";
            },
            "/bindings/kpi_b/evidence",
          ],
        ] as const
      ).map(([label, mutate, pointer]) => {
        const rec = fresh();
        mutate(rec.bindings.kpi_b);
        // Keep the block status projection consistent so only the attempt history is at fault.
        rec.statusByComponentId.kpi_blk = rec.bindings.kpi_b.status;
        return { label, record: rec, code: "schema_invalid", pointer };
      }),
      {
        label: "restore_retired_id_not_string",
        record: { ...fresh(), retiredHostBoundIds: [{ toString: 0, valueOf: 0 }, "retired"] },
        code: "schema_invalid",
        pointer: "/retiredHostBoundIds/0",
      },
      {
        label: "restore_catalog_not_installed",
        record: fresh(),
        config: makeConfig("r_restore_neg", "report", { catalogs: withoutFinUi }),
        code: "catalog_not_installed",
        pointer: "/components/1/@catalogId",
      },
      {
        // Uninstalling a catalog removes its adapters too; the component reports the catalog, not
        // its binding (restore_adapter_missing keeps snapshot_invalid when only the adapter is gone).
        label: "restore_catalog_and_adapter_removed",
        record: fresh(),
        config: makeConfig("r_restore_neg", "report", {
          catalogs: withoutFinUi,
          adapters: new Map([...makeAdapters()].filter(([key]) => key !== "aimpact-inc/fin-ui/v1#KpiStrip")),
        }),
        code: "catalog_not_installed",
        pointer: "/components/1/@catalogId",
      },
      { label: "restore_admission_rule", record: danglingCitation(), code: admissionError.code, pointer: admissionError.pointer },
      {
        label: "restore_unreferenced_binding",
        record: (() => {
          const rec = fresh();
          rec.bindings.extra_b = { ...rec.bindings.kpi_b, bindingName: "extra_b" };
          return rec;
        })(),
        code: "schema_invalid",
        pointer: "/bindings",
      },
      {
        label: "restore_identity_mismatch",
        record: (() => {
          const rec = fresh();
          rec.hostBoundByComponentId.ghost_blk = { ...rec.hostBoundByComponentId.kpi_blk, bindingName: "ghost_b" };
          return rec;
        })(),
        code: "schema_invalid",
        pointer: "/hostBoundByComponentId",
      },
      {
        label: "restore_status_mismatch",
        record: (() => {
          const rec = fresh();
          rec.statusByComponentId.kpi_blk = "failed";
          return rec;
        })(),
        code: "schema_invalid",
        pointer: "/statusByComponentId",
      },
    ];
    assertEqual(admissionError.code, "citation_invalid", "dangling citation is an admission rule, not a shape error");
    for (const c of cases) {
      const res = HostSurfaceItem.restore(c.config ?? config, c.record);
      assertHasErrorCode(res, c.code, c.label, parityLog);
      assert(
        !res.ok && res.errors.some((e) => e.code === c.code && e.pointer === c.pointer),
        `${c.label}: expected ${c.code}@${c.pointer}, got ${JSON.stringify(res)}`,
      );
    }
  });

  await runCase("report.retry_coalescing_and_mid_retry_block_replaced", async () => {
    // 1. Mid-retry deletion/replacement discards retry result (`block_replaced`).
    const raceCreated = HostSurfaceItem.create(
      makeConfig("r_race", "report", { statusOverrides: new Map([["kpi_blk", "failed"]]) }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "bazi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
      },
    );
    assert(raceCreated.ok, "race item create failed");
    const raceItem = raceCreated.item;

    let releaseRerun!: () => void;
    const rerunGate = new Promise<void>((resolve) => {
      releaseRerun = resolve;
    });
    const inFlight = raceItem.retryBlock("kpi_blk", async () => {
      await rerunGate;
      return { kind: "snapshot", snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
    });

    const replaceEdit = raceItem.edit({
      baseRev: 1,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["bazi_blk", "kpi_blk_v2"] },
          { id: "bazi_blk", component: "PaipanGrid", "@catalogId": "astrozi-ai/bazi-ui/v1", selection: { "@path": "/bindings/bazi_b" } },
          { id: "kpi_blk_v2", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b2" } },
        ],
        bindings: { kpi_b2: { ref: "kpi-v1" } },
      },
    });
    assert(replaceEdit.ok && replaceEdit.rev === 2, "edit during retry committed rev=2");

    releaseRerun();
    const raceOutcome = await inFlight;
    assert(!raceOutcome.ok && raceOutcome.code === "block_replaced", `Expected block_replaced, got ${JSON.stringify(raceOutcome)}`);
    assertEqual(raceItem.record().rev, 2, "discarded retry must not bump rev");
    assert(!Object.hasOwn(raceItem.record().hostBoundByComponentId, "kpi_blk"), "deleted block must not reappear");
    assert(Object.hasOwn(raceItem.record().hostBoundByComponentId, "kpi_blk_v2"), "replacement block preserved");
    parityLog.push("retry_race=>block_replaced");

    // 2. Concurrent overlapping retries coalesce to one rerun and one rev bump.
    const overlapCreated = HostSurfaceItem.create(
      makeConfig("r_overlap", "report", {
        policy: createPresentationPolicy("report", { limits: { maxAttemptsPerBlock: 2 } }),
        statusOverrides: new Map([["kpi_blk", "failed"]]),
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk"] },
          { id: "kpi_blk", component: "KpiStrip", "@catalogId": "aimpact-inc/fin-ui/v1", snapshot: { "@path": "/bindings/kpi_b" } },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assert(overlapCreated.ok, "overlap create failed");

    let releaseOverlap!: () => void;
    const overlapGate = new Promise<void>((resolve) => {
      releaseOverlap = resolve;
    });
    let rerunCalls = 0;
    const overlapRerun = async () => {
      rerunCalls += 1;
      await overlapGate;
      return { kind: "snapshot" as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
    };

    const p1 = overlapCreated.item.retryBlock("kpi_blk", overlapRerun);
    const p2 = overlapCreated.item.retryBlock("kpi_blk", overlapRerun);
    releaseOverlap();
    const [r1, r2] = await Promise.all([p1, p2]);
    assertEqual(rerunCalls, 1, "overlapping retries coalesce to one rerun");
    assert(r1.ok && r2.ok && r1.rev === 2 && r2.rev === 2 && r1.attemptId === "a2", "coalesced retry returns a2 rev=2");
    assertEqual(overlapCreated.item.record().rev, 2, "rev bumped once");
  });

  // ---------------------------------------------------------------------------
  // 4. Filter declarations, visibleWhen whole-value replacement & src/core/select/
  // ---------------------------------------------------------------------------
  await runCase("report.filters_visibleWhen_and_empty_container_via_core_select", () => {
    // Whole-value visibleWhen replacement (never merges old filter/in).
    const baseComp: ComponentInstance = {
      id: "nar1",
      component: "Narrative",
      text: "Hello",
      visibleWhen: { filter: "period", in: ["annual", "quarterly"] },
    };
    const replaced = replaceVisibleWhen(baseComp, { filter: "region", in: ["apac"] });
    assertEqual(canonicalJson(replaced.visibleWhen), canonicalJson({ filter: "region", in: ["apac"] }), "visibleWhen replaced wholesale");
    const cleared = replaceVisibleWhen(replaced, undefined);
    assert(!Object.hasOwn(cleared, "visibleWhen"), "visibleWhen cleared cleanly");

    // Invalid filter declarations rejected (`filter_invalid`).
    const unknownFilter = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["nar1"] },
          { id: "nar1", component: "Narrative", text: "Hi", visibleWhen: { filter: "missing", in: ["a"] } },
        ],
      },
      makeConfig("r_flt_unknown", "report"),
    );
    assertHasErrorCode(unknownFilter, "filter_invalid", "visibleWhen_unknown_filter", parityLog);

    const unknownOption = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["flt", "nar1"] },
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
          { id: "nar1", component: "Narrative", text: "Hi", visibleWhen: { filter: "period", in: ["monthly"] } },
        ],
      },
      makeConfig("r_flt_bad_opt", "report"),
    );
    assertHasErrorCode(unknownOption, "filter_invalid", "visibleWhen_unknown_option", parityLog);

    const badDefault = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["flt", "nar1"] },
          {
            id: "flt",
            component: "FilterBar",
            filterId: "period",
            label: "Period",
            defaultValue: "missing",
            options: [{ value: "annual", label: "Annual" }],
          },
          { id: "nar1", component: "Narrative", text: "Hi" },
        ],
      },
      makeConfig("r_flt_bad_default", "report"),
    );
    assertHasErrorCode(badDefault, "filter_invalid", "filter_default_missing", parityLog);

    // filter_empty_container via the call site (nested container emptied for quarterly).
    const emptyNested = admitReportSubmission(
      {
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
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
      makeConfig("r_empty_box", "report"),
    );
    assertHasErrorCode(emptyNested, "filter_empty_container", "filter_empty_nested_container", parityLog);

    // Root container emptied (FilterBar alone does not count as content child).
    const emptyRoot = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["flt", "kpi_blk"] },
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
            visibleWhen: { filter: "period", in: ["annual"] },
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
      makeConfig("r_empty_root", "report"),
    );
    assertHasErrorCode(emptyRoot, "filter_empty_container", "filter_empty_root_only_filterbar", parityLog);

    // A root with 140000 references to one filtered leaf: the visibility walk collects child ids
    // one by one, so create and restore report the empty container instead of throwing.
    const wideLayout = () => [
      { id: "root", component: "Column", children: ["flt", ...Array<string>(140000).fill("nar")] },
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
      { id: "nar", component: "Narrative", text: "Annual view.", visibleWhen: { filter: "period", in: ["annual"] } },
    ];
    const wideConfig = makeConfig("r_wide_filter", "report");
    const catching = (run: () => unknown): any => {
      try {
        return run();
      } catch (error) {
        return { thrown: String(error) };
      }
    };
    const wideCreate = catching(() => HostSurfaceItem.create(wideConfig, { components: wideLayout(), bindings: {} }));
    assertHasErrorCode(wideCreate, "filter_empty_container", "filter_empty_wide_child_list_create", parityLog);
    const narrowItem = HostSurfaceItem.create(wideConfig, {
      components: [{ id: "root", component: "Column", children: ["nar"] }, { id: "nar", component: "Narrative", text: "Annual view." }],
      bindings: {},
    });
    assert(narrowItem.ok, `Create failed: ${JSON.stringify(narrowItem)}`);
    const wideRecord = { ...JSON.parse(JSON.stringify(narrowItem.item.record())), components: wideLayout() };
    const wideRestore = catching(() => HostSurfaceItem.restore(wideConfig, JSON.parse(JSON.stringify(wideRecord))));
    assertHasErrorCode(wideRestore, "filter_empty_container", "filter_empty_wide_child_list_restore", parityLog);

    // Container hidden under the same filter as its child stays valid.
    const hiddenContainerValid = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["flt", "box", "always_nar"] },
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
            id: "box",
            component: "Column",
            children: ["kpi_blk"],
            visibleWhen: { filter: "period", in: ["annual"] },
          },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
            visibleWhen: { filter: "period", in: ["annual"] },
          },
          { id: "always_nar", component: "Narrative", text: "Qualitative overview." },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
      makeConfig("r_hidden_box_ok", "report"),
    );
    assert(hiddenContainerValid.ok, `Hidden container with hidden child should pass: ${JSON.stringify(hiddenContainerValid)}`);

    // FilterBar under any ancestor declaring visibleWhen must be rejected with schema_invalid
    // at the FilterBar's component pointer (direct parent, nested ancestor, cross-filter ancestor, Tabs).
    const filterUnderConditionalCases: readonly {
      readonly label: string;
      readonly expectedPointer: string;
      readonly components: readonly Record<string, unknown>[];
    }[] = [
      {
        label: "filter_under_direct_visibleWhen_column",
        expectedPointer: "/components/3",
        components: [
          { id: "root", component: "Column", children: ["nar_always", "cond_col"] },
          { id: "nar_always", component: "Narrative", text: "Always visible summary." },
          {
            id: "cond_col",
            component: "Column",
            children: ["flt", "nar_annual"],
            visibleWhen: { filter: "period", in: ["annual"] },
          },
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
          { id: "nar_annual", component: "Narrative", text: "Annual summary." },
        ],
      },
      {
        label: "filter_under_nested_visibleWhen_ancestor",
        expectedPointer: "/components/4",
        components: [
          { id: "root", component: "Column", children: ["nar_always", "outer_cond"] },
          { id: "nar_always", component: "Narrative", text: "Always visible summary." },
          {
            id: "outer_cond",
            component: "Column",
            children: ["inner_card", "nar_annual"],
            visibleWhen: { filter: "period", in: ["annual"] },
          },
          { id: "inner_card", component: "Card", title: "Controls", child: "flt" },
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
          { id: "nar_annual", component: "Narrative", text: "Annual summary." },
        ],
      },
      {
        label: "filter_under_other_filter_visibleWhen_ancestor",
        expectedPointer: "/components/4",
        components: [
          { id: "root", component: "Column", children: ["flt_region", "nar_always", "region_col"] },
          {
            id: "flt_region",
            component: "FilterBar",
            filterId: "region",
            label: "Region",
            defaultValue: "apac",
            options: [
              { value: "apac", label: "APAC" },
              { value: "emea", label: "EMEA" },
            ],
          },
          { id: "nar_always", component: "Narrative", text: "Always visible summary." },
          {
            id: "region_col",
            component: "Column",
            children: ["flt_period", "nar_apac"],
            visibleWhen: { filter: "region", in: ["apac"] },
          },
          {
            id: "flt_period",
            component: "FilterBar",
            filterId: "period",
            label: "Period",
            defaultValue: "annual",
            options: [
              { value: "annual", label: "Annual" },
              { value: "quarterly", label: "Quarterly" },
            ],
          },
          { id: "nar_apac", component: "Narrative", text: "APAC summary." },
        ],
      },
      {
        label: "filter_under_visibleWhen_tabs_ancestor",
        expectedPointer: "/components/4",
        components: [
          { id: "root", component: "Column", children: ["nar_always", "cond_tabs"] },
          { id: "nar_always", component: "Narrative", text: "Always visible summary." },
          {
            id: "cond_tabs",
            component: "Tabs",
            tabs: [{ id: "tab_a", title: "Tab A", child: "tab_col" }],
            visibleWhen: { filter: "period", in: ["annual"] },
          },
          { id: "tab_col", component: "Column", children: ["flt", "nar_tab"] },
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
          { id: "nar_tab", component: "Narrative", text: "Tab body." },
        ],
      },
    ];

    for (const tc of filterUnderConditionalCases) {
      const res = HostSurfaceItem.create(makeConfig(`r_${tc.label}`, "report"), {
        components: tc.components,
      });
      assertHasErrorCode(res, "schema_invalid", tc.label, parityLog);
      assert(
        !res.ok && res.errors.some((e) => e.code === "schema_invalid" && e.pointer === tc.expectedPointer),
        `${tc.label}: expected schema_invalid at ${tc.expectedPointer}, got ${JSON.stringify(res)}`,
      );
    }

    // Negative control: FilterBar under an unconditional ancestor beside a conditional sibling stays valid,
    // and editing to move that FilterBar under the conditional ancestor is rejected without mutating state.
    const filterUnconditionalParent = HostSurfaceItem.create(makeConfig("r_flt_uncond_parent", "report"), {
      components: [
        { id: "root", component: "Column", children: ["controls_col", "nar_always", "cond_col"] },
        { id: "controls_col", component: "Column", children: ["flt", "nar_ctrl"] },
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
        { id: "nar_ctrl", component: "Narrative", text: "Choose a reporting period." },
        { id: "nar_always", component: "Narrative", text: "Always visible summary." },
        {
          id: "cond_col",
          component: "Column",
          children: ["nar_annual"],
          visibleWhen: { filter: "period", in: ["annual"] },
        },
        { id: "nar_annual", component: "Narrative", text: "Annual summary." },
      ],
    });
    assert(
      filterUnconditionalParent.ok,
      `FilterBar under unconditional Column should pass: ${JSON.stringify(filterUnconditionalParent)}`,
    );
    const editMovesFilterUnderCond = filterUnconditionalParent.item.edit({
      baseRev: 1,
      submission: {
        components: filterUnderConditionalCases[0]!.components,
        bindings: {},
      },
    });
    assertHasErrorCode(editMovesFilterUnderCond, "schema_invalid", "edit_filter_under_visibleWhen", parityLog);
    assert(
      !editMovesFilterUnderCond.ok &&
        editMovesFilterUnderCond.errors.some((e) => e.code === "schema_invalid" && e.pointer === "/components/3"),
      `edit_filter_under_visibleWhen expected pointer /components/3, got ${JSON.stringify(editMovesFilterUnderCond)}`,
    );
    assertEqual(filterUnconditionalParent.item.record().rev, 1, "rejected filter nesting edit leaves rev unchanged");
  });

  // ---------------------------------------------------------------------------
  // 5. Unknown Catalogs & Upgrade (D4)
  // ---------------------------------------------------------------------------
  await runCase("upgrade.unknown_item_layout_and_single_domain_block", () => {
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

    const reportItem = HostSurfaceItem.create(makeConfig("r_upg", "report"), {
      components: [
        { id: "root", component: "Column", children: ["flt", "fin_blk", "bazi_blk"] },
        {
          id: "flt",
          component: "FilterBar",
          filterId: "view",
          label: "View",
          defaultValue: "all",
          options: [
            { value: "all", label: "All" },
            { value: "bazi", label: "Bazi" },
          ],
        },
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
          visibleWhen: { filter: "view", in: ["all", "bazi"] },
        },
      ],
      bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
    });
    assert(reportItem.ok, `reportItem create failed: ${JSON.stringify(reportItem)}`);

    // 1. Unknown item default catalog -> envelope upgrade_required (unknown_item_catalog).
    const unknownItemEnv = reportItem.item.readForRenderer(new Set(["aimpact-inc/gen-ui/other/v0"]));
    assertEqual(unknownItemEnv.kind, "upgrade_required", "unknown item returns upgrade_required");
    if (unknownItemEnv.kind === "upgrade_required") {
      assertEqual(unknownItemEnv.scope, "envelope", "envelope scope");
      assertEqual(unknownItemEnv.reason, "unknown_item_catalog", "unknown_item_catalog reason");
      parityLog.push(`upg_item=>${unknownItemEnv.reason}`);
    }

    // 2. Unknown layout catalog -> envelope upgrade_required (unknown_layout_catalog).
    const layoutV2Item = HostSurfaceItem.create(
      makeConfig("r_lay", "card", { catalogs: allCatalogs }),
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
    assertEqual(unknownLayoutEnv.kind, "upgrade_required", "unknown layout returns upgrade_required");
    if (unknownLayoutEnv.kind === "upgrade_required") {
      assertEqual(unknownLayoutEnv.reason, "unknown_layout_catalog", "unknown_layout_catalog reason");
      parityLog.push(`upg_layout=>${unknownLayoutEnv.reason}`);
    }

    // 3. Unknown single domain block -> in-place UpgradeRequired substitution; sibling & visibleWhen preserved.
    const partialEnv = reportItem.item.readForRenderer(
      new Set(["aimpact-inc/gen-ui/standard/v1", "aimpact-inc/fin-ui/v1"]),
    );
    assertEqual(partialEnv.kind, "surface", "unknown single domain block returns surface");
    if (partialEnv.kind === "surface") {
      assertEqual(partialEnv.rev, 1, "surface rev=1");
      assertEqual(partialEnv.substitutedBlocks.join(","), "bazi_blk", "only bazi_blk substituted");
      assertEqual(partialEnv.createSurface.createSurface.surfaceId, "r_upg.r1", "surfaceId includes rev");
      assertEqual(partialEnv.createSurface.createSurface.sendDataModel, false, "sendDataModel is false");
      const comps = partialEnv.createSurface.createSurface.components;
      const finComp = comps.find((c) => c.id === "fin_blk");
      const baziFallback = comps.find((c) => c.id === "bazi_blk");
      assertEqual(finComp?.component, "KpiStrip", "sibling KpiStrip stays intact");
      assertEqual(baziFallback?.component, "UpgradeRequired", "substituted with UpgradeRequired");
      assertEqual(baziFallback?.["@catalogId"], "aimpact-inc/gen-ui/standard/v1", "uses standard catalog");
      assertEqual(baziFallback?.missingCatalogId, "astrozi-ai/bazi-ui/v1", "records missingCatalogId");
      assertEqual(baziFallback?.missingComponent, "PaipanGrid", "records missingComponent");
      assertEqual(
        canonicalJson(baziFallback?.visibleWhen),
        canonicalJson({ filter: "view", in: ["all", "bazi"] }),
        "preserves visibleWhen on substituted block",
      );
      assert(
        Object.hasOwn(partialEnv.createSurface.createSurface.dataModel.bindings, "kpi_b"),
        "surviving binding retained in dataModel.bindings",
      );
      assert(
        !Object.hasOwn(partialEnv.createSurface.createSurface.dataModel.bindings, "bazi_b"),
        "substituted block binding omitted from dataModel.bindings",
      );
      assert(
        Object.hasOwn(partialEnv.createSurface.createSurface.dataModel.status, "fin_blk"),
        "surviving block status retained in dataModel.status",
      );
      assert(
        !Object.hasOwn(partialEnv.createSurface.createSurface.dataModel.status, "bazi_blk"),
        "substituted block status omitted from dataModel.status",
      );
      parityLog.push(`upg_block=>${baziFallback?.component}:${baziFallback?.missingCatalogId}`);
    }

    // 4. Substituted UpgradeRequired blocks carry no block status from the replaced block
    //    (failed/degraded/ready, including own "__proto__" id), so standardBlockAppearance
    //    renders the upgrade notice rather than failed/Retry UI while surviving blocks keep status.
    for (const [label, blockId, status] of [
      ["upg_failed_leaf", "bazi_blk", "failed"],
      ["upg_degraded_leaf", "bazi_blk", "degraded"],
      ["upg_proto_failed_leaf", "__proto__", "failed"],
    ] as const) {
      const itemRes = HostSurfaceItem.create(
        makeConfig(`r_${label}`, "report", {
          statusOverrides: new Map<string, BlockStatus>([
            ["fin_blk", "failed"],
            [blockId, status],
          ]),
        }),
        {
          components: [
            { id: "root", component: "Column", children: ["fin_blk", blockId] },
            {
              id: "fin_blk",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_b" },
            },
            {
              id: blockId,
              component: "PaipanGrid",
              "@catalogId": "astrozi-ai/bazi-ui/v1",
              selection: { "@path": "/bindings/bazi_b" },
            },
          ],
          bindings: { kpi_b: { ref: "kpi-v1" }, bazi_b: { ref: "bazi-case-0" } },
        },
      );
      assert(itemRes.ok, `${label} create failed: ${JSON.stringify(itemRes)}`);

      // Renderer supports standard + fin-ui, lacks bazi-ui: blockId is substituted, fin_blk survives.
      const env = itemRes.item.readForRenderer(
        new Set(["aimpact-inc/gen-ui/standard/v1", "aimpact-inc/fin-ui/v1"]),
      );
      assertEqual(env.kind, "surface", `${label} returns surface`);
      if (env.kind === "surface") {
        const subComp = env.createSurface.createSurface.components.find((c) => c.id === blockId);
        assertEqual(subComp?.component, "UpgradeRequired", `${label} substituted with UpgradeRequired`);
        const statusMap = env.createSurface.createSurface.dataModel.status;
        assertEqual(Object.getPrototypeOf(statusMap), null, `${label} status map keeps null prototype`);
        assert(
          !Object.hasOwn(statusMap, blockId) && statusMap[blockId] === undefined,
          `${label} must omit substituted block id from projected dataModel.status, got ${JSON.stringify(statusMap)}`,
        );
        assertEqual(statusMap["fin_blk"], "failed", `${label} keeps surviving sibling failed status`);
        parityLog.push(`${label}=>omitted`);
      }

      // Renderer supports only standard catalog: both leaves substituted, projected status map is empty.
      const stdOnlyEnv = itemRes.item.readForRenderer(new Set(["aimpact-inc/gen-ui/standard/v1"]));
      assertEqual(stdOnlyEnv.kind, "surface", `${label} standard-only returns surface`);
      if (stdOnlyEnv.kind === "surface") {
        const statusMap = stdOnlyEnv.createSurface.createSurface.dataModel.status;
        assertEqual(Object.keys(statusMap).length, 0, `${label} standard-only omits all substituted statuses`);
      }
    }
  });

  // ---------------------------------------------------------------------------
  // 6. Reentrant edit guard, prototype-safe status map & published standard catalog
  // ---------------------------------------------------------------------------
  await runCase("report.reentrant_edit_and_proto_status_map", async () => {
    let nestedEditResult: ReturnType<HostSurfaceItem["edit"]> | undefined;
    let triggerReentrantEdit = false;
    let liveItem: HostSurfaceItem | undefined;

    const created = HostSurfaceItem.create(
      makeConfig("r_reentrant", "report", {
        checkText: (input) => {
          if (triggerReentrantEdit && liveItem) {
            triggerReentrantEdit = false;
            nestedEditResult = liveItem.edit({
              baseRev: 1,
              submission: {
                components: [{ id: "root", component: "Narrative", text: "Reentrant edit." }],
                bindings: {},
              },
            });
          }
          return APP_CHECK_TEXT(input);
        },
      }),
      {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assert(created.ok, `Reentrant test create failed: ${JSON.stringify(created)}`);
    liveItem = created.item;

    triggerReentrantEdit = true;
    const outerEdit = liveItem.edit({
      baseRev: 1,
      submission: {
        components: [
          { id: "root", component: "Column", children: ["kpi_blk", "nar1"] },
          {
            id: "kpi_blk",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
          { id: "nar1", component: "Narrative", text: "Outer edit text." },
        ],
        bindings: {},
      },
    });
    assert(nestedEditResult !== undefined, "reentrant edit callback must have fired");
    assertHasErrorCode(nestedEditResult, "stale_base_rev", "reentrant_edit_rejected", parityLog);
    assert(outerEdit.ok && outerEdit.rev === 2, `Outer edit should commit rev=2: ${JSON.stringify(outerEdit)}`);
    assertEqual(liveItem.record().editsUsed, 1, "reentrant edit must not charge editsUsed");

    // Prototype-safe status map for own `"__proto__"` component ID across create, read, and retry.
    const protoConfig = makeConfig("r_proto", "report", {
      statusOverrides: new Map([["__proto__", "failed"]]),
    });
    const protoCreated = HostSurfaceItem.create(
      protoConfig,
      {
        components: [
          { id: "root", component: "Column", children: ["__proto__"] },
          {
            id: "__proto__",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_b" },
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assert(protoCreated.ok, `Proto component create failed: ${JSON.stringify(protoCreated)}`);
    const protoRecord1 = protoCreated.item.record();
    const protoRecordRoundTrip = JSON.parse(JSON.stringify(protoRecord1)) as typeof protoRecord1;
    assert(Object.hasOwn(protoRecord1.statusByComponentId, "__proto__"), "record status map has own __proto__");
    assert(Object.hasOwn(protoRecordRoundTrip.statusByComponentId, "__proto__"), "JSON round trip keeps own __proto__ status");
    assert(Object.hasOwn(protoRecordRoundTrip.hostBoundByComponentId, "__proto__"), "JSON round trip keeps own __proto__ identity");
    assertEqual(protoRecord1.statusByComponentId["__proto__"], "failed", "initial __proto__ status is failed");
    const protoRestored = HostSurfaceItem.restore(protoConfig, protoRecordRoundTrip);
    assert(protoRestored.ok, `Proto record restore failed: ${JSON.stringify(protoRestored)}`);
    assertEqual(JSON.stringify(protoRestored.item.record()), JSON.stringify(protoRecord1), "restored __proto__ item records the same state");

    const protoRead1 = protoCreated.item.readForRenderer(
      new Set(["aimpact-inc/gen-ui/standard/v1", "aimpact-inc/fin-ui/v1"]),
    );
    assertEqual(protoRead1.kind, "surface", "proto read returns surface");
    if (protoRead1.kind === "surface") {
      const statusMap = protoRead1.createSurface.createSurface.dataModel.status;
      assertEqual(Object.getPrototypeOf(statusMap), null, "projected status map has null prototype");
      assert(Object.hasOwn(statusMap, "__proto__"), "projected status map has own __proto__");
      assertEqual(statusMap["__proto__"], "failed", "projected __proto__ status is failed");
    }

    const protoRetry = await protoCreated.item.retryBlock("__proto__", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(protoRetry.ok && protoRetry.status === "ready", `Proto retry failed: ${JSON.stringify(protoRetry)}`);
    assertEqual(protoCreated.item.record().statusByComponentId["__proto__"], "ready", "retried __proto__ status is ready");
    parityLog.push("proto_status=>ready");
  });

  await runCase("report.published_standard_catalog_citations_and_select", () => {
    const regPublishedStd = registerCatalog(fixtures.publishedStandardCatalog);
    assert(regPublishedStd.ok, `Published standard catalog must register: ${JSON.stringify(regPublishedStd)}`);
    const publishedCatalogs = new Map<string, RegisteredCatalog>([
      [regPublishedStd.catalog.catalogId, regPublishedStd.catalog],
      [regFin.catalog.catalogId, regFin.catalog],
    ]);

    const okPublished = HostSurfaceItem.create(
      makeConfig("r_pub_ok", "report", { catalogs: publishedCatalogs }),
      {
        components: [
          { id: "root", component: "Column", children: ["flt", "kpi_blk", "nar1", "cal1"] },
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
            id: "nar1",
            component: "Narrative",
            text: "Revenue reached 125.5M.",
            citations: ["kpi_blk"],
            visibleWhen: { filter: "period", in: ["annual"] },
          },
          {
            id: "cal1",
            component: "Callout",
            title: "Margin 45.6%",
            text: "Diluted EPS 3.42.",
            tone: "positive",
            citations: ["kpi_blk"],
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assert(okPublished.ok, `Published standard catalog valid report failed: ${JSON.stringify(okPublished)}`);

    // Unmounted citation rejected as citation_invalid (not treated as mounted via ComponentId ref).
    const unmountedPub = HostSurfaceItem.create(
      makeConfig("r_pub_unmounted", "report", { catalogs: publishedCatalogs }),
      {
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
            text: "Revenue 125.5M.",
            citations: ["kpi_orphan"],
          },
        ],
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assertHasErrorCode(unmountedPub, "citation_invalid", "pub_std_unmounted_citation", parityLog);

    // Dangling citation rejected as citation_invalid even with ComponentId-typed citations.
    const danglingPub = HostSurfaceItem.create(
      makeConfig("r_pub_dangling", "report", { catalogs: publishedCatalogs }),
      {
        components: [
          { id: "root", component: "Column", children: ["nar1"] },
          {
            id: "nar1",
            component: "Narrative",
            text: "Qualitative note.",
            citations: ["deleted_kpi"],
          },
        ],
        bindings: {},
      },
    );
    assertHasErrorCode(danglingPub, "citation_invalid", "pub_std_dangling_citation", parityLog);

    // Self-citation rejected as citation_invalid.
    const selfCitePub = HostSurfaceItem.create(
      makeConfig("r_pub_self", "report", { catalogs: publishedCatalogs }),
      {
        components: [
          { id: "root", component: "Column", children: ["nar1"] },
          {
            id: "nar1",
            component: "Narrative",
            text: "Qualitative note.",
            citations: ["nar1"],
          },
        ],
        bindings: {},
      },
    );
    assertHasErrorCode(selfCitePub, "citation_invalid", "pub_std_self_citation", parityLog);

    // filter_empty_container via src/core/select/ on published standard catalog.
    const emptyBoxPub = HostSurfaceItem.create(
      makeConfig("r_pub_empty", "report", { catalogs: publishedCatalogs }),
      {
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
        bindings: { kpi_b: { ref: "kpi-v1" } },
      },
    );
    assertHasErrorCode(emptyBoxPub, "filter_empty_container", "pub_std_filter_empty_container", parityLog);

    // Default number comparator under published standard catalog rejects unsupported full-width,
    // Unicode decimal digits, and scientific notation in uncited root Narrative.
    for (const [label, text] of [
      ["pub_std_default_cmp_fullwidth", "Revenue was ９９９ units."],
      ["pub_std_default_cmp_exponent", "Revenue was 1e6 units."],
      ["pub_std_default_cmp_arabic_indic", "Revenue was ٩٩٩ units."],
      ["pub_std_default_cmp_overflow_exponent", "Revenue was 1e999 units."],
    ] as const) {
      const res = HostSurfaceItem.create(
        makeConfig(`r_${label}`, "report", {
          catalogs: publishedCatalogs,
          numberComparator: undefined,
        }),
        {
          components: [{ id: "root", component: "Narrative", text }],
        },
      );
      assertHasErrorCode(res, "evidence_unsupported", label, parityLog);
    }

    // FilterBar under a conditional Column is rejected with schema_invalid on the published standard catalog.
    const pubFilterUnderCond = HostSurfaceItem.create(
      makeConfig("r_pub_flt_under_cond", "report", { catalogs: publishedCatalogs }),
      {
        components: [
          { id: "root", component: "Column", children: ["nar_always", "cond_col"] },
          { id: "nar_always", component: "Narrative", text: "Always visible summary." },
          {
            id: "cond_col",
            component: "Column",
            children: ["flt", "nar_annual"],
            visibleWhen: { filter: "period", in: ["annual"] },
          },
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
          { id: "nar_annual", component: "Narrative", text: "Annual details." },
        ],
      },
    );
    assertHasErrorCode(pubFilterUnderCond, "schema_invalid", "pub_std_filter_under_visibleWhen", parityLog);
    assert(
      !pubFilterUnderCond.ok &&
        pubFilterUnderCond.errors.some((e) => e.code === "schema_invalid" && e.pointer === "/components/3"),
      `pub_std_filter_under_visibleWhen expected pointer /components/3, got ${JSON.stringify(pubFilterUnderCond)}`,
    );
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
