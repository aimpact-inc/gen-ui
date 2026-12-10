import {
  admitReportSubmission,
  canonicalJson,
  createNumberComparator,
  createPresentationPolicy,
  createReportNumberCheckHook,
  HostSurfaceItem,
  registerCatalog,
  type BlockStatus,
  type CatalogDefinition,
  type CheckTextHook,
  type DomainComponentAdapter,
  type HostItemConfig,
  type NumberCheckHook,
  type RegisteredCatalog,
} from "../../../src/host/index.ts";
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
  result: { readonly ok: boolean; readonly errors?: readonly { readonly code: string; readonly pointer: string; readonly message: string }[] },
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

const DEFAULT_CHECK_TEXT: CheckTextHook = (input) => {
  const lower = input.text.toLowerCase();
  for (const banned of BANNED_TERMS) {
    if (lower.includes(banned)) {
      return { ok: false, reason: `Banned term "${banned}" in ${input.pointer}` };
    }
  }
  return { ok: true };
};

const FIN_COMPARATOR = createNumberComparator({ extraUnits: TEST_FIN_UI_UNITS });

const FIN_NUMBER_HOOK: NumberCheckHook = createReportNumberCheckHook({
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

/**
 * S0 report-behaviour (Gate 3) and upgrade (Gate 5) suite, moved from `tests/s0/host/s0-host-suite.ts`
 * and verified directly against the public Host report, presentation, upgrade, and `src/core/select/`
 * implementation (zero `spike/host/` dependencies).
 */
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

  const regStd = registerCatalog(fixtures.standardCatalog);
  const regFin = registerCatalog(fixtures.finUiCatalog);
  const regBazi = registerCatalog(fixtures.baziUiCatalog);

  const catalogs = new Map<string, RegisteredCatalog>();
  if (regStd.ok) catalogs.set(regStd.catalog.catalogId, regStd.catalog);
  if (regFin.ok) catalogs.set(regFin.catalog.catalogId, regFin.catalog);
  if (regBazi.ok) catalogs.set(regBazi.catalog.catalogId, regBazi.catalog);

  function makeAdapters(
    initialStatusOverrides?: ReadonlyMap<string, BlockStatus>,
  ): Map<string, DomainComponentAdapter> {
    const remaining = initialStatusOverrides ? new Map(initialStatusOverrides) : undefined;
    const consume = (componentId: string): BlockStatus | undefined => {
      if (!remaining?.has(componentId)) return undefined;
      const val = remaining.get(componentId);
      remaining.delete(componentId);
      return val;
    };
    return new Map<string, DomainComponentAdapter>([
      [
        "aimpact-inc/fin-ui/v1#KpiStrip",
        {
          validateSnapshot: validateKpiSnapshot,
          deriveStatus: (s, ctx) => consume(ctx.componentId) ?? deriveKpiStatus(s as KpiSnapshot),
          extractEvidence: (s) => extractKpiEvidence(s as KpiSnapshot),
        },
      ],
      [
        "astrozi-ai/bazi-ui/v1#PaipanGrid",
        {
          validateSnapshot: validatePaipanSelectionSnapshot,
          deriveStatus: (s, ctx) =>
            consume(ctx.componentId) ?? derivePaipanStatus(s as BaziPaipanSelectionSnapshot),
          extractEvidence: (s) => extractPaipanEvidence(s as BaziPaipanSelectionSnapshot),
        },
      ],
    ]);
  }

  const trustedSources = new Set(["mcp:findata-verified", "engine:iching-bazi-v0.9"]);

  const resolver = (entry: Readonly<Record<string, unknown>>, _name: string) => {
    if (entry.ref === "kpi-v1") {
      return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:findata-verified" };
    }
    if (entry.ref === "kpi-v2") {
      return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
    }
    if (entry.ref === "bazi-case-0") {
      return { ok: true as const, snapshotRoot: fixtures.baziSelection, sourceId: "engine:iching-bazi-v0.9" };
    }
    return { ok: false as const, reason: `Unknown binding ref ${String(entry.ref)}` };
  };

  function baseConfig(
    itemId: string,
    presentation: "card" | "report",
    extra: Partial<HostItemConfig> & {
      readonly maxAttempts?: number;
      readonly initialStatusOverrides?: ReadonlyMap<string, BlockStatus>;
    } = {},
  ): HostItemConfig {
    const { maxAttempts, initialStatusOverrides, policy, ...rest } = extra;
    return {
      itemId,
      defaultCatalogId: "aimpact-inc/gen-ui/standard/v1",
      catalogs,
      adapters: makeAdapters(initialStatusOverrides),
      policy:
        policy ??
        createPresentationPolicy(presentation, {
          limits: {
            maxAttemptsPerBlock: maxAttempts ?? 3,
            maxEditsPerItem: 10,
          },
        }),
      profileEnabled: true,
      resolver,
      trustedSources,
      checkText: DEFAULT_CHECK_TEXT,
      numberComparator: FIN_NUMBER_HOOK,
      ...rest,
    };
  }

  // ---------------------------------------------------------------------------
  // Gate 3 (Report Behaviour: citations, hidden text, retry, caps, baseRev, race)
  // ---------------------------------------------------------------------------
  await runCase("gate3.report.citations_hidden_evidence_and_presentation_limits", () => {
    const cardMetric = admitReportSubmission(
      {
        components: [
          { id: "root", component: "MetricTiles", items: [{ label: "Est", value: "42" }] },
        ],
      },
      baseConfig("c_model", "card"),
    );
    assert(cardMetric.ok, "MetricTiles should be allowed in card presentation");

    const reportMetric = admitReportSubmission(
      {
        components: [
          { id: "root", component: "MetricTiles", items: [{ label: "Est", value: "42" }] },
        ],
      },
      baseConfig("r_model", "report"),
    );
    assertHasErrorCode(reportMetric, "presentation_disallowed", "d36_model_filled_in_report", parityLog);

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

    const snapAfter = reportCreated.item.snapshot();
    assertEqual(snapAfter.rev, snapBefore.rev, "rejected report edit rev unchanged");
    assertEqual(snapAfter.editsUsed, snapBefore.editsUsed, "rejected report edit quota unchanged");
    assertEqual(canonicalJson(snapAfter.components), canonicalJson(snapBefore.components), "rejected report edit components unchanged");

    const staleRes = reportCreated.item.edit({
      baseRev: 99,
      submission: { components: snapBefore.components, bindings: {} },
    });
    assertHasErrorCode(staleRes, "stale_base_rev", "report_stale_base_rev", parityLog);
    assertEqual(staleRes.ok ? -1 : staleRes.currentRev, snapBefore.rev, "stale_base_rev returns currentRev");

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

    const unavail = await item.retryBlock("kpi_blk", async () => ({ kind: "unavailable" }));
    assert(!unavail.ok && unavail.code === "binding_unavailable", `Expected binding_unavailable, got ${JSON.stringify(unavail)}`);
    assertEqual(item.snapshot().rev, 1, "binding_unavailable leaves rev unchanged");

    const okRetry = await item.retryBlock("kpi_blk", async () => ({
      kind: "snapshot",
      snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2,
      sourceId: "mcp:findata-verified",
    }));
    assert(okRetry.ok && okRetry.rev === 2 && okRetry.status === "ready", `Expected retry success rev=2, got ${JSON.stringify(okRetry)}`);
    const afterRetry = item.snapshot();
    assertEqual(afterRetry.bindings.get("bazi_b")!.digest, siblingDigestBefore, "sibling digest untouched by retry");
    assertEqual(afterRetry.turnsOpened, initialSnap.turnsOpened, "retry must not open a Turn");
    assertEqual(afterRetry.modelCalls, initialSnap.modelCalls, "retry must not call model");
    assertEqual(afterRetry.editsUsed, initialSnap.editsUsed, "retry must not consume edit quota");

    let rerunCalledAtCap = false;
    const capRes = await item.retryBlock("kpi_blk", async () => {
      rerunCalledAtCap = true;
      return { kind: "snapshot", snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:findata-verified" };
    });
    assert(!capRes.ok && capRes.code === "attempt_limit", `Expected attempt_limit, got ${JSON.stringify(capRes)}`);
    assert(!rerunCalledAtCap, "rerun must not execute when attempt cap is reached");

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
      return { kind: "snapshot", snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
    });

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
      return { kind: "snapshot" as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT_V2, sourceId: "mcp:findata-verified" };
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

  await runCase("gate3.report.schema_driven_text_and_proto_status_map", async () => {
    const blockCheck: CheckTextHook = (input) =>
      input.text.includes("BLOCK")
        ? { ok: false, reason: "blocked token" }
        : { ok: true };

    const tabsRes = admitReportSubmission(
      {
        components: [
          {
            id: "root",
            component: "Tabs",
            tabs: [{ id: "tab1", title: "BLOCK", child: "t1" }],
          },
          { id: "t1", component: "Narrative", text: "Safe body" },
        ],
        bindings: {},
      },
      baseConfig("r_tabs_block", "report", { checkText: blockCheck }),
    );
    assertHasErrorCode(tabsRes, "text_rejected", "report_tabs_title_block", parityLog);
    assert(
      !tabsRes.ok && tabsRes.errors.some((e) => e.pointer === "/components/0/tabs/0/title"),
      `Expected /components/0/tabs/0/title pointer, got ${JSON.stringify(tabsRes)}`,
    );

    const customCaptionReg = registerCatalog({
      catalogId: "test/report-caption/v1",
      protocolVersion: "1.0",
      components: {
        CaptionCard: {
          type: "object",
          properties: {
            component: { const: "CaptionCard" },
            caption: { type: "string" },
            title: { type: "string", enum: ["BLOCK", "SAFE"] },
            options: {
              type: "object",
              properties: { value: { type: "string" } },
              additionalProperties: false,
            },
          },
          required: ["component"],
        },
        Table: {
          type: "object",
          properties: {
            component: { const: "Table" },
            columns: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: { label: { type: "string", minLength: 1 } },
                required: ["label"],
                additionalProperties: false,
              },
            },
            rows: {
              type: "array",
              items: {
                type: "array",
                items: {
                  type: "object",
                  properties: { valueText: { type: "string", minLength: 1 } },
                  additionalProperties: false,
                },
              },
            },
          },
          required: ["component", "columns", "rows"],
        },
      },
    });
    assert(customCaptionReg.ok, `custom caption catalog failed: ${JSON.stringify(customCaptionReg)}`);
    const customCatalogs = new Map(catalogs);
    customCatalogs.set(customCaptionReg.catalog.catalogId, customCaptionReg.catalog);

    const captionRes = admitReportSubmission(
      {
        components: [
          {
            id: "root",
            component: "CaptionCard",
            "@catalogId": customCaptionReg.catalog.catalogId,
            caption: "BLOCK",
          },
        ],
        bindings: {},
      },
      baseConfig("r_caption_block", "card", { catalogs: customCatalogs, checkText: blockCheck }),
    );
    assertHasErrorCode(captionRes, "text_rejected", "report_custom_caption_block", parityLog);
    assert(
      !captionRes.ok && captionRes.errors.some((e) => e.pointer === "/components/0/caption"),
      `Expected /components/0/caption pointer, got ${JSON.stringify(captionRes)}`,
    );

    const enumTitleCreate = HostSurfaceItem.create(
      baseConfig("r_enum_title_block", "card", { catalogs: customCatalogs, checkText: blockCheck }),
      {
        components: [
          {
            id: "root",
            component: "CaptionCard",
            "@catalogId": customCaptionReg.catalog.catalogId,
            title: "BLOCK",
          },
        ],
        bindings: {},
      },
    );
    assertHasErrorCode(enumTitleCreate, "text_rejected", "report_enum_title_block", parityLog);
    assert(
      !enumTitleCreate.ok && enumTitleCreate.errors.some((e) => e.pointer === "/components/0/title"),
      `Expected /components/0/title pointer, got ${JSON.stringify(enumTitleCreate)}`,
    );

    const seenPtrs: string[] = [];
    const safeTitleCreate = HostSurfaceItem.create(
      baseConfig("r_enum_title_safe", "card", {
        catalogs: customCatalogs,
        checkText: (input) => {
          seenPtrs.push(input.pointer);
          return blockCheck(input);
        },
      }),
      {
        components: [
          {
            id: "root",
            component: "CaptionCard",
            "@catalogId": customCaptionReg.catalog.catalogId,
            title: "SAFE",
            options: { value: "SAFE" },
          },
        ],
        bindings: {},
      },
    );
    assert(safeTitleCreate.ok, `safe CaptionCard create failed: ${JSON.stringify(safeTitleCreate)}`);
    assertEqual(
      seenPtrs.join(","),
      "/components/0/title,/components/0/options/value",
      "checkText must run exactly once per model-writable string field",
    );

    const tableRes = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["tbl"] },
          {
            id: "tbl",
            component: "Table",
            "@catalogId": customCaptionReg.catalog.catalogId,
            columns: [{ label: "Metric" }],
            rows: [[{ valueText: "BLOCK" }]],
          },
        ],
        bindings: {},
      },
      baseConfig("r_table_block", "card", { catalogs: customCatalogs, checkText: blockCheck }),
    );
    assertHasErrorCode(tableRes, "text_rejected", "report_table_cell_block", parityLog);
    assert(
      !tableRes.ok && tableRes.errors.some((e) => e.pointer === "/components/1/rows/0/0/valueText"),
      `Expected /components/1/rows/0/0/valueText pointer, got ${JSON.stringify(tableRes)}`,
    );

    // Prototype-safe statusByComponentId preserves an own "__proto__" component id.
    const protoStatusRes = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["__proto__"] },
          {
            id: "__proto__",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_p" },
          },
        ],
        bindings: { kpi_p: { ref: "kpi-v1" } },
      },
      baseConfig("r_proto_status", "report"),
    );
    assert(protoStatusRes.ok, `proto component id report admit failed: ${JSON.stringify(protoStatusRes)}`);
    assert(
      Object.hasOwn(protoStatusRes.statusByComponentId, "__proto__") &&
        protoStatusRes.statusByComponentId["__proto__"] === "ready",
      "statusByComponentId must preserve own '__proto__' key",
    );

    // Structural ChildList/Child IDs containing digits ("item2") must never be sent to checkText.
    const seenChildIdCheckTexts: string[] = [];
    const childIdReportRes = admitReportSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["item2"] },
          { id: "item2", component: "Narrative", text: "Some prose" },
        ],
        bindings: {},
      },
      baseConfig("r_child_id_digits", "report", {
        checkText: (input) => {
          seenChildIdCheckTexts.push(`${input.pointer}=${input.text}`);
          return { ok: true };
        },
      }),
    );
    assert(childIdReportRes.ok, `Column children:["item2"] must not trigger checkText: ${JSON.stringify(childIdReportRes)}`);
    assertEqual(
      seenChildIdCheckTexts.join(","),
      "/components/1/text=Some prose",
      "only Narrative.text should reach checkText, never structural child IDs",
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
