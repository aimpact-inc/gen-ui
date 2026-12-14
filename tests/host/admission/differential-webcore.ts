import {
  Catalog,
  MessageProcessor,
  STRICT_VALIDATION,
  type ComponentApi,
  type FunctionImplementation,
  type ProcessableMessage,
} from "@a2ui/web_core";
import {
  A2uiV1MessageValidator,
  registerV1Catalog,
  type CatalogDefinition,
  type RegisteredCatalog,
} from "../../../packages/host/src/index.ts";
import type { SuiteReport, TestCaseResult } from "./admission-suite.ts";

export interface DifferentialFixtures {
  readonly basicCatalog: CatalogDefinition;
  readonly standardCatalog: CatalogDefinition;
  readonly finUiCatalog: CatalogDefinition;
  readonly baziUiCatalog: CatalogDefinition;
}

interface DifferentialSample {
  readonly name: string;
  readonly kind: "both_accept" | "both_reject" | "genui_stricter";
  readonly messages: readonly Record<string, unknown>[];
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/**
 * Differential test against pinned `@a2ui/web_core@0.17.0` (ADR-068 O2 (c)):
 * - `web_core` is imported ONLY here in tests, NEVER by `src/host/**`.
 * - Verifies exact agreement on canonical v1.0 inputs both accept and both reject.
 * - Verifies gen-ui's strict v1.0 validator rejects inputs that `web_core@0.17.0`
 *   permissively accepts (bare `{path}` without `@`, legacy bare component mixins, pre-1.0 versions).
 */
export function runDifferentialWebCoreSuite(
  runtime: string,
  fixtures: DifferentialFixtures,
): SuiteReport {
  const results: TestCaseResult[] = [];
  const parityLog: string[] = [];

  const catalogDocs = [
    fixtures.basicCatalog,
    fixtures.standardCatalog,
    fixtures.finUiCatalog,
    fixtures.baziUiCatalog,
  ];

  const genUiCatalogs = new Map<string, RegisteredCatalog>();
  const webCoreCatalogs: Catalog<ComponentApi, FunctionImplementation>[] = [];

  for (const doc of catalogDocs) {
    const reg = registerV1Catalog(doc);
    if (!reg.ok) {
      throw new Error(`registerV1Catalog failed for ${doc.catalogId}: ${JSON.stringify(reg.errors)}`);
    }
    genUiCatalogs.set(reg.catalog.catalogId, reg.catalog);
    webCoreCatalogs.push(
      Catalog.fromJson(doc as unknown as Record<string, unknown>) as unknown as Catalog<
        ComponentApi,
        FunctionImplementation
      >,
    );
  }

  const BASIC_ID = fixtures.basicCatalog.catalogId;
  const STD_ID = fixtures.standardCatalog.catalogId;
  const FIN_ID = fixtures.finUiCatalog.catalogId;

  const samples: readonly DifferentialSample[] = [
    // --- Both accept (canonical A2UI v1.0) ---
    {
      name: "basic_inline_text_surface",
      kind: "both_accept",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s1",
            catalogId: BASIC_ID,
            sendDataModel: false,
            components: [{ id: "root", component: "Text", text: "Hello v1.0" }],
            dataModel: { greeting: "hi" },
          },
        },
      ],
    },
    {
      name: "basic_binding_and_format_string",
      kind: "both_accept",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s2",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Column", children: ["t1", "tf1"] },
              {
                id: "t1",
                component: "Text",
                text: { "@call": "formatString", args: { value: "Hello ${/user/name}" } },
                "@accessibility": { label: "Greeting", live: "polite", hidden: false },
              },
              {
                id: "tf1",
                component: "TextField",
                label: "Name",
                value: { "@path": "/user/name" },
                "@checks": [
                  {
                    condition: { "@call": "required", args: { value: { "@path": "/user/name" } } },
                    message: "Name is required",
                  },
                ],
              },
            ],
          },
        },
      ],
    },
    {
      name: "basic_list_template_with_index",
      kind: "both_accept",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s3",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "List", children: { componentId: "row", path: "/items" } },
              {
                id: "row",
                component: "Text",
                text: {
                  "@call": "formatNumber",
                  args: { value: { "@call": "@index", args: { offset: 1 } } },
                },
              },
            ],
          },
        },
      ],
    },
    {
      name: "multi_catalog_standard_plus_fin_ui",
      kind: "both_accept",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s4",
            catalogId: STD_ID,
            sendDataModel: false,
            components: [
              { id: "root", component: "Column", children: ["kpi1", "t1"] },
              {
                id: "kpi1",
                component: "KpiStrip",
                "@catalogId": FIN_ID,
                snapshot: { "@path": "/bindings/kpi_main" },
                title: "Revenue",
                locale: "en",
              },
              { id: "t1", component: "Text", text: "Overview" },
            ],
            dataModel: { bindings: { kpi_main: {} }, ui: {} },
          },
        },
      ],
    },
    {
      name: "create_then_update_components_and_delete",
      kind: "both_accept",
      messages: [
        { version: "1.0", createSurface: { surfaceId: "s5", catalogId: BASIC_ID } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "s5",
            components: [
              { id: "root", component: "Card", child: "lbl" },
              { id: "lbl", component: "Text", text: "v1" },
            ],
          },
        },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "s5",
            components: [{ id: "lbl", component: "Text", text: "v2" }],
          },
        },
        { version: "1.0", updateDataModel: { surfaceId: "s5", path: "/user/temp", value: null } },
        { version: "1.0", updateDataModel: { surfaceId: "s5", path: "/a~1constructor", value: "escaped-ok" } },
        { version: "1.0", deleteSurface: { surfaceId: "s5" } },
      ],
    },

    // --- Both reject (canonical invalid v1.0) ---
    {
      name: "reject_unknown_component",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r1",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "DoesNotExist" }],
          },
        },
      ],
    },
    {
      name: "reject_extra_component_property",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r2",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "hi", bogusProp: 123 }],
          },
        },
      ],
    },
    {
      name: "reject_missing_required_property",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r3",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text" }],
          },
        },
      ],
    },
    {
      name: "reject_dangling_child",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r4",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Column", children: ["missing"] }],
          },
        },
      ],
    },
    {
      name: "reject_circular_reference",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r5",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Card", child: "c1" },
              { id: "c1", component: "Card", child: "root" },
            ],
          },
        },
      ],
    },
    {
      name: "reject_orphan_component",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r6",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Text", text: "ok" },
              { id: "orphan", component: "Text", text: "unreachable" },
            ],
          },
        },
      ],
    },
    {
      name: "reject_invalid_uax31_id",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r7",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Column", children: ["123bad"] },
              { id: "123bad", component: "Text", text: "bad" },
            ],
          },
        },
      ],
    },
    {
      name: "reject_invalid_binding_escape",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r8",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: { "@path": "/bad/~2escape" } }],
          },
        },
      ],
    },
    {
      name: "reject_at_checks_on_non_checkable",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r9",
            catalogId: BASIC_ID,
            components: [
              {
                id: "root",
                component: "Text",
                text: "hi",
                "@checks": [{ condition: { "@path": "/ok" } }],
              },
            ],
          },
        },
      ],
    },
    {
      name: "reject_unknown_function_call",
      kind: "both_reject",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "r10",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Text", text: { "@call": "noSuchFunction", args: {} } },
            ],
          },
        },
      ],
    },
    {
      name: "reject_reserved_segment_constructor",
      kind: "both_reject",
      messages: [
        { version: "1.0", createSurface: { surfaceId: "r11", catalogId: BASIC_ID } },
        { version: "1.0", updateDataModel: { surfaceId: "r11", path: "/constructor", value: "sample" } },
      ],
    },
    {
      name: "reject_reserved_segment_proto",
      kind: "both_reject",
      messages: [
        { version: "1.0", createSurface: { surfaceId: "r12", catalogId: BASIC_ID } },
        { version: "1.0", updateDataModel: { surfaceId: "r12", path: "/a/__proto__/b", value: "sample" } },
      ],
    },
    {
      name: "reject_reserved_segment_prototype",
      kind: "both_reject",
      messages: [
        { version: "1.0", createSurface: { surfaceId: "r13", catalogId: BASIC_ID } },
        { version: "1.0", updateDataModel: { surfaceId: "r13", path: "/prototype", value: "sample" } },
      ],
    },

    // --- gen-ui strict v1.0 rejects what web_core@0.17.0 permissively accepts (ADR-068 O2 (c)) ---
    {
      name: "genui_stricter_bare_path_without_at",
      kind: "genui_stricter",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "g1",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: { path: "/user/name" } }],
          },
        },
      ],
    },
    {
      name: "genui_stricter_legacy_bare_accessibility",
      kind: "genui_stricter",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "g2",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Text", text: "Hi", accessibility: { label: "Legacy" } },
            ],
          },
        },
      ],
    },
    {
      name: "genui_stricter_legacy_bare_catalogId",
      kind: "genui_stricter",
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "g3",
            catalogId: STD_ID,
            components: [
              { id: "root", component: "Column", children: ["kpi1"] },
              {
                id: "kpi1",
                component: "KpiStrip",
                catalogId: FIN_ID,
                snapshot: { "@path": "/bindings/kpi1" },
              },
            ],
          },
        },
      ],
    },
  ];

  for (const sample of samples) {
    try {
      const genUiValidator = new A2uiV1MessageValidator(genUiCatalogs);
      const genUiRes = genUiValidator.validateMessages(sample.messages);

      const webCoreProc = new MessageProcessor<ComponentApi>(webCoreCatalogs, undefined, {
        version: "v1.0",
        reportErrorsOnly: true,
        validationConfig: STRICT_VALIDATION,
      });
      const webCoreErrors = webCoreProc.processMessagesWithErrors(
        sample.messages as unknown as ProcessableMessage[],
      );
      const webCoreOk = webCoreErrors.length === 0;

      if (sample.kind === "both_accept") {
        assert(genUiRes.ok, `${sample.name}: gen-ui rejected valid input: ${!genUiRes.ok ? JSON.stringify(genUiRes.errors) : ""}`);
        assert(webCoreOk, `${sample.name}: web_core rejected valid input: ${JSON.stringify(webCoreErrors)}`);
        parityLog.push(`diff:${sample.name}=>both_ok`);
      } else if (sample.kind === "both_reject") {
        assert(!genUiRes.ok, `${sample.name}: gen-ui accepted invalid input`);
        assert(!webCoreOk, `${sample.name}: web_core accepted invalid input`);
        parityLog.push(`diff:${sample.name}=>both_reject:${genUiRes.errors[0]!.code}@${genUiRes.errors[0]!.pointer}`);
      } else {
        assert(!genUiRes.ok, `${sample.name}: strict gen-ui MUST reject legacy/bare input`);
        assert(webCoreOk, `${sample.name}: expected pinned web_core@0.17.0 to accept legacy input for O2 (c) contrast`);
        parityLog.push(`diff:${sample.name}=>genui_reject:${genUiRes.errors[0]!.code}@${genUiRes.errors[0]!.pointer}`);
      }

      results.push({ name: `differential.web_core#${sample.name}`, passed: true });
    } catch (err) {
      results.push({
        name: `differential.web_core#${sample.name}`,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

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
