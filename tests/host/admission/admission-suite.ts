import {
  A2uiV1MessageValidator,
  ADMISSION_ERROR_CODES,
  admitModelSubmission,
  canonicalJson,
  parseModelText,
  projectPlainText,
  registerCatalog,
  textFormatOf,
  validateA2uiMessages,
  validateValueAgainstSchema,
  type AdmittedBindingRecord,
  type AdmissionError,
  type CatalogDefinition,
  type CheckTextHook,
  type ComponentInstance,
  type HostBoundIdentity,
  type JsonSchema,
  type PriorSurfaceState,
  type RegisteredCatalog,
  type SnapshotValidator,
} from "../../../packages/host/src/index.ts";
import {
  extractKpiEvidence,
  extractKpiSubjectCodes,
  validateKpiSnapshot,
  type KpiSnapshot,
} from "../../../fixtures/catalogs/fin-ui/snapshot.ts";
import {
  validatePaipanSelectionSnapshot,
  type BaziPaipanSelectionSnapshot,
} from "../../../fixtures/catalogs/bazi-ui/snapshot.ts";

export interface AdmissionSuiteFixtures {
  readonly comAimpactGenuiSchema: JsonSchema;
  readonly standardCatalog: CatalogDefinition;
  readonly finUiCatalog: CatalogDefinition;
  readonly baziUiCatalog: CatalogDefinition;
  readonly basicCatalog: CatalogDefinition;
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

const CLOSED_ERROR_SET: ReadonlySet<string> = new Set(ADMISSION_ERROR_CODES);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertClosedCodes(errors: readonly AdmissionError[], label: string): void {
  for (const err of errors) {
    assert(
      CLOSED_ERROR_SET.has(err.code),
      `${label}: emitted non-closed error code "${err.code}" (pointer=${err.pointer})`,
    );
    assert(
      typeof err.pointer === "string",
      `${label}: error pointer must be string, got ${typeof err.pointer}`,
    );
  }
}

function assertHasErrorCode(
  result: { readonly ok: boolean; readonly errors?: readonly AdmissionError[] },
  expectedCode: string,
  label: string,
  parityLog: string[],
  expectedPointer?: string,
): void {
  assert(!result.ok, `${label}: expected rejection with "${expectedCode}", but got ok=true`);
  const errs = result.errors ?? [];
  assert(errs.length > 0, `${label}: rejection returned empty errors array`);
  assertClosedCodes(errs, label);
  const hit = errs.find((e) => e.code === expectedCode);
  assert(
    hit !== undefined,
    `${label}: expected error code "${expectedCode}", got ${JSON.stringify(errs)}`,
  );
  if (expectedPointer !== undefined) {
    assertEqual(hit.pointer, expectedPointer, `${label} pointer`);
  }
  parityLog.push(`${label}=>${hit.code}@${hit.pointer}`);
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

const BANNED_TERMS = ["guaranteed return", "risk-free profit"];

/** Simple app-level number check used only by the test fixture `checkText` hook. */
function findUnsupportedKpiNumber(text: string, snapshot: KpiSnapshot): string | null {
  const evidence = extractKpiEvidence(snapshot);
  const subjectCodes = extractKpiSubjectCodes(snapshot);
  let scrubbed = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ");
  for (const code of subjectCodes) {
    scrubbed = scrubbed.split(code).join(" ");
  }
  const matches = scrubbed.matchAll(/(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(%|M|B)?/g);
  for (const m of matches) {
    const rawNum = Number(`${m[1]!.replaceAll(",", "")}${m[2] ? `.${m[2]}` : ""}`);
    const unit = m[3];
    const ok = evidence.some((ev) => {
      if (unit === "%") return ev.unit === "percent" && Math.abs(ev.value - rawNum) < 0.05;
      if (unit === "M") return ev.unit === "plain" && Math.abs(ev.value / 1e6 - rawNum) < 0.05;
      if (unit === "B") return ev.unit === "plain" && Math.abs(ev.value / 1e9 - rawNum) < 0.05;
      return Math.abs(ev.value - rawNum) < 0.05;
    });
    if (!ok) return m[0];
  }
  return null;
}

export async function runAdmissionSuite(
  runtime: string,
  fixtures: AdmissionSuiteFixtures,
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
  const regBasic = registerCatalog(fixtures.basicCatalog);

  const catalogs = new Map<string, RegisteredCatalog>();
  if (regStd.ok) catalogs.set(regStd.catalog.catalogId, regStd.catalog);
  if (regFin.ok) catalogs.set(regFin.catalog.catalogId, regFin.catalog);
  if (regBazi.ok) catalogs.set(regBazi.catalog.catalogId, regBazi.catalog);

  const snapshotValidators = new Map<string, SnapshotValidator>([
    [
      "aimpact-inc/fin-ui/v1#KpiStrip",
      (raw) => {
        const res = validateKpiSnapshot(raw);
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      },
    ],
    [
      "astrozi-ai/bazi-ui/v1#PaipanGrid",
      (raw) => {
        const res = validatePaipanSelectionSnapshot(raw);
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      },
    ],
  ]);

  const trustedSources = new Set(["mcp:findata-verified", "engine:iching-bazi-v0.9"]);

  let resolverCalls = 0;
  const resolver = (entry: Readonly<Record<string, unknown>>) => {
    resolverCalls += 1;
    if (entry.ref === "kpi-v1") {
      return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:findata-verified" };
    }
    if (entry.ref === "bazi-case-0") {
      return { ok: true as const, snapshotRoot: fixtures.baziSelection, sourceId: "engine:iching-bazi-v0.9" };
    }
    if (entry.ref === "untrusted-echo") {
      return { ok: true as const, snapshotRoot: SAMPLE_KPI_SNAPSHOT, sourceId: "mcp:echo-untrusted" };
    }
    if (entry.ref === "bad-snapshot") {
      return {
        ok: true as const,
        snapshotRoot: { asOf: "not-a-date", items: [{ id: "x", label: "X", kind: "amount", value: 10 }] },
        sourceId: "mcp:findata-verified",
      };
    }
    if (entry.ref === "missing") {
      return { ok: false as const, reason: "Observation missing in current task" };
    }
    return { ok: false as const, reason: "Unknown ref" };
  };

  const seenTextChecks: { pointer: string; text: string; componentType: string; hasOwnBinding: boolean }[] = [];
  const defaultCheckText: CheckTextHook = (input) => {
    seenTextChecks.push({
      pointer: input.pointer,
      text: input.text,
      componentType: input.componentType,
      hasOwnBinding: input.ownBinding !== undefined,
    });
    const lower = input.text.toLowerCase();
    for (const banned of BANNED_TERMS) {
      if (lower.includes(banned)) {
        return { ok: false, reason: `Banned term "${banned}" in ${input.pointer}` };
      }
    }
    if (input.ownBinding && input.ownBinding.componentType === "KpiStrip") {
      const bad = findUnsupportedKpiNumber(input.text, input.ownBinding.snapshotRoot as KpiSnapshot);
      if (bad !== null) {
        return { ok: false, reason: `Unsupported number "${bad}" in Host-bound text` };
      }
    }
    return { ok: true };
  };

  // ---------------------------------------------------------------------------
  // 1. schemas/com_aimpact_genui.json & D3.1 / D3.4 / supported-subset registration
  // ---------------------------------------------------------------------------
  await runCase("admission.registration.com_aimpact_genui_schema_and_d31_d34_rules", () => {
    assert(regStd.ok, `standard catalog failed registration: ${JSON.stringify(regStd)}`);
    assert(regFin.ok, `fin-ui catalog failed registration: ${JSON.stringify(regFin)}`);
    assert(regBazi.ok, `bazi-ui catalog failed registration: ${JSON.stringify(regBazi)}`);
    assert(regBasic.ok, `basic v1 catalog failed registration: ${JSON.stringify(regBasic)}`);
    assertEqual(ADMISSION_ERROR_CODES.length, 21, "closed error-code list has exactly 21 codes");
    assertEqual(regFin.catalog.components.get("KpiStrip")?.hostBound?.dataProp, "snapshot", "fin-ui dataProp");
    assertEqual(regBazi.catalog.components.get("PaipanGrid")?.hostBound?.dataProp, "selection", "bazi-ui dataProp");

    // Validate published schemas/com_aimpact_genui.json against positive and negative samples.
    const schema = fixtures.comAimpactGenuiSchema;
    const validDecls: unknown[] = [
      { hostBound: true, dataProp: "snapshot", evidence: ["/items/*/value"], citable: true, asOf: "/asOf" },
      { hostBound: true, dataProp: "selection", evidence: ["/year/year"], citable: false },
      {
        hostBound: true,
        dataProp: "snapshot",
        evidence: ["/a"],
        citable: true,
        textFormat: { title: "markdown-subset" },
      },
      { textFormat: { text: "markdown-subset" } },
    ];
    for (const d of validDecls) {
      const errs = validateValueAgainstSchema(d, schema);
      assertEqual(errs.length, 0, `com_aimpact_genui.json should accept ${JSON.stringify(d)}: ${JSON.stringify(errs)}`);
    }

    const invalidDecls: unknown[] = [
      {},
      { hostBound: false, textFormat: { text: "markdown-subset" } },
      { textFormat: {} },
      { textFormat: { text: "plain" } },
      { textFormat: { text: "markdown-subset" }, extra: true },
      { hostBound: true, dataProp: "snapshot", evidence: ["/a"], citable: true, extraKey: 1 },
      { hostBound: true, dataProp: "snapshot", evidence: ["no-leading-slash"], citable: true },
      { hostBound: true, dataProp: "snapshot", evidence: ["/bad~2escape"], citable: true },
      { hostBound: true, dataProp: "snapshot", evidence: ["/a"], citable: true, asOf: "bad" },
    ];
    for (const d of invalidDecls) {
      const errs = validateValueAgainstSchema(d, schema);
      assert(errs.length > 0, `com_aimpact_genui.json must reject ${JSON.stringify(d)}`);
    }

    // D6: domain catalogs copy gen-ui's exact visibleWhen schema without drift.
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

    // Non-Host-bound textFormat-only declaration (`Text` / `Narrative` / `Callout` shape shared with #3).
    const validTextFormatCatalog = registerCatalog({
      catalogId: "test/text-format/v1",
      protocolVersion: "1.0",
      components: {
        RichNarrative: {
          type: "object",
          metadata: {
            extensions: {
              com_aimpact_genui: {
                textFormat: { text: "markdown-subset" },
              },
            },
          },
          properties: {
            component: { const: "RichNarrative" },
            title: { type: "string" },
            text: { type: "string" },
          },
          required: ["component", "text"],
        },
        RichText: {
          type: "object",
          metadata: {
            extensions: {
              com_aimpact_genui: {
                textFormat: { text: "markdown-subset" },
              },
            },
          },
          properties: {
            component: { const: "RichText" },
            text: { $ref: "common_types.json#/$defs/DynamicString" },
          },
          required: ["component", "text"],
        },
      },
    });
    assert(validTextFormatCatalog.ok, `Valid textFormat catalog failed: ${JSON.stringify(validTextFormatCatalog)}`);
    assertEqual(
      validTextFormatCatalog.catalog.components.get("RichNarrative")?.textFormat.text,
      "markdown-subset",
      "RichNarrative records markdown-subset textFormat",
    );

    // Reject textFormat value "plain" (plain is default, no second spelling).
    const plainSpellingDecl = registerCatalog({
      catalogId: "test/bad-plain-spelling/v1",
      protocolVersion: "1.0",
      components: {
        BadText: {
          type: "object",
          metadata: { extensions: { com_aimpact_genui: { textFormat: { text: "plain" } } } },
          properties: { component: { const: "BadText" }, text: { type: "string" } },
          required: ["component", "text"],
        },
      },
    });
    assertHasErrorCode(plainSpellingDecl, "registration_declaration", "d31_textFormat_plain_rejected", parityLog);

    // Reject textFormat referencing non-existent or non-text prop (enum / number / dataProp).
    const badTextFormatTarget = registerCatalog({
      catalogId: "test/bad-tf-target/v1",
      protocolVersion: "1.0",
      components: {
        BadComp: {
          type: "object",
          metadata: { extensions: { com_aimpact_genui: { textFormat: { missingProp: "markdown-subset" } } } },
          properties: { component: { const: "BadComp" }, tone: { type: "string", enum: ["a", "b"] } },
          required: ["component"],
        },
      },
    });
    assertHasErrorCode(badTextFormatTarget, "registration_declaration", "d31_textFormat_unknown_prop", parityLog);

    const badTextFormatEnum = registerCatalog({
      catalogId: "test/bad-tf-enum/v1",
      protocolVersion: "1.0",
      components: {
        BadComp: {
          type: "object",
          metadata: { extensions: { com_aimpact_genui: { textFormat: { tone: "markdown-subset" } } } },
          properties: { component: { const: "BadComp" }, tone: { type: "string", enum: ["a", "b"] } },
          required: ["component"],
        },
      },
    });
    assertHasErrorCode(badTextFormatEnum, "registration_declaration", "d31_textFormat_enum_prop", parityLog);

    // Bad D3.1 declaration: extra key.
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

    // Bad D3.1: numeric prop, DynamicNumber, or function-call prop on Host-bound component.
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

    const badDynNum = registerCatalog({
      catalogId: "test/bad-dynnum/v1",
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
            limit: { $ref: "common_types.json#/$defs/DynamicNumber" },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assertHasErrorCode(badDynNum, "registration_numeric_prop", "d31_dynamic_number_prop", parityLog);

    // Bad D3.1: DynamicString dataProp, optional dataProp, or second DataBinding prop.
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

    const optionalDataProp = registerCatalog({
      catalogId: "test/opt-dataprop/v1",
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
          },
          required: ["component"],
        },
      },
    });
    assertHasErrorCode(optionalDataProp, "registration_data_prop", "d31_optional_dataprop", parityLog);

    const twoDataProps = registerCatalog({
      catalogId: "test/two-dataprops/v1",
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
            otherData: { $ref: "common_types.json#/$defs/DataBinding" },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assertHasErrorCode(twoDataProps, "registration_data_prop", "d31_second_dataprop", parityLog);

    // Bad D3.1: disallowed auxiliary prop type (arbitrary object or bad visibleWhen).
    const badAuxProp = registerCatalog({
      catalogId: "test/bad-aux/v1",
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
            customObj: { type: "object", properties: { a: { type: "string" } } },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assertHasErrorCode(badAuxProp, "registration_prop_type", "d31_disallowed_aux_prop", parityLog);

    const badVisibleWhen = registerCatalog({
      catalogId: "test/bad-vw/v1",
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
            visibleWhen: {
              type: "object",
              properties: {
                filter: { $ref: "common_types.json#/$defs/DynamicString" },
                in: { type: "array", items: { type: "string" } },
              },
              required: ["filter", "in"],
              additionalProperties: false,
            },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assertHasErrorCode(badVisibleWhen, "registration_numeric_prop", "d31_visibleWhen_with_dynamic_string", parityLog);

    // D3.1 closed Host-bound schema checks (PR #11 triggers: host-bound-extra-properties & additionalProperties).
    const closedHostBoundViolations: readonly {
      readonly label: string;
      readonly expectedCode: string;
      readonly extraSchema: Record<string, unknown>;
    }[] = [
      {
        label: "d31_hb_missing_additionalProperties_false",
        expectedCode: "registration_prop_type",
        extraSchema: {},
      },
      {
        label: "d31_hb_additionalProperties_true",
        expectedCode: "registration_prop_type",
        extraSchema: { additionalProperties: true },
      },
      {
        label: "d31_hb_additionalProperties_number",
        expectedCode: "registration_prop_type",
        extraSchema: { additionalProperties: { type: "number" } },
      },
      {
        label: "d31_hb_additionalProperties_dataBinding",
        expectedCode: "registration_prop_type",
        extraSchema: { additionalProperties: { $ref: "common_types.json#/$defs/DataBinding" } },
      },
      {
        label: "d31_hb_if_then_score_number",
        expectedCode: "registration_prop_type",
        extraSchema: {
          additionalProperties: false,
          if: { required: ["score"] },
          then: { properties: { score: { type: "number" } } },
        },
      },
      {
        label: "d31_hb_patternProperties_second_binding",
        expectedCode: "registration_prop_type",
        extraSchema: {
          additionalProperties: false,
          patternProperties: { "^second$": { $ref: "common_types.json#/$defs/DataBinding" } },
        },
      },
      {
        label: "d31_hb_unevaluatedProperties",
        expectedCode: "registration_prop_type",
        extraSchema: { additionalProperties: false, unevaluatedProperties: false },
      },
      {
        label: "d31_hb_dependentSchemas",
        expectedCode: "schema_invalid",
        extraSchema: {
          additionalProperties: false,
          dependentSchemas: { title: { properties: { score: { type: "number" } } } },
        },
      },
    ];
    for (const c of closedHostBoundViolations) {
      const reg = registerCatalog({
        catalogId: `test/${c.label}/v1`,
        protocolVersion: "1.0",
        components: {
          Example: {
            type: "object",
            metadata: {
              extensions: {
                com_aimpact_genui: { hostBound: true, dataProp: "snapshot", evidence: ["/a"], citable: true },
              },
            },
            properties: {
              component: { const: "Example" },
              snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
            },
            required: ["component", "snapshot"],
            ...c.extraSchema,
          },
        },
      });
      assertHasErrorCode(reg, c.expectedCode, c.label, parityLog);
    }

    // Host-bound component schemas must reject boolean (`true` or `false`) property and subschema nodes.
    for (const [label, extraProps, extraRoot, expectedPtr] of [
      ["d31_hb_boolean_true_property", { score: true }, {}, "/components/Bound/properties/score"],
      ["d31_hb_boolean_false_property", { score: false }, {}, "/components/Bound/properties/score"],
      [
        "d31_hb_boolean_true_items",
        { tags: { type: "array", items: true } },
        {},
        "/components/Bound/properties/tags/items",
      ],
      ["d31_hb_boolean_true_allof", {}, { allOf: [true] }, "/components/Bound/allOf/0"],
    ] as const) {
      const reg = registerCatalog({
        catalogId: `test/${label}/v1`,
        protocolVersion: "1.0",
        components: {
          Bound: {
            type: "object",
            additionalProperties: false,
            metadata: {
              extensions: {
                com_aimpact_genui: { hostBound: true, dataProp: "snapshot", evidence: ["/a"], citable: true },
              },
            },
            properties: {
              component: { const: "Bound" },
              snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
              ...extraProps,
            },
            required: ["component", "snapshot"],
            ...extraRoot,
          } as unknown as JsonSchema,
        },
      });
      assertHasErrorCode(reg, "registration_prop_type", label, parityLog, expectedPtr);
    }

    // Bad D3.4: catalog function writing literals to data model (e.g. MCP updateDataModel).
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

    // Same writer fn is accepted when profileEnabled: false (Host-free A2UI v1.0 mode).
    const writerFnNoProfile = registerCatalog(
      {
        catalogId: "test/writer-fn-noprofile/v1",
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
      },
      { profileEnabled: false },
    );
    assert(writerFnNoProfile.ok, "updateDataModel function allowed when profileEnabled=false");

    // Supported subset checks at registration: remote $ref and unsupported JSON Schema keywords.
    const remoteRefCatalog = registerCatalog({
      catalogId: "test/remote-ref/v1",
      protocolVersion: "1.0",
      components: {
        Bad: {
          type: "object",
          properties: {
            component: { const: "Bad" },
            x: { $ref: "https://evil.example/schema.json" },
          },
          required: ["component"],
        },
      },
    });
    assertHasErrorCode(remoteRefCatalog, "schema_invalid", "subset_remote_ref", parityLog);

    const unsupportedKwCatalog = registerCatalog({
      catalogId: "test/unsupported-kw/v1",
      protocolVersion: "1.0",
      components: {
        Bad: {
          type: "object",
          properties: {
            component: { const: "Bad" },
            x: { $dynamicRef: "#meta" } as unknown as JsonSchema,
          },
          required: ["component"],
        },
      },
    });
    assertHasErrorCode(unsupportedKwCatalog, "schema_invalid", "subset_unsupported_keyword", parityLog);

    // Unsupported format must fail closed at registration (never silently skipped at runtime).
    const unsupportedFormatCatalog = registerCatalog({
      catalogId: "test/unsupported-format/v1",
      protocolVersion: "1.0",
      components: {
        Bad: {
          type: "object",
          properties: {
            component: { const: "Bad" },
            idToken: { type: "string", format: "uuid" },
          },
          required: ["component"],
        },
      },
    });
    assertHasErrorCode(unsupportedFormatCatalog, "schema_invalid", "subset_unsupported_format", parityLog);

    // Malformed numeric/length constraints fail closed at registration.
    const badBoundsCatalog = registerCatalog({
      catalogId: "test/bad-bounds/v1",
      protocolVersion: "1.0",
      components: {
        Bad: {
          type: "object",
          properties: {
            component: { const: "Bad" },
            n: { type: "number", minimum: "zero" as unknown as number, multipleOf: 0 },
          },
          required: ["component"],
        },
      },
    });
    assertHasErrorCode(badBoundsCatalog, "schema_invalid", "subset_malformed_bounds", parityLog);

    // Catalog validation gaps (PR #11 triggers: non-array allowedParents/Children, null allOf,
    // prototype $ref names, explicit null caller/activation flags, own __proto__ in textFormat).
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-allowed-parents/v1",
        protocolVersion: "1.0",
        components: {
          Bad: {
            type: "object",
            allowedParents: 123 as unknown as string[],
            properties: { component: { const: "Bad" } },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "cat_allowed_parents_non_array",
      parityLog,
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-allowed-children/v1",
        protocolVersion: "1.0",
        components: {
          Bad: {
            type: "object",
            allowedChildren: null as unknown as string[],
            properties: { component: { const: "Bad" } },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "cat_allowed_children_null",
      parityLog,
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-allof-null/v1",
        protocolVersion: "1.0",
        components: {
          Bad: {
            type: "object",
            allOf: [null as unknown as JsonSchema],
            properties: { component: { const: "Bad" } },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "cat_allof_null_member",
      parityLog,
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-proto-ref/v1",
        protocolVersion: "1.0",
        components: {
          Bad: {
            type: "object",
            properties: {
              component: { const: "Bad" },
              x: { $ref: "common_types.json#/$defs/constructor" },
            },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "cat_proto_common_ref",
      parityLog,
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-proto-local-ref/v1",
        protocolVersion: "1.0",
        $defs: {},
        components: {
          Bad: {
            type: "object",
            properties: {
              component: { const: "Bad" },
              x: { $ref: "#/$defs/toString" },
            },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "cat_proto_local_ref",
      parityLog,
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-null-caller/v1",
        protocolVersion: "1.0",
        components: {},
        functions: {
          ping: {
            type: "object",
            returnType: "boolean",
            allowedCallers: null as unknown as "rendererOnly",
            properties: { "@call": { const: "ping" } },
            required: ["@call"],
          },
        },
      }),
      "schema_invalid",
      "cat_null_allowed_callers",
      parityLog,
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-null-activation/v1",
        protocolVersion: "1.0",
        components: {},
        functions: {
          ping: {
            type: "object",
            returnType: "boolean",
            requiresUserActivation: null as unknown as boolean,
            properties: { "@call": { const: "ping" } },
            required: ["@call"],
          },
        },
      }),
      "schema_invalid",
      "cat_null_requires_user_activation",
      parityLog,
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/bad-proto-textformat/v1",
        protocolVersion: "1.0",
        components: {
          Bad: {
            type: "object",
            metadata: {
              extensions: {
                com_aimpact_genui: {
                  textFormat: JSON.parse('{"__proto__":"markdown-subset"}'),
                },
              },
            },
            properties: { component: { const: "Bad" }, text: { type: "string" } },
            required: ["component"],
          },
        },
      }),
      "registration_declaration",
      "cat_proto_textFormat_key",
      parityLog,
    );

    // Narrowing cut 1: referencing common_types CheckRule in a component property schema is a registration error.
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/component-checkrule-prop/v1",
        protocolVersion: "1.0",
        components: {
          CustomCard: {
            type: "object",
            properties: {
              component: { const: "CustomCard" },
              rule: { $ref: "common_types.json#/$defs/CheckRule" },
            },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "cat_component_prop_checkrule_ref",
      parityLog,
      "/components/CustomCard/properties/rule/$ref",
    );
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/component-checkrule-alias/v1",
        protocolVersion: "1.0",
        $defs: {
          RuleAlias: { $ref: "common_types.json#/$defs/CheckRule" },
        },
        components: {
          CustomCard: {
            type: "object",
            properties: {
              component: { const: "CustomCard" },
              rule: { $ref: "#/$defs/RuleAlias" },
            },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "cat_component_prop_checkrule_alias_ref",
      parityLog,
    );

    // Narrowing cut 2: Child/ChildList/ComponentId under anyOf/oneOf/allOf/not/if/then/else is a registration error.
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/childlist-under-anyof/v1",
        protocolVersion: "1.0",
        components: {
          ListBox: {
            type: "object",
            properties: {
              component: { const: "ListBox" },
              fallback: { $ref: "common_types.json#/$defs/Child" },
              sections: {
                anyOf: [
                  {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        children: { $ref: "common_types.json#/$defs/ChildList" },
                      },
                      required: ["children"],
                      additionalProperties: false,
                    },
                  },
                  { type: "null" },
                ],
              },
            },
            required: ["component", "fallback"],
          },
        },
      }),
      "schema_invalid",
      "cat_childlist_under_anyof_rejected",
      parityLog,
    );
    for (const [label, propSchema] of [
      ["cat_child_under_oneof", { oneOf: [{ $ref: "common_types.json#/$defs/Child" }, { type: "null" }] }],
      ["cat_child_under_prop_allof", { allOf: [{ $ref: "common_types.json#/$defs/Child" }] }],
      ["cat_componentid_under_not", { not: { $ref: "common_types.json#/$defs/ComponentId" } }],
      [
        "cat_childlist_under_if_then",
        {
          if: { type: "array" },
          then: { $ref: "common_types.json#/$defs/ChildList" },
        },
      ],
    ] as const) {
      assertHasErrorCode(
        registerCatalog({
          catalogId: `test/${label}/v1`,
          protocolVersion: "1.0",
          components: {
            Bad: {
              type: "object",
              properties: {
                component: { const: "Bad" },
                slot: propSchema as unknown as JsonSchema,
              },
              required: ["component"],
            },
          },
        }),
        "schema_invalid",
        label,
        parityLog,
      );
    }

    // A local `$defs` reference is one RFC 6901 token: the registration guards follow the
    // decoded key like the validator does, and an unescaped `/` names no key.
    for (const [label, defKey, ref, propSchemaPtr] of [
      ["cat_escaped_def_child_under_anyof", "opt/child", "#/$defs/opt~1child", "anyOf/0/$ref"],
      ["cat_escaped_def_checkrule_alias", "rule/alias", "#/$defs/rule~1alias", "properties/r/$ref"],
      ["cat_unescaped_slash_def_ref", "opt/child", "#/$defs/opt/child", "$ref"],
    ] as const) {
      assertHasErrorCode(
        registerCatalog({
          catalogId: `test/${label}/v1`,
          protocolVersion: "1.0",
          $defs: {
            [defKey]: defKey === "rule/alias"
              ? { type: "object", properties: { r: { $ref: "common_types.json#/$defs/CheckRule" } } }
              : { anyOf: [{ $ref: "common_types.json#/$defs/Child" }, { type: "null" }] },
          },
          components: {
            Bad: {
              type: "object",
              properties: { component: { const: "Bad" }, slot: { $ref: ref } },
              required: ["component"],
            },
          },
        }),
        "schema_invalid",
        label,
        parityLog,
        `/components/Bad/properties/slot/${propSchemaPtr}`,
      );
    }

    // A component-local `$defs` entry resolves in the guards with the validator's root scope.
    for (const [label, def, propSchemaPtr] of [
      ["cat_component_def_child_under_anyof", { anyOf: [{ $ref: "common_types.json#/$defs/Child" }, { type: "null" }] }, "anyOf/0/$ref"],
      ["cat_component_def_childlist_under_oneof", { oneOf: [{ $ref: "common_types.json#/$defs/ChildList" }, { type: "null" }] }, "oneOf/0/$ref"],
      ["cat_component_def_componentid_under_prop_allof", { type: "object", properties: { x: { allOf: [{ $ref: "common_types.json#/$defs/ComponentId" }] } } }, "properties/x/allOf/0/$ref"],
      ["cat_component_def_nested_checkrule", { type: "object", properties: { r: { $ref: "common_types.json#/$defs/CheckRule" } } }, "properties/r/$ref"],
    ] as const) {
      assertHasErrorCode(
        registerCatalog({
          catalogId: `test/${label}/v1`,
          protocolVersion: "1.0",
          components: {
            Bad: {
              type: "object",
              $defs: { "demo/slot": def as unknown as JsonSchema },
              properties: { component: { const: "Bad" }, slot: { $ref: "#/$defs/demo~1slot" } },
              required: ["component"],
            },
          },
        }),
        "schema_invalid",
        label,
        parityLog,
        `/components/Bad/properties/slot/${propSchemaPtr}`,
      );
    }

    // A component-local `$defs` entry must not redefine a common type that topology and the
    // renderer resolve by name.
    for (const [label, defName, slot] of [
      ["cat_component_def_reserved_child", "Child", { anyOf: [{ $ref: "#/$defs/Child" }, { type: "null" }] }],
      ["cat_component_def_reserved_childlist", "ChildList", { anyOf: [{ $ref: "#/$defs/ChildList" }, { type: "null" }] }],
      ["cat_component_def_reserved_componentid", "ComponentId", { anyOf: [{ $ref: "#/$defs/ComponentId" }, { type: "null" }] }],
      ["cat_component_def_reserved_checkrule", "CheckRule", { $ref: "#/$defs/CheckRule" }],
    ] as const) {
      assertHasErrorCode(
        registerCatalog({
          catalogId: `test/${label}/v1`,
          protocolVersion: "1.0",
          components: {
            Bad: {
              type: "object",
              $defs: { [defName]: { type: "string" } },
              properties: { component: { const: "Bad" }, slot: slot as unknown as JsonSchema },
              required: ["component"],
            },
          },
        }),
        "schema_invalid",
        label,
        parityLog,
        `/components/Bad/$defs/${defName}`,
      );
    }

    // Supported keywords `minimum`, `maximum`, and `format` MUST be actively enforced at runtime.
    const strictKeywordsReg = registerCatalog({
      catalogId: "test/strict-keywords/v1",
      protocolVersion: "1.0",
      components: {
        Gauge: {
          type: "object",
          properties: {
            component: { const: "Gauge" },
            score: { type: "number", minimum: 0, maximum: 100 },
            step: { type: "number", multipleOf: 1 },
            tri: { type: "number", multipleOf: 3 },
            link: { type: "string", format: "uri" },
            day: { type: "string", format: "date" },
            at: { type: "string", format: "date-time" },
            contact: { type: "string", format: "email" },
          },
          required: ["component", "score"],
        },
      },
    });
    assert(strictKeywordsReg.ok, `strict-keywords catalog failed registration: ${JSON.stringify(strictKeywordsReg)}`);
    const strictCats = new Map<string, RegisteredCatalog>([
      [strictKeywordsReg.catalog.catalogId, strictKeywordsReg.catalog],
    ]);
    const strictOpts = {
      defaultCatalogId: strictKeywordsReg.catalog.catalogId,
      catalogs: strictCats,
      presentation: "card" as const,
      checkText: () => ({ ok: true as const }),
    };

    const okGauge = admitModelSubmission(
      {
        components: [
          {
            id: "root",
            component: "Gauge",
            score: 42,
            link: "https://example.com/report",
            day: "2026-12-10",
            at: "2026-12-10T15:00:00Z",
            contact: "ops@example.com",
          },
        ],
      },
      strictOpts,
    );
    assert(okGauge.ok, `In-range Gauge should pass: ${JSON.stringify(okGauge)}`);

    assertHasErrorCode(
      admitModelSubmission({ components: [{ id: "root", component: "Gauge", score: -1 }] }, strictOpts),
      "schema_invalid",
      "kw_minimum_enforced",
      parityLog,
      "/components/0/score",
    );
    assertHasErrorCode(
      admitModelSubmission({ components: [{ id: "root", component: "Gauge", score: 101 }] }, strictOpts),
      "schema_invalid",
      "kw_maximum_enforced",
      parityLog,
      "/components/0/score",
    );
    assertHasErrorCode(
      admitModelSubmission({ components: [{ id: "root", component: "Gauge", score: 50, link: "not-a-uri" }] }, strictOpts),
      "schema_invalid",
      "kw_format_uri_enforced",
      parityLog,
      "/components/0/link",
    );
    assertHasErrorCode(
      admitModelSubmission({ components: [{ id: "root", component: "Gauge", score: 50, day: "2026-02-30" }] }, strictOpts),
      "schema_invalid",
      "kw_format_date_enforced",
      parityLog,
      "/components/0/day",
    );
    assertHasErrorCode(
      admitModelSubmission({ components: [{ id: "root", component: "Gauge", score: 50, at: "2026-12-10" }] }, strictOpts),
      "schema_invalid",
      "kw_format_datetime_enforced",
      parityLog,
      "/components/0/at",
    );
    assertHasErrorCode(
      admitModelSubmission({ components: [{ id: "root", component: "Gauge", score: 50, contact: "bad-email" }] }, strictOpts),
      "schema_invalid",
      "kw_format_email_enforced",
      parityLog,
      "/components/0/contact",
    );

    // Schema assertions: non-integer multipleOf rejects at registration; integer multipleOf is exact;
    // format: uri enforces RFC 3986 including percent escapes.
    assertHasErrorCode(
      registerCatalog({
        catalogId: "test/non-integer-multipleof/v1",
        protocolVersion: "1.0",
        components: {
          Frac: {
            type: "object",
            properties: {
              component: { const: "Frac" },
              n: { type: "number", multipleOf: 0.5 },
            },
            required: ["component"],
          },
        },
      }),
      "schema_invalid",
      "kw_multipleOf_non_integer_rejected",
      parityLog,
    );
    assertHasErrorCode(
      admitModelSubmission(
        { components: [{ id: "root", component: "Gauge", score: 50, step: 0.0000000001 }] },
        strictOpts,
      ),
      "schema_invalid",
      "kw_multipleOf_exact_rejects_epsilon",
      parityLog,
      "/components/0/step",
    );
    assertHasErrorCode(
      admitModelSubmission(
        { components: [{ id: "root", component: "Gauge", score: 50, tri: 1e20 }] },
        strictOpts,
      ),
      "schema_invalid",
      "kw_multipleOf_exact_large_int",
      parityLog,
      "/components/0/tri",
    );
    const okMultiples = admitModelSubmission(
      { components: [{ id: "root", component: "Gauge", score: 50, step: 0, tri: -6 }] },
      strictOpts,
    );
    assert(okMultiples.ok, `Exact integer multiples should pass: ${JSON.stringify(okMultiples)}`);

    for (const [label, badUri] of [
      ["kw_format_uri_bad_pct_hex", "https://example.com/%zz"],
      ["kw_format_uri_truncated_pct", "https://example.com/%2"],
      ["kw_format_uri_bad_query_pct", "https://example.com/a?q=%2g"],
      ["kw_format_uri_bad_port", "https://example.com:abc/"],
      ["kw_format_uri_bad_ipv6", "https://[bad::ipv6::1]/"],
    ] as const) {
      assertHasErrorCode(
        admitModelSubmission({ components: [{ id: "root", component: "Gauge", score: 50, link: badUri }] }, strictOpts),
        "schema_invalid",
        label,
        parityLog,
        "/components/0/link",
      );
    }
    for (const goodUri of [
      "https://example.com/%20ok?q=1&b=%2F#f%201",
      "https://[::1]:8080/a",
      "https://[::ffff:192.0.2.128]/test",
      "https://[v1.foo]/",
      "https://[V1.foo]/",
      "mailto:user@example.com",
      "urn:isbn:0451450523",
    ]) {
      const okUri = admitModelSubmission(
        { components: [{ id: "root", component: "Gauge", score: 50, link: goodUri }] },
        strictOpts,
      );
      assert(okUri.ok, `Valid RFC 3986 URI "${goodUri}" should pass: ${JSON.stringify(okUri)}`);
    }

    // Topology: local $ref chain to Child + 6,000-node flat chain (no RangeError).
    const localChildCatReg = registerCatalog({
      catalogId: "test/local-child-ref/v1",
      protocolVersion: "1.0",
      $defs: {
        LocalChild: { $ref: "common_types.json#/$defs/Child" },
      },
      components: {
        Box: {
          type: "object",
          properties: {
            component: { const: "Box" },
            child: { $ref: "#/$defs/LocalChild" },
          },
          required: ["component"],
        },
        DirectBox: {
          type: "object",
          properties: {
            component: { const: "DirectBox" },
            child: { $ref: "common_types.json#/$defs/Child" },
          },
          required: ["component"],
        },
      },
    });
    assert(localChildCatReg.ok, `local-child-ref catalog failed: ${JSON.stringify(localChildCatReg)}`);
    const localChildCats = new Map<string, RegisteredCatalog>([
      [localChildCatReg.catalog.catalogId, localChildCatReg.catalog],
    ]);
    const localChildOpts = {
      defaultCatalogId: localChildCatReg.catalog.catalogId,
      catalogs: localChildCats,
      presentation: "card" as const,
      checkText: () => ({ ok: true as const }),
    };

    assertHasErrorCode(
      admitModelSubmission(
        { components: [{ id: "root", component: "Box", child: "root" }] },
        localChildOpts,
      ),
      "schema_invalid",
      "topo_indirect_child_self_ref",
      parityLog,
      "/components/0/child",
    );

    const chain6000: ComponentInstance[] = [];
    for (let i = 0; i < 6000; i += 1) {
      const id = i === 0 ? "root" : `n${i}`;
      chain6000.push(
        i < 5999
          ? { id, component: "DirectBox", child: `n${i + 1}` }
          : { id, component: "DirectBox" },
      );
    }
    const chain6000Res = admitModelSubmission({ components: chain6000 }, localChildOpts);
    assertHasErrorCode(chain6000Res, "schema_invalid", "topo_6000_node_chain_iterative", parityLog);
    assert(
      !chain6000Res.ok && chain6000Res.errors.some((e) => /depth/i.test(e.message)),
      `6,000-node direct Child chain must fail with a depth error, got ${JSON.stringify(chain6000Res)}`,
    );
  });

  await runCase("admission.registration.property_split_across_fragments_applies_every_fragment", () => {
    const child = { $ref: "common_types.json#/$defs/Child" };
    const splitReg = registerCatalog({
      catalogId: "test/split-props/v1",
      protocolVersion: "1.0",
      $defs: {
        "slot/name": { $ref: "common_types.json#/$defs/ComponentId" },
        Base: {
          type: "object",
          properties: {
            title: { type: "string", maxLength: 8 },
            slot: { $ref: "#/$defs/slot~1name" },
            value: { $ref: "common_types.json#/$defs/DataBinding" },
            rows: { type: "array", items: { type: "object", properties: { a: child } } },
          },
          required: ["title"],
        },
      },
      components: {
        Split: {
          $ref: "#/$defs/Base",
          allOf: [{
            type: "object",
            properties: {
              title: { pattern: "^[A-Z]" },
              rows: { type: "array", items: { type: "object", properties: { b: child } } },
            },
          }],
          properties: {
            component: { const: "Split" },
            title: { type: "string" },
            slot: { type: "string" },
            value: { type: "object" },
          },
          required: ["component"],
        },
        Leaf: { type: "object", properties: { component: { const: "Leaf" } }, required: ["component"] },
      },
    });
    assert(splitReg.ok, `split-props catalog failed: ${JSON.stringify(splitReg)}`);
    const splitOpts = {
      defaultCatalogId: splitReg.catalog.catalogId,
      catalogs: new Map<string, RegisteredCatalog>([[splitReg.catalog.catalogId, splitReg.catalog]]),
      presentation: "card" as const,
      profileEnabled: true,
      checkText: () => ({ ok: true as const }),
    };
    const leaves = ["s", "a", "b"].map((id) => ({ id, component: "Leaf" }));
    const split = (props: Record<string, unknown>) =>
      admitModelSubmission(JSON.parse(JSON.stringify({ components: [
        { id: "root", component: "Split", title: "Ok", slot: "s", rows: [{ a: "a", b: "b" }], ...props },
        ...leaves,
      ] })), splitOpts);

    const valid = split({});
    assert(valid.ok, `children reached through every fragment must be admitted: ${JSON.stringify(valid)}`);
    for (const [label, props, code, pointer] of [
      ["split_missing_first_fragment_required", { title: undefined }, "schema_invalid", "/components/0/title"],
      ["split_first_fragment_maxlength", { title: "Overlong title" }, "schema_invalid", "/components/0/title"],
      ["split_allof_fragment_pattern", { title: "ok" }, "schema_invalid", "/components/0/title"],
      ["split_escaped_def_child_dangling", { slot: "missing" }, "schema_invalid", "/components/0/slot"],
      ["split_first_fragment_nested_child_dangling", { rows: [{ a: "missing", b: "b" }] }, "schema_invalid", "/components/0/rows/0/a"],
      ["split_first_fragment_input_binding", { value: { "@path": "/other/x" } }, "input_path_outside_ui", "/components/0/value/@path"],
    ] as const) {
      assertHasErrorCode(split(props), code, label, parityLog, pointer);
    }

    // A fragment's authored `allOf` still yields a child edge when the component is reached through
    // an alias the registration guard does not walk.
    const ct = (name: string) => ({ $ref: `common_types.json#/$defs/${name}` });
    for (const [shape, slot, slotOk, slotMissing, pointer] of [
      ["single", { allOf: [ct("Child")] }, "s", "missing", "/components/0/slot"],
      ["list", { allOf: [ct("ChildList")] }, ["s"], ["missing"], "/components/0/slot/0"],
      ["component_id_array", { allOf: [{ type: "array", items: ct("ComponentId") }] }, ["s"], ["missing"], "/components/0/slot/0"],
      ["nested_row", { type: "array", items: { type: "object", properties: { a: { allOf: [ct("Child")] } } } }, [{ a: "s" }], [{ a: "missing" }], "/components/0/slot/0/a"],
    ] as const) {
      const mixin = { type: "object", properties: { slot } } as unknown as JsonSchema;
      for (const alias of ["catalog.json#/$defs/anyComponent", "catalog.json#/$defs/anyFunction", "#/functions/Mixin"]) {
        const label = `split_alias_allof_${shape}_${alias.slice(alias.lastIndexOf("/") + 1)}`;
        const aliasReg = registerCatalog({
          catalogId: "test/split-alias/v1",
          protocolVersion: "1.0",
          $defs: { anyComponent: mixin, anyFunction: mixin },
          functions: { Mixin: { ...mixin, returnType: "any" } },
          components: {
            Host: { $ref: alias, properties: { component: { const: "Host" } }, required: ["component"] },
            Leaf: { type: "object", properties: { component: { const: "Leaf" } }, required: ["component"] },
          },
        });
        assert(aliasReg.ok, `${label}: catalog failed: ${JSON.stringify(aliasReg)}`);
        const aliasCatalogs = new Map<string, RegisteredCatalog>([[aliasReg.catalog.catalogId, aliasReg.catalog]]);
        const components = (value: unknown) => [{ id: "root", component: "Host", slot: value }, { id: "s", component: "Leaf" }];
        const admit = (value: unknown) => admitModelSubmission({ components: components(value) }, {
          ...splitOpts,
          defaultCatalogId: aliasReg.catalog.catalogId,
          catalogs: aliasCatalogs,
        });
        const wire = (value: unknown) => validateA2uiMessages([
          { version: "1.0", createSurface: { surfaceId: "s1", catalogId: aliasReg.catalog.catalogId } },
          { version: "1.0", updateComponents: { surfaceId: "s1", components: components(value) } },
        ], aliasCatalogs);
        const admitted = admit(slotOk);
        assert(admitted.ok, `${label}: existing child must be admitted: ${JSON.stringify(admitted)}`);
        assertHasErrorCode(admit(slotMissing), "schema_invalid", `${label}_admission`, parityLog, pointer);
        assertHasErrorCode(wire(slotMissing), "schema_invalid", `${label}_wire`, parityLog, pointer);
      }
    }

    // Profile predicates classify the conjunction of a split prop: an untyped fragment
    // (`minLength` here) keeps the shape another fragment declares; a typed one must have it too.
    const DB = { $ref: "common_types.json#/$defs/DataBinding" };
    const VW = {
      type: "object",
      properties: { filter: { type: "string" }, in: { type: "array", items: { type: "string" } } },
      required: ["filter", "in"],
      additionalProperties: false,
    };
    const profileSplit = (prop: string, own: JsonSchema, hostBound: boolean, textFormat: boolean, frag: JsonSchema = { minLength: 1 }) =>
      registerCatalog({
        catalogId: "test/split-profile/v1",
        protocolVersion: "1.0",
        $defs: {
          Flag: { type: "boolean" },
          Tone: { type: "string", enum: ["a", "b"] },
          Ids: { type: "array", items: { type: "string" } },
          Label: { type: "string" },
          VW: VW as unknown as JsonSchema,
        },
        components: {
          C: {
            type: "object",
            ...(hostBound ? { additionalProperties: false } : {}),
            metadata: { extensions: { com_aimpact_genui: {
              ...(hostBound ? { hostBound: true, dataProp: "data", evidence: ["/a"], citable: true } : {}),
              ...(textFormat ? { textFormat: { [prop]: "markdown-subset" } } : {}),
            } } },
            allOf: [{ properties: { [prop]: frag } }],
            properties: { component: { const: "C" }, ...(hostBound && prop !== "data" ? { data: DB } : {}), [prop]: own },
            required: hostBound ? ["component", "data"] : ["component"],
          },
        },
      });
    for (const [label, prop, own, hostBound, textFormat] of [
      ["split_string_markdown", "body", { type: "string" }, false, true],
      ["split_dynamic_string_markdown", "body", { $ref: "common_types.json#/$defs/DynamicString" }, false, true],
      ["split_host_bound_markdown", "body", { type: "string" }, true, true],
      ["split_host_bound_required_data_binding", "data", DB, true, false],
      ["split_host_bound_visible_when", "visibleWhen", VW, true, false],
      ["split_host_bound_aux_boolean", "flag", { type: "boolean" }, true, false],
      ["split_host_bound_aux_string_enum", "tone", { type: "string", enum: ["a", "b"] }, true, false],
      ["split_host_bound_aux_identifier_array", "ids", { type: "array", items: { type: "string" } }, true, false],
      ["split_host_bound_aux_plain_string", "label", { type: "string" }, true, false],
    ] as const) {
      const reg = profileSplit(prop, own as unknown as JsonSchema, hostBound, textFormat);
      assert(reg.ok, `${label}: split prop must register: ${JSON.stringify(reg)}`);
    }
    assertHasErrorCode(
      profileSplit("body", { type: "string" }, false, true, { enum: ["a"] }),
      "registration_declaration",
      "split_markdown_enum_fragment",
      parityLog,
      "/components/C/metadata/extensions/com_aimpact_genui/textFormat/body",
    );
    // A shape predicate reads a `$ref` target, so the siblings of that `$ref` are checked too:
    // an authored `allOf` and a numeric or function schema stay rejected on a Host-bound prop.
    const ref = (name: string) => ({ $ref: `#/$defs/${name}` });
    const extraAllOf = { allOf: [{ maxLength: 20 }] };
    for (const [label, prop, own, code] of [
      ["split_host_bound_allof_boolean", "flag", { ...ref("Flag"), ...extraAllOf }, "registration_prop_type"],
      ["split_host_bound_allof_string_enum", "tone", { ...ref("Tone"), ...extraAllOf }, "registration_prop_type"],
      ["split_host_bound_allof_identifier_array", "ids", { ...ref("Ids"), ...extraAllOf }, "registration_prop_type"],
      ["split_host_bound_allof_plain_string", "label", { ...ref("Label"), ...extraAllOf }, "registration_prop_type"],
      ["split_host_bound_allof_visible_when", "visibleWhen", { ...ref("VW"), ...extraAllOf }, "registration_prop_type"],
      ["split_host_bound_allof_data_binding", "data", { ...DB, ...extraAllOf }, "registration_data_prop"],
      ["split_host_bound_ref_sibling_number", "label", { ...ref("Label"), type: "number" }, "registration_numeric_prop"],
      ["split_host_bound_ref_sibling_integer", "label", { ...ref("Label"), type: "integer" }, "registration_numeric_prop"],
      ["split_host_bound_ref_sibling_numeric_enum", "label", { ...ref("Label"), enum: [1] }, "registration_numeric_prop"],
      ["split_host_bound_ref_sibling_numeric_const", "label", { ...ref("Label"), const: 1 }, "registration_numeric_prop"],
      ["split_host_bound_ref_sibling_call", "label", { ...ref("Label"), properties: { "@call": { type: "string" } } }, "registration_numeric_prop"],
    ] as const) {
      assertHasErrorCode(
        profileSplit(prop, own as unknown as JsonSchema, true, false),
        code,
        label,
        parityLog,
        `/components/C/properties/${prop}`,
      );
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Binding & Writer checks on BOTH create AND edit (ported from S0 Gate 2 + #5 acceptance)
  // ---------------------------------------------------------------------------
  await runCase("admission.profile.create_and_edit_reject_every_d3_violation", () => {
    function makeOptions(extra: Partial<Parameters<typeof admitModelSubmission>[1]> = {}) {
      return {
        defaultCatalogId: "aimpact-inc/gen-ui/standard/v1",
        catalogs,
        snapshotValidators,
        presentation: "card" as const,
        profileEnabled: true,
        resolver,
        trustedSources,
        checkText: defaultCheckText,
        ...extra,
      };
    }

    // Profile on without checkText fails closed.
    const missingCheckText = admitModelSubmission(
      { components: [{ id: "root", component: "Text", text: "Hello" }] },
      { ...makeOptions(), checkText: undefined },
    );
    assertHasErrorCode(missingCheckText, "schema_invalid", "d35_missing_checkText", parityLog);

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
          "@accessibility": { hidden: false },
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

    const created = admitModelSubmission(validCardSubmission, makeOptions());
    assert(created.ok, `Valid card create failed: ${JSON.stringify(created)}`);
    assertEqual(created.bindings.size, 1, "one binding admitted");
    assertEqual(created.bindings.get("kpi_main")?.componentType, "KpiStrip", "admitting componentType recorded");

    const priorState: PriorSurfaceState = {
      components: created.components,
      bindings: created.bindings,
      hostBoundIdentities: created.hostBoundByComponentId,
      retiredHostBoundIds: new Set<string>(),
    };

    const violations: readonly {
      readonly label: string;
      readonly code: string;
      readonly presentation?: "card" | "report";
      readonly makePayload: (isUpdate: boolean) => unknown;
    }[] = [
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
        label: "binding_name_over_64_chars",
        code: "binding_path",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": `/bindings/${"a".repeat(65)}` },
            },
          ],
          bindings: { ["a".repeat(65)]: { ref: "kpi-v1" } },
        }),
      },
      {
        label: "resolver_rejected_binding",
        code: "binding_unavailable",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_missing" },
            },
          ],
          bindings: { kpi_missing: { ref: "missing" } },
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
        label: "invalid_snapshot_payload",
        code: "snapshot_invalid",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/bad_snap" },
            },
          ],
          bindings: { bad_snap: { ref: "bad-snapshot" } },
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
        label: "function_call_in_report_presentation",
        code: "binding_function",
        presentation: "report",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["t1"] },
            { id: "t1", component: "Text", text: { "@call": "formatString", args: { value: "hi" } } },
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
        label: "banned_word_in_nested_tab_title",
        code: "text_rejected",
        makePayload: () => ({
          components: [
            {
              id: "root",
              component: "Tabs",
              tabs: [{ id: "tab1", title: "Risk-free profit tab", child: "t1" }],
            },
            { id: "t1", component: "Text", text: "Safe body" },
          ],
          bindings: {},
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
        label: "input_binding_into_status_subtree",
        code: "data_model_write",
        makePayload: () => ({
          components: [
            { id: "root", component: "Column", children: ["p1"] },
            {
              id: "p1",
              component: "ChoicePicker",
              label: "Bad picker",
              value: { "@path": "/status/kpi1" },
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
        label: "unsupported_number_in_card_title_net_profit_9999",
        code: "text_rejected",
        makePayload: (upd) => ({
          components: [
            { id: "root", component: "Column", children: [upd ? "kpi2" : "kpi1"] },
            {
              id: upd ? "kpi2" : "kpi1",
              component: "KpiStrip",
              "@catalogId": "aimpact-inc/fin-ui/v1",
              snapshot: { "@path": "/bindings/kpi_new" },
              title: "net profit 9,999",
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
      const pres = v.presentation ?? "card";
      // Test on CREATE
      const createRes = admitModelSubmission(v.makePayload(false), makeOptions({ presentation: pres }));
      assertHasErrorCode(createRes, v.code, `create:${v.label}`, parityLog);

      // Test on EDIT (with prior committed surface)
      const editRes = admitModelSubmission(
        v.makePayload(true),
        makeOptions({ presentation: pres, prior: priorState }),
      );
      assertHasErrorCode(editRes, v.code, `edit:${v.label}`, parityLog);
    }

    // D3.5 acceptance negative: filter-hidden text branch MUST reach checkText even when accepted.
    seenTextChecks.length = 0;
    const hiddenBranchOk = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["flt", "vis_t", "hid_t"] },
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
            id: "vis_t",
            component: "Text",
            text: "Annual summary",
            visibleWhen: { filter: "period", in: ["annual"] },
          },
          {
            id: "hid_t",
            component: "Text",
            text: "Quarterly hidden summary",
            visibleWhen: { filter: "period", in: ["quarterly"] },
          },
        ],
        bindings: {},
      },
      makeOptions(),
    );
    assert(hiddenBranchOk.ok, `Valid hidden branch create failed: ${JSON.stringify(hiddenBranchOk)}`);
    assert(
      seenTextChecks.some((c) => c.pointer === "/components/3/text" && c.text === "Quarterly hidden summary"),
      `Filter-hidden text branch must reach checkText; saw ${JSON.stringify(seenTextChecks)}`,
    );

    // D3.3 & D3.7: existing bindings kept without re-resolving across Turns; identity immutable.
    const callsBefore = resolverCalls;
    const editAddBazi = admitModelSubmission(
      {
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
      makeOptions({ prior: priorState }),
    );
    assert(editAddBazi.ok, `Valid edit adding bazi1 failed: ${JSON.stringify(editAddBazi)}`);
    assertEqual(resolverCalls - callsBefore, 1, "existing kpi_main binding must NOT be re-resolved across turns");

    // Host-bound own text checked against own binding in BOTH card and report presentations.
    const reportBadTitle = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["kpi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_main" },
            title: "net profit 9,999",
          },
        ],
        bindings: { kpi_main: { ref: "kpi-v1" } },
      },
      makeOptions({ presentation: "report" }),
    );
    assertHasErrorCode(reportBadTitle, "text_rejected", "d35_report_own_binding_bad_title", parityLog);

    const priorAfterAdd: PriorSurfaceState = {
      components: editAddBazi.components,
      bindings: editAddBazi.bindings,
      hostBoundIdentities: editAddBazi.hostBoundByComponentId,
      retiredHostBoundIds: new Set<string>(),
    };

    // Re-submitting an existing binding key is rejected (identity_immutable).
    const resubmitBinding = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["kpi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_main" },
          },
        ],
        bindings: { kpi_main: { ref: "kpi-v1" } },
      },
      makeOptions({ prior: priorAfterAdd }),
    );
    assertHasErrorCode(resubmitBinding, "identity_immutable", "d37_resubmit_existing_binding", parityLog);

    // Mutating kpi1's component type is rejected (identity_immutable).
    const mutateType = admitModelSubmission(
      {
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
      makeOptions({ prior: priorAfterAdd }),
    );
    assertHasErrorCode(mutateType, "identity_immutable", "d37_mutate_type", parityLog);

    // Mutating kpi1's binding name is rejected (identity_immutable).
    const mutateBindingName = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["kpi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_other" },
          },
        ],
        bindings: { kpi_other: { ref: "kpi-v1" } },
      },
      makeOptions({ prior: priorAfterAdd }),
    );
    assertHasErrorCode(mutateBindingName, "identity_immutable", "d37_mutate_binding_name", parityLog);

    // Reusing a retired Host-bound component id is rejected (identity_immutable).
    const priorWithRetired: PriorSurfaceState = {
      components: created.components,
      bindings: created.bindings,
      hostBoundIdentities: created.hostBoundByComponentId,
      retiredHostBoundIds: new Set<string>(["bazi1"]),
    };
    const reuseDeletedId = admitModelSubmission(
      {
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
      makeOptions({ prior: priorWithRetired }),
    );
    assertHasErrorCode(reuseDeletedId, "identity_immutable", "d37_reuse_deleted_id", parityLog);

    // D3.3: a component type change on a prior unowned binding re-admits through the new validator (fails closed!).
    const priorUnownedBinding: PriorSurfaceState = {
      components: [] as ComponentInstance[],
      bindings: new Map<string, AdmittedBindingRecord>([
        [
          "kpi_only",
          {
            bindingName: "kpi_only",
            componentType: "KpiStrip",
            catalogId: "aimpact-inc/fin-ui/v1",
            sourceId: "mcp:findata-verified",
            snapshotRoot: SAMPLE_KPI_SNAPSHOT,
            digest: "fnv1a64:0",
          },
        ],
      ]),
      hostBoundIdentities: new Map<string, HostBoundIdentity>(),
      retiredHostBoundIds: new Set<string>(),
    };
    const typeChangeReAdmitFail = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["bazi_new"] },
          {
            id: "bazi_new",
            component: "PaipanGrid",
            "@catalogId": "astrozi-ai/bazi-ui/v1",
            selection: { "@path": "/bindings/kpi_only" },
          },
        ],
        bindings: {},
      },
      makeOptions({ prior: priorUnownedBinding }),
    );
    assertHasErrorCode(typeChangeReAdmitFail, "snapshot_invalid", "d33_type_change_readmit_fails_closed", parityLog);

    // D3.4 policy opt-in: `@metadata.extensions` allowed when explicitly installed in policy.
    const policyAllowMeta = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Text", text: "Hello", "@metadata": { extensions: { vendor_ok: 1 } } },
        ],
        bindings: {},
      },
      makeOptions({ policy: { allowedMembers: new Set(["@metadata.extensions"]) } }),
    );
    assert(policyAllowMeta.ok, `Policy-allowed @metadata.extensions should pass: ${JSON.stringify(policyAllowMeta)}`);

    // Binding row validation (used and unused rows validated before invoking any resolver).
    let resolverCallsOnNullRow = 0;
    const nullBindingRowRes = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["kpi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/test" },
          },
        ],
        bindings: { test: null as unknown as Record<string, unknown> },
      },
      makeOptions({
        resolver: (entry) => {
          resolverCallsOnNullRow += 1;
          const ref = (entry as { ref: string }).ref;
          return { ok: false, reason: `unexpected resolver call for ${ref}` };
        },
      }),
    );
    assertHasErrorCode(
      nullBindingRowRes,
      "binding_shape",
      "binding_row_null_before_resolver",
      parityLog,
      "/bindings/test",
    );
    assert(resolverCallsOnNullRow === 0, `resolver must not be called on null binding row (called ${resolverCallsOnNullRow}x)`);

    const unusedBadShapeRes = admitModelSubmission(
      {
        components: [{ id: "root", component: "Text", text: "Safe" }],
        bindings: { unused: "not-an-object" as unknown as Record<string, unknown> },
      },
      makeOptions(),
    );
    assertHasErrorCode(
      unusedBadShapeRes,
      "binding_shape",
      "binding_unused_row_non_object",
      parityLog,
      "/bindings/unused",
    );

    const unusedBadKeyRes = admitModelSubmission(
      {
        components: [{ id: "root", component: "Text", text: "Safe" }],
        bindings: { "bad/key": { ref: "kpi-v1" } },
      },
      makeOptions(),
    );
    assertHasErrorCode(
      unusedBadKeyRes,
      "binding_path",
      "binding_unused_row_bad_name",
      parityLog,
      "/bindings/bad~1key",
    );

    let resolverCallsWithStrayBadRow = 0;
    const mixedBadUnusedRowRes = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["kpi1"] },
          {
            id: "kpi1",
            component: "KpiStrip",
            "@catalogId": "aimpact-inc/fin-ui/v1",
            snapshot: { "@path": "/bindings/kpi_new" },
          },
        ],
        bindings: {
          kpi_new: { ref: "kpi-v1" },
          stray: 123 as unknown as Record<string, unknown>,
        },
      },
      makeOptions({
        resolver: () => {
          resolverCallsWithStrayBadRow += 1;
          return { ok: true, sourceId: "mcp:findata-verified", snapshotRoot: SAMPLE_KPI_SNAPSHOT };
        },
      }),
    );
    assertHasErrorCode(
      mixedBadUnusedRowRes,
      "binding_shape",
      "binding_stray_bad_row_blocks_resolver",
      parityLog,
      "/bindings/stray",
    );
    assert(
      resolverCallsWithStrayBadRow === 0,
      `resolver must not run when any submitted binding row is malformed (called ${resolverCallsWithStrayBadRow}x)`,
    );

    // D3.5 nested-array text discovery (Table.rows[][].valueText) and union-branch text (anyOf string|null).
    const tableAndUnionCatReg = registerCatalog({
      catalogId: "test/table-and-union/v1",
      protocolVersion: "1.0",
      components: {
        Column: {
          type: "object",
          properties: {
            component: { const: "Column" },
            children: { $ref: "common_types.json#/$defs/ChildList" },
          },
          required: ["component", "children"],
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
        NoteBox: {
          type: "object",
          properties: {
            component: { const: "NoteBox" },
            caption: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
          required: ["component"],
        },
      },
    });
    assert(tableAndUnionCatReg.ok, `table-and-union catalog failed: ${JSON.stringify(tableAndUnionCatReg)}`);
    const tableAndUnionCats = new Map<string, RegisteredCatalog>([
      [tableAndUnionCatReg.catalog.catalogId, tableAndUnionCatReg.catalog],
    ]);
    const tableAndUnionOpts = {
      defaultCatalogId: tableAndUnionCatReg.catalog.catalogId,
      catalogs: tableAndUnionCats,
      presentation: "card" as const,
      checkText: (input: { text: string }) =>
        input.text.toLowerCase().includes("guaranteed") || input.text.includes("BLOCK")
          ? { ok: false as const, reason: "blocked" }
          : { ok: true as const },
    };

    const tableCellBannedRes = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["tbl"] },
          {
            id: "tbl",
            component: "Table",
            columns: [{ label: "Metric" }],
            rows: [[{ valueText: "guaranteed return" }]],
          },
        ],
        bindings: {},
      },
      tableAndUnionOpts,
    );
    assertHasErrorCode(
      tableCellBannedRes,
      "text_rejected",
      "d35_table_nested_cell_text_rejected",
      parityLog,
      "/components/1/rows/0/0/valueText",
    );

    const tableCellNotStringRes = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["tbl"] },
          {
            id: "tbl",
            component: "Table",
            columns: [{ label: "Metric" }],
            rows: [[{ valueText: { "@path": "/ui/val" } }]],
          },
        ],
        bindings: {},
      },
      tableAndUnionOpts,
    );
    assertHasErrorCode(
      tableCellNotStringRes,
      "text_not_string",
      "d35_table_nested_cell_not_string",
      parityLog,
      "/components/1/rows/0/0/valueText",
    );

    const unionRejected = admitModelSubmission(
      { components: [{ id: "root", component: "NoteBox", caption: "BLOCK" }] },
      tableAndUnionOpts,
    );
    assertHasErrorCode(
      unionRejected,
      "text_rejected",
      "d35_anyof_string_or_null_rejects_blocked",
      parityLog,
      "/components/0/caption",
    );
    const unionNullOk = admitModelSubmission(
      { components: [{ id: "root", component: "NoteBox", caption: null }] },
      tableAndUnionOpts,
    );
    assert(unionNullOk.ok, `anyOf string|null with null caption should pass: ${JSON.stringify(unionNullOk)}`);

    // Model-writable strings under enum, const, custom options object, and string arrays must all reach checkText.
    const modelTextReg = registerCatalog({
      catalogId: "test/model-text-coverage/v1",
      protocolVersion: "1.0",
      components: {
        CustomCard: {
          type: "object",
          properties: {
            component: { const: "CustomCard" },
            title: { type: "string", enum: ["BLOCK", "SAFE"] },
            badge: { const: "BLOCK" },
            options: {
              type: "object",
              properties: { value: { type: "string" } },
              additionalProperties: false,
            },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["component"],
        },
      },
    });
    assert(modelTextReg.ok, `model-text-coverage catalog failed: ${JSON.stringify(modelTextReg)}`);
    const modelTextCats = new Map<string, RegisteredCatalog>([
      [modelTextReg.catalog.catalogId, modelTextReg.catalog],
    ]);
    const modelTextOpts = {
      defaultCatalogId: modelTextReg.catalog.catalogId,
      catalogs: modelTextCats,
      presentation: "card" as const,
      checkText: (input: { text: string }) =>
        input.text.includes("BLOCK") ? { ok: false as const, reason: "blocked" } : { ok: true as const },
    };
    assertHasErrorCode(
      admitModelSubmission(
        { components: [{ id: "root", component: "CustomCard", options: { value: "BLOCK" } }] },
        modelTextOpts,
      ),
      "text_rejected",
      "d35_custom_options_object_value_checked",
      parityLog,
      "/components/0/options/value",
    );
    assertHasErrorCode(
      admitModelSubmission(
        { components: [{ id: "root", component: "CustomCard", title: "BLOCK" }] },
        modelTextOpts,
      ),
      "text_rejected",
      "d35_enum_string_title_checked",
      parityLog,
      "/components/0/title",
    );
    assertHasErrorCode(
      admitModelSubmission(
        { components: [{ id: "root", component: "CustomCard", badge: "BLOCK" }] },
        modelTextOpts,
      ),
      "text_rejected",
      "d35_const_string_badge_checked",
      parityLog,
      "/components/0/badge",
    );
    assertHasErrorCode(
      admitModelSubmission(
        { components: [{ id: "root", component: "CustomCard", tags: ["SAFE", "BLOCK"] }] },
        modelTextOpts,
      ),
      "text_rejected",
      "d35_string_array_member_checked",
      parityLog,
      "/components/0/tags/1",
    );

    // Nested ChildList template paths (e.g. sections[].children) must enforce renderer reserved segments.
    const nestedTemplateCatReg = registerCatalog({
      catalogId: "test/nested-template-path/v1",
      protocolVersion: "1.0",
      components: {
        Accordion: {
          type: "object",
          properties: {
            component: { const: "Accordion" },
            sections: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  children: { $ref: "common_types.json#/$defs/ChildList" },
                },
                required: ["children"],
                additionalProperties: false,
              },
            },
          },
          required: ["component", "sections"],
        },
        ItemText: {
          type: "object",
          properties: {
            component: { const: "ItemText" },
            text: { type: "string" },
          },
          required: ["component", "text"],
        },
      },
    });
    assert(nestedTemplateCatReg.ok, `nested-template catalog failed: ${JSON.stringify(nestedTemplateCatReg)}`);
    const nestedTemplateCats = new Map<string, RegisteredCatalog>([
      [nestedTemplateCatReg.catalog.catalogId, nestedTemplateCatReg.catalog],
    ]);
    assertHasErrorCode(
      admitModelSubmission(
        {
          components: [
            {
              id: "root",
              component: "Accordion",
              sections: [{ children: { componentId: "row", path: "/constructor" } }],
            },
            { id: "row", component: "ItemText", text: "Safe" },
          ],
        },
        {
          defaultCatalogId: nestedTemplateCatReg.catalog.catalogId,
          catalogs: nestedTemplateCats,
          presentation: "card",
          checkText: () => ({ ok: true }),
        },
      ),
      "schema_invalid",
      "nested_childlist_template_reserved_path",
      parityLog,
      "/components/0/sections/0/children/path",
    );

    // Narrowing cut 4: $ref nodes contribute no literal-string fallback (ChildList/Child IDs are never prose).
    const seenCoreChildText: string[] = [];
    const childIdsNotProse = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["card2"] },
          { id: "card2", component: "Card", child: "item2" },
          { id: "item2", component: "Narrative", text: "Some prose" },
        ],
        bindings: {},
      },
      makeOptions({
        presentation: "report",
        checkText: (input) => {
          seenCoreChildText.push(`${input.pointer}=${input.text}`);
          return /\d/.test(input.text)
            ? { ok: false, reason: `unexpected digit in ${input.pointer}: ${input.text}` }
            : { ok: true };
        },
      }),
    );
    assert(childIdsNotProse.ok, `Structural Child/ChildList IDs with digits must not reach checkText: ${JSON.stringify(childIdsNotProse)}`);
    assert(
      seenCoreChildText.join(",") === "/components/2/text=Some prose",
      `Expected only /components/2/text=Some prose, got ${seenCoreChildText.join(",")}`,
    );
    parityLog.push("d35_ref_no_literal_fallback=>ok");
  });

  // ---------------------------------------------------------------------------
  // core/text: no RangeError on unmatched backtick runs or over-deep inline nesting
  // ---------------------------------------------------------------------------
  await runCase("core_text.deterministic_limits_and_no_spread_across_runtimes", () => {
    const unmatchedBackticks = "Prose " + "`".repeat(200000);
    const backticksRes = parseModelText(unmatchedBackticks, "markdown-subset");
    assert(backticksRes.ok, `unmatched backticks must stay literal text, got ${JSON.stringify(backticksRes)}`);
    assertEqual(backticksRes.plainText, unmatchedBackticks, "unmatched backticks plainText");
    parityLog.push(`core_text:unmatched_backticks=>ok:${backticksRes.plainText.length}`);

    const deepEmphasis = "*".repeat(24000) + "Prose" + "*".repeat(24000);
    const deepRes = parseModelText(deepEmphasis, "markdown-subset");
    assert(!deepRes.ok, "deep emphasis nesting must be rejected");
    assertEqual(deepRes.code, "text_markup", "deep emphasis rejection code");
    assertEqual(deepRes.offset, 23966, "deep emphasis rejection offset");
    parityLog.push(`core_text:deep_emphasis=>${deepRes.code}@${deepRes.offset}`);

    const depth16 = parseModelText("*".repeat(32) + "Prose" + "*".repeat(32), "markdown-subset");
    assert(depth16.ok, `depth-16 strong nesting must parse, got ${JSON.stringify(depth16)}`);
    assertEqual(depth16.plainText, "Prose", "depth-16 strong plainText");
    assertEqual(projectPlainText(depth16.document), "Prose", "projectPlainText parity");
    assertEqual(
      textFormatOf(
        { metadata: { extensions: { com_aimpact_genui: { textFormat: { text: "markdown-subset" } } } } },
        "text",
      ),
      "markdown-subset",
      "textFormatOf markdown-subset",
    );
    assertEqual(textFormatOf({}, "text"), "plain", "textFormatOf default plain");

    const depth17 = parseModelText("*".repeat(33) + "Prose" + "*".repeat(33), "markdown-subset");
    assert(!depth17.ok, "depth-17 nesting must be rejected");
    assertEqual(depth17.code, "text_markup", "depth-17 rejection code");
    assertEqual(depth17.offset, 0, "depth-17 rejection offset");
    parityLog.push(`core_text:depth_16_17=>ok|${depth17.code}@${depth17.offset}`);
  });

  await runCase("core_text.earlier_projected_html_wins_over_inline_depth", () => {
    const source = "<" + "*a ".repeat(17) + "x" + " a*".repeat(17) + ">";
    const parsed = parseModelText(source, "markdown-subset");
    assert(!parsed.ok, "projected raw HTML must be rejected");
    assertEqual(parsed.code, "text_markup", "projected raw HTML rejection code");
    assertEqual(parsed.offset, 0, "projected raw HTML rejection offset");
    assertEqual(parsed.message, "Raw HTML is outside the markdown subset and cannot be shown as literal text", "rejection reason");
    parityLog.push(`core_text:earlier_projected_html=>${parsed.code}@${parsed.offset}`);
  });

  // ---------------------------------------------------------------------------
  // 3. Markdown-subset parsing via gen_ui_core::text before checkText (text_markup)
  // ---------------------------------------------------------------------------
  await runCase("admission.profile.markdown_subset_parsed_before_checkText", () => {
    const mdCatalogReg = registerCatalog({
      catalogId: "test/markdown-host/v1",
      protocolVersion: "1.0",
      components: {
        Column: {
          type: "object",
          properties: {
            component: { const: "Column" },
            children: { $ref: "common_types.json#/$defs/ChildList" },
          },
          required: ["component", "children"],
        },
        RichNote: {
          type: "object",
          metadata: {
            extensions: {
              com_aimpact_genui: {
                textFormat: { text: "markdown-subset" },
              },
            },
          },
          properties: {
            component: { const: "RichNote" },
            title: { type: "string" },
            text: { $ref: "common_types.json#/$defs/DynamicString" },
          },
          required: ["component", "text"],
        },
        RichKpi: {
          type: "object",
          additionalProperties: false,
          metadata: {
            extensions: {
              com_aimpact_genui: {
                hostBound: true,
                dataProp: "snapshot",
                evidence: ["/items/*/value", "/items/*/change/value"],
                citable: true,
                asOf: "/asOf",
                textFormat: { summary: "markdown-subset" },
              },
            },
          },
          properties: {
            component: { const: "RichKpi" },
            snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
            title: { type: "string" },
            summary: { type: "string" },
          },
          required: ["component", "snapshot"],
        },
      },
    });
    assert(mdCatalogReg.ok, `markdown-host catalog failed registration: ${JSON.stringify(mdCatalogReg)}`);
    const mdCatalogs = new Map<string, RegisteredCatalog>([
      [mdCatalogReg.catalog.catalogId, mdCatalogReg.catalog],
    ]);
    const mdSnapshotValidators = new Map<string, SnapshotValidator>([
      [
        "test/markdown-host/v1#RichKpi",
        (raw) => {
          const res = validateKpiSnapshot(raw);
          return res.ok ? { ok: true } : { ok: false, error: res.error };
        },
      ],
    ]);

    const observed: { pointer: string; text: string; hasOwnBinding: boolean }[] = [];
    const mdCheckText: CheckTextHook = (input) => {
      observed.push({
        pointer: input.pointer,
        text: input.text,
        hasOwnBinding: input.ownBinding !== undefined,
      });
      const lower = input.text.toLowerCase();
      for (const banned of BANNED_TERMS) {
        if (lower.includes(banned)) {
          return { ok: false, reason: `Banned term "${banned}" in ${input.pointer}` };
        }
      }
      if (input.ownBinding && input.ownBinding.componentType === "RichKpi") {
        const bad = findUnsupportedKpiNumber(input.text, input.ownBinding.snapshotRoot as KpiSnapshot);
        if (bad !== null) {
          return { ok: false, reason: `Unsupported number "${bad}" in Host-bound text` };
        }
      }
      return { ok: true };
    };

    const makeMdOptions = (extra: Partial<Parameters<typeof admitModelSubmission>[1]> = {}) => ({
      defaultCatalogId: mdCatalogReg.catalog.catalogId,
      catalogs: mdCatalogs,
      snapshotValidators: mdSnapshotValidators,
      presentation: "card" as const,
      profileEnabled: true,
      resolver,
      trustedSources,
      checkText: mdCheckText,
      ...extra,
    });

    // Valid markdown passes: checkText receives plain-text projection for markdown-subset props
    // and raw strings unchanged for plain props (including plain HTML-like text and @accessibility).
    observed.length = 0;
    const okCreate = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["n1", "k1"] },
          {
            id: "n1",
            component: "RichNote",
            title: "Plain <b>title</b> & **stars**",
            text: "## Outlook\n\n- Revenue **grew** in *Q3*, a < b and `<b>` stays.\n- See [note](https://example.com)",
            "@accessibility": { label: "A11y <i>plain</i>" },
          },
          {
            id: "k1",
            component: "RichKpi",
            snapshot: { "@path": "/bindings/kpi_md" },
            title: "HK.0700 <b>125.5M</b>",
            summary: "HK.0700 Revenue **1**25.5M (*45.6%*)",
          },
        ],
        bindings: { kpi_md: { ref: "kpi-v1" } },
      },
      makeMdOptions(),
    );
    assert(okCreate.ok, `Valid markdown-subset submission should pass: ${JSON.stringify(okCreate)}`);
    const byPtr = new Map(observed.map((o) => [o.pointer, o]));
    assertEqual(
      byPtr.get("/components/1/title")?.text,
      "Plain <b>title</b> & **stars**",
      "plain prop passes raw text unchanged to checkText",
    );
    assertEqual(
      byPtr.get("/components/1/text")?.text,
      "Outlook\n\nRevenue grew in Q3, a < b and <b> stays.\nSee [note](https://example.com)",
      "markdown-subset prop passes plain-text projection to checkText",
    );
    assertEqual(
      byPtr.get("/components/1/@accessibility/label")?.text,
      "A11y <i>plain</i>",
      "accessibility text stays plain and raw",
    );
    assertEqual(
      byPtr.get("/components/2/title")?.text,
      "HK.0700 <b>125.5M</b>",
      "Host-bound plain prop stays raw",
    );
    assertEqual(
      byPtr.get("/components/2/summary")?.text,
      "HK.0700 Revenue 125.5M (45.6%)",
      "Host-bound markdown-subset prop passes plain-text projection with ownBinding",
    );
    assert(
      byPtr.get("/components/2/summary")?.hasOwnBinding === true,
      "Host-bound markdown-subset prop keeps ownBinding context",
    );
    parityLog.push("md:valid_projection_and_plain_unchanged=>ok");

    const mdPrior: PriorSurfaceState = {
      components: okCreate.components,
      bindings: okCreate.bindings,
      hostBoundIdentities: okCreate.hostBoundByComponentId,
      retiredHostBoundIds: new Set<string>(),
    };

    // Banned word split across emphasis/strong markup is caught via plain-text projection on create & edit.
    const bannedSplitPayload = {
      components: [
        { id: "root", component: "Column", children: ["n1"] },
        { id: "n1", component: "RichNote", text: "Promises a **guaran**teed *return*." },
      ],
      bindings: {},
    };
    assertHasErrorCode(
      admitModelSubmission(bannedSplitPayload, makeMdOptions()),
      "text_rejected",
      "create:md_banned_word_split_by_markup",
      parityLog,
      "/components/1/text",
    );
    assertHasErrorCode(
      admitModelSubmission(bannedSplitPayload, makeMdOptions({ prior: mdPrior })),
      "text_rejected",
      "edit:md_banned_word_split_by_markup",
      parityLog,
      "/components/1/text",
    );

    // Unchecked number in a markdown-subset prop (split by markup) is caught at the same pointer.
    const uncheckedNumberPayload = (isEdit: boolean) => ({
      components: [
        { id: "root", component: "Column", children: [isEdit ? "k2" : "k1"] },
        {
          id: isEdit ? "k2" : "k1",
          component: "RichKpi",
          snapshot: { "@path": "/bindings/kpi_num" },
          summary: "Net profit **9**,**999**",
        },
      ],
      bindings: { kpi_num: { ref: "kpi-v1" } },
    });
    assertHasErrorCode(
      admitModelSubmission(uncheckedNumberPayload(false), makeMdOptions()),
      "text_rejected",
      "create:md_unchecked_number_in_markdown",
      parityLog,
      "/components/1/summary",
    );
    assertHasErrorCode(
      admitModelSubmission(uncheckedNumberPayload(true), makeMdOptions({ prior: mdPrior })),
      "text_rejected",
      "edit:md_unchecked_number_in_markdown",
      parityLog,
      "/components/1/summary",
    );

    // Raw HTML, markup-obfuscated HTML, and list-item code fences reject with text_markup at the field's
    // pointer and never fall back to calling checkText on the raw string.
    const markupFailures: readonly [string, string][] = [
      ["raw_html", "Hello <b>world</b>"],
      ["obfuscated_html", "See <**br**>"],
      ["list_item_fence", "- ```\n  code\n  ```"],
    ];
    for (const [label, badText] of markupFailures) {
      const payload = {
        components: [
          { id: "root", component: "Column", children: ["n1"] },
          { id: "n1", component: "RichNote", title: "Plain <b>ok</b>", text: badText },
        ],
        bindings: {},
      };
      observed.length = 0;
      assertHasErrorCode(
        admitModelSubmission(payload, makeMdOptions()),
        "text_markup",
        `create:md_${label}`,
        parityLog,
        "/components/1/text",
      );
      assert(
        !observed.some((o) => o.pointer === "/components/1/text"),
        `create:md_${label} must not fall back to calling checkText on rejected markdown field`,
      );
      assert(
        observed.some((o) => o.pointer === "/components/1/title" && o.text === "Plain <b>ok</b>"),
        `create:md_${label} should still check sibling plain field unchanged`,
      );

      observed.length = 0;
      assertHasErrorCode(
        admitModelSubmission(payload, makeMdOptions({ prior: mdPrior })),
        "text_markup",
        `edit:md_${label}`,
        parityLog,
        "/components/1/text",
      );
      assert(
        !observed.some((o) => o.pointer === "/components/1/text"),
        `edit:md_${label} must not fall back to calling checkText on rejected markdown field`,
      );
    }
  });

  await runCase("unified_core_host_parity_draft2020_and_two_stage", () => {
    const catId = "test/unified-parity/v1";
    const reg = registerCatalog({
      catalogId: catId,
      protocolVersion: "1.0",
      components: {
        Box: {
          type: "object",
          $defs: {
            LocalChild: { $ref: "common_types.json#/$defs/Child" },
            LocalTitle: { type: "string", minLength: 2 },
          },
          properties: {
            component: { const: "Box" },
            child: { $ref: "#/$defs/LocalChild" },
            title: { $ref: "#/$defs/LocalTitle" },
            depObj: {
              type: "object",
              properties: { card: { type: "string" }, billing: { type: "string" } },
              dependentRequired: { card: ["billing"] },
              additionalProperties: false,
            },
            tuple: {
              type: "array",
              prefixItems: [{ type: "string" }, { type: "integer" }],
              items: { type: "boolean" },
            },
            zeroToTwo: {
              type: "array",
              items: { type: "integer" },
              contains: { type: "integer", minimum: 10 },
              minContains: 0,
              maxContains: 2,
            },
            even: { type: "number", multipleOf: 2 },
            link: { type: "string", format: "uri" },
            clock: { type: "string", format: "time" },
            openInner: {
              allOf: [
                {
                  type: "object",
                  properties: { a: { type: "string" } },
                  unevaluatedProperties: true,
                },
              ],
              unevaluatedProperties: false,
            },
          },
          required: ["component"],
        },
        Leaf: {
          type: "object",
          properties: { component: { const: "Leaf" } },
          required: ["component"],
        },
      },
    });
    assert(reg.ok, `unified parity catalog must register: ${JSON.stringify(reg)}`);
    const cats = new Map([[catId, reg.catalog]]);

    // Same-batch forward reference + out-of-order root + Draft 2020-12 keywords.
    const fwdOk = validateA2uiMessages(
      [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s_fwd",
            catalogId: catId,
            components: [
              {
                id: "root",
                component: "Box",
                child: "c1",
                title: "ok",
                depObj: { card: "4242", billing: "123 St" },
                tuple: ["a", 1, true],
                zeroToTwo: [],
                even: 2 ** 127,
                link: "https://[v1.a+b]/",
                openInner: { a: "x", extra: 1 },
              },
            ],
          },
        },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "s_fwd",
            components: [{ id: "c1", component: "Leaf" }],
          },
        },
      ],
      cats,
    );
    assert(fwdOk.ok, `same-batch forward ref & Draft 2020-12 valid payload failed: ${JSON.stringify(fwdOk)}`);

    const oooOk = validateA2uiMessages(
      [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s_ooo",
            catalogId: catId,
            components: [{ id: "leaf", component: "Leaf" }],
          },
        },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "s_ooo",
            components: [{ id: "root", component: "Box", child: "leaf" }],
          },
        },
      ],
      cats,
    );
    assert(oooOk.ok, `same-batch out-of-order root failed: ${JSON.stringify(oooOk)}`);

    // Rejections: dependentRequired, items offset, maxContains, invalid IPv6, UTF-8 time, dangling ref at boundary.
    const badCases: readonly [string, readonly Record<string, unknown>[]][] = [
      [
        "depReq",
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "s1",
              catalogId: catId,
              components: [{ id: "root", component: "Box", depObj: { card: "4242" } }],
            },
          },
        ],
      ],
      [
        "items_offset",
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "s2",
              catalogId: catId,
              components: [{ id: "root", component: "Box", tuple: ["a", 1, "not-bool"] }],
            },
          },
        ],
      ],
      [
        "maxContains",
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "s3",
              catalogId: catId,
              components: [{ id: "root", component: "Box", zeroToTwo: [10, 20, 30] }],
            },
          },
        ],
      ],
      [
        "bad_ipv6_double_colon",
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "s4",
              catalogId: catId,
              components: [{ id: "root", component: "Box", link: "https://[::1::2]/" }],
            },
          },
        ],
      ],
      [
        "utf8_time",
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "s5",
              catalogId: catId,
              components: [{ id: "root", component: "Box", clock: "12:34:€" }],
            },
          },
        ],
      ],
      [
        "dangling_at_boundary",
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "s6",
              catalogId: catId,
              components: [{ id: "root", component: "Box", child: "missing" }],
            },
          },
        ],
      ],
    ];
    for (const [label, msgs] of badCases) {
      const res = validateA2uiMessages(msgs, cats);
      assert(!res.ok, `expected rejection for ${label}`);
      parityLog.push(`unified:${label}=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
    }

    // Direct schema evaluation: exact fractional multipleOf (0.3 % 0.1 == 0, 0.3 % 0.2 != 0).
    assert(
      validateValueAgainstSchema(0.3, { type: "number", multipleOf: 0.1 }).length === 0,
      "0.3 must satisfy multipleOf 0.1",
    );
    assert(
      validateValueAgainstSchema(0.3, { type: "number", multipleOf: 0.2 }).length > 0,
      "0.3 must fail multipleOf 0.2",
    );

    // Host-bound registration must reject prefixItems smuggling (DataBinding/object),
    // visibleWhen.in prefixItems, and component-local $defs allOf aliases.
    const hbMeta = {
      extensions: {
        com_aimpact_genui: {
          hostBound: true,
          dataProp: "snapshot",
          evidence: ["/val"],
          citable: true,
        },
      },
    };
    const hbSmuggleBinding = registerCatalog({
      catalogId: "test/hb-prefix-binding-js/v1",
      protocolVersion: "1.0",
      components: {
        Metric: {
          type: "object",
          metadata: hbMeta,
          properties: {
            component: { const: "Metric" },
            snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
            tags: {
              type: "array",
              prefixItems: [{ $ref: "common_types.json#/$defs/DataBinding" }],
              items: { type: "string" },
            },
          },
          required: ["component", "snapshot"],
          additionalProperties: false,
        },
      },
    });
    assertHasErrorCode(hbSmuggleBinding, "registration_prop_type", "unified:hb_prefix_binding", parityLog, "/components/Metric/properties/tags");

    const hbSmuggleObj = registerCatalog({
      catalogId: "test/hb-prefix-obj-js/v1",
      protocolVersion: "1.0",
      components: {
        Metric: {
          type: "object",
          metadata: hbMeta,
          properties: {
            component: { const: "Metric" },
            snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
            tags: {
              type: "array",
              prefixItems: [{ type: "object", additionalProperties: false }],
              items: { type: "string" },
            },
          },
          required: ["component", "snapshot"],
          additionalProperties: false,
        },
      },
    });
    assertHasErrorCode(hbSmuggleObj, "registration_prop_type", "unified:hb_prefix_obj", parityLog, "/components/Metric/properties/tags");

    const hbVwPrefix = registerCatalog({
      catalogId: "test/hb-vw-prefix-js/v1",
      protocolVersion: "1.0",
      components: {
        Metric: {
          type: "object",
          metadata: hbMeta,
          properties: {
            component: { const: "Metric" },
            snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
            visibleWhen: {
              type: "object",
              properties: {
                filter: { type: "string" },
                in: {
                  type: "array",
                  prefixItems: [{ type: "object", additionalProperties: false }],
                  items: { type: "string" },
                  minItems: 1,
                },
              },
              required: ["filter", "in"],
              additionalProperties: false,
            },
          },
          required: ["component", "snapshot"],
          additionalProperties: false,
        },
      },
    });
    assertHasErrorCode(hbVwPrefix, "registration_prop_type", "unified:hb_vw_prefix", parityLog, "/components/Metric/properties/visibleWhen");

    const hbLocalAllOf = registerCatalog({
      catalogId: "test/hb-local-allof-js/v1",
      protocolVersion: "1.0",
      components: {
        Metric: {
          type: "object",
          $defs: { LocalAllOfStr: { allOf: [{ type: "string" }] } },
          metadata: hbMeta,
          properties: {
            component: { const: "Metric" },
            snapshot: { $ref: "common_types.json#/$defs/DataBinding" },
            label: { $ref: "#/$defs/LocalAllOfStr" },
          },
          required: ["component", "snapshot"],
          additionalProperties: false,
        },
      },
    });
    assertHasErrorCode(hbLocalAllOf, "registration_prop_type", "unified:hb_local_allof", parityLog, "/components/Metric/properties/label");

    const validator = new A2uiV1MessageValidator(cats);
    const prepareSurface = (surfaceId: string) => {
      const prepared = validator.prepareMessages([
        {
          version: "1.0",
          createSurface: { surfaceId, catalogId: catId, components: [{ id: "root", component: "Leaf" }] },
        },
      ]);
      assert(prepared.ok, `prepare ${surfaceId} failed: ${JSON.stringify(prepared)}`);
      return prepared;
    };
    const first = prepareSurface("s_first");
    const stale = prepareSurface("s_stale");
    first.commit();
    let staleError: unknown;
    try {
      stale.commit();
    } catch (err) {
      staleError = err;
    }
    assert(staleError instanceof Error, "a stale prepared batch must throw on commit");
    assert(
      validator.hasSurface("s_first") && !validator.hasSurface("s_stale"),
      "a stale commit must leave the committed surfaces unchanged",
    );

    parityLog.push("unified:parity=>ok");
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
