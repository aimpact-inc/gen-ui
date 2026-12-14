import {
  admitModelSubmission,
  createHostlessRuntime,
  HostlessAdmission,
  registerCatalog,
  type CatalogDefinition,
  type HostlessDiagnostic,
  type HostlessRuntimeTarget,
} from "../../../packages/host/src/index.ts";
import {
  assertCatalogRegistration,
  checkCatalogRegistration,
} from "../../../testkit/registration.ts";
import type { SuiteReport, TestCaseResult } from "./admission-suite.ts";

export interface HostlessAndTestkitFixtures {
  readonly basicCatalog: CatalogDefinition;
  readonly standardCatalog: CatalogDefinition;
  readonly finUiCatalog: CatalogDefinition;
  readonly baziUiCatalog: CatalogDefinition;
  readonly testkitValidCatalog: CatalogDefinition;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function createSpyTarget(): {
  readonly target: HostlessRuntimeTarget;
  readonly calls: unknown[][];
} {
  const calls: unknown[][] = [];
  return {
    calls,
    target: {
      process(messages: readonly unknown[]) {
        calls.push([...messages]);
        return [];
      },
    },
  };
}

/**
 * UI-free suite for `src/host/hostless.ts` and `testkit/registration.ts`.
 * Runs identically across Node, Bun, and `workerd` (no `@a2ui/web_core`, NSH, or Node imports).
 */
export function runHostlessAndTestkitSuite(
  runtime: string,
  fixtures: HostlessAndTestkitFixtures,
): SuiteReport {
  const results: TestCaseResult[] = [];
  const parityLog: string[] = [];

  function runCase(name: string, fn: () => void): void {
    try {
      fn();
      results.push({ name, passed: true });
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const BASIC_ID = fixtures.basicCatalog.catalogId;
  const STD_ID = fixtures.standardCatalog.catalogId;

  function makeHostless() {
    const diagnostics: HostlessDiagnostic[] = [];
    const spy = createSpyTarget();
    const wrapped = createHostlessRuntime(spy.target, {
      catalogs: [fixtures.basicCatalog, fixtures.standardCatalog],
      diagnostics: (d) => diagnostics.push(d),
    });
    return { wrapped, spy, diagnostics };
  }

  runCase("hostless.rejects_messages_wrapper_before_mount", () => {
    const { wrapped, spy, diagnostics } = makeHostless();
    const res = wrapped.process({
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s_wrap",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Hello" }],
          },
        },
      ],
    });
    assert(!res.ok && !res.admitted, "wrapper must be rejected");
    assert(spy.calls.length === 0, "target.process must not be called on rejection");
    assert(diagnostics.length > 0 && diagnostics[0]!.code === "schema_invalid", "expected schema_invalid diagnostic");
    parityLog.push(`hl:wrapper=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
  });

  runCase("hostless.rejects_nested_arrays_before_mount", () => {
    const { wrapped, spy } = makeHostless();
    const res = wrapped.process([
      [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s_nested",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Hello" }],
          },
        },
      ],
    ]);
    assert(!res.ok && !res.admitted, "nested array must be rejected");
    assert(spy.calls.length === 0, "target.process must not be called on nested array");
    parityLog.push(`hl:nested_array=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
  });

  runCase("hostless.rejects_non_1_0_versions_before_mount", () => {
    for (const badVer of ["v0.9", "v0.9.1", "0.8", undefined]) {
      const { wrapped, spy } = makeHostless();
      const msg: Record<string, unknown> = {
        createSurface: {
          surfaceId: "s_ver",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: "Hello" }],
        },
      };
      if (badVer !== undefined) msg.version = badVer;
      const res = wrapped.process([msg]);
      assert(!res.ok && !res.admitted, `version ${String(badVer)} must be rejected`);
      assert(spy.calls.length === 0, `target.process must not be called for version ${String(badVer)}`);
      parityLog.push(`hl:ver_${String(badVer)}=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
    }
  });

  runCase("hostless.rejects_bare_accessibility_before_mount", () => {
    const { wrapped, spy } = makeHostless();
    const res = wrapped.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_a11y",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: "Hello", accessibility: { label: "Greeting" } }],
        },
      },
    ]);
    assert(!res.ok && !res.admitted, "bare accessibility must be rejected");
    assert(spy.calls.length === 0, "target.process must not be called on bare accessibility");
    parityLog.push(`hl:bare_a11y=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
  });

  runCase("hostless.rejects_bare_checks_before_mount", () => {
    const { wrapped, spy } = makeHostless();
    const res = wrapped.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_checks",
          catalogId: BASIC_ID,
          components: [
            {
              id: "root",
              component: "TextField",
              label: "Name",
              value: { "@path": "/name" },
              checks: [{ condition: { "@call": "required", args: { value: { "@path": "/name" } } }, message: "Required" }],
            },
          ],
        },
      },
    ]);
    assert(!res.ok && !res.admitted, "bare checks must be rejected");
    assert(spy.calls.length === 0, "target.process must not be called on bare checks");
    parityLog.push(`hl:bare_checks=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
  });

  runCase("hostless.rejects_bare_catalogId_before_mount", () => {
    const { wrapped, spy } = makeHostless();
    const res = wrapped.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_cat",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: "Hello", catalogId: STD_ID }],
        },
      },
    ]);
    assert(!res.ok && !res.admitted, "bare catalogId must be rejected");
    assert(spy.calls.length === 0, "target.process must not be called on bare catalogId");
    parityLog.push(`hl:bare_catalogId=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
  });

  runCase("hostless.rejects_bare_metadata_before_mount", () => {
    const { wrapped, spy } = makeHostless();
    const res = wrapped.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_meta",
          catalogId: BASIC_ID,
          components: [
            { id: "root", component: "Text", text: "Hello", metadata: { extensions: { vendor_tag: "v1" } } },
          ],
        },
      },
    ]);
    assert(!res.ok && !res.admitted, "bare metadata must be rejected");
    assert(spy.calls.length === 0, "target.process must not be called on bare metadata");
    parityLog.push(`hl:bare_metadata=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
  });

  runCase("hostless.rejects_reserved_bare_names_even_when_declared_in_schema", () => {
    const customCatalog: CatalogDefinition = {
      catalogId: "test/custom-bare-props/v1",
      protocolVersion: "1.0",
      components: {
        CustomBox: {
          type: "object",
          properties: {
            component: { const: "CustomBox" },
            accessibility: { type: "string" },
            checks: { type: "string" },
            catalogId: { type: "string" },
            metadata: { type: "string" },
          },
          required: ["component"],
        },
      },
    };
    for (const bareKey of ["accessibility", "checks", "catalogId", "metadata"] as const) {
      const spy = createSpyTarget();
      const wrapped = createHostlessRuntime(spy.target, { catalogs: [customCatalog] });
      const res = wrapped.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: `s_custom_${bareKey}`,
            catalogId: customCatalog.catalogId,
            components: [{ id: "root", component: "CustomBox", [bareKey]: "custom-value" }],
          },
        },
      ]);
      assert(!res.ok && !res.admitted, `bare ${bareKey} must be rejected even when schema declares it`);
      assert(spy.calls.length === 0, `target.process must not be called for custom bare ${bareKey}`);
      parityLog.push(`hl:custom_bare_${bareKey}=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
    }
  });

  runCase("hostless.atomic_rollback_and_canonical_v1_mount", () => {
    const { wrapped, spy } = makeHostless();
    // Batch fails on message 1: validator must roll back message 0's createSurface too.
    const failedBatch = wrapped.process([
      { version: "1.0", createSurface: { surfaceId: "s_atomic", catalogId: BASIC_ID } },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "s_atomic",
          components: [{ id: "root", component: "Text", text: "Bad", accessibility: { label: "Bad" } }],
        },
      },
    ]);
    assert(!failedBatch.ok && spy.calls.length === 0, "mixed valid+invalid batch must reject whole before mount");
    assert(!wrapped.admission.hasSurface("s_atomic"), "failed batch must roll back surface creation");

    // Subsequent canonical v1.0 batch for the same surfaceId succeeds cleanly.
    const okBatch = wrapped.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_atomic",
          catalogId: BASIC_ID,
          components: [
            { id: "root", component: "Column", children: ["t1", "tf1"] },
            {
              id: "t1",
              component: "Text",
              "@catalogId": STD_ID,
              text: "Canonical v1.0",
              "@accessibility": { label: "Greeting" },
              "@metadata": { extensions: { vendor_ok: true } },
            },
            {
              id: "tf1",
              component: "TextField",
              label: "Name",
              value: { "@path": "/name" },
              "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/name" } } }, message: "Required" }],
            },
          ],
        },
      },
    ]);
    assert(okBatch.ok && okBatch.admitted, `canonical v1.0 batch failed: ${JSON.stringify(okBatch)}`);
    assert(spy.calls.length === 1, "canonical v1.0 batch must forward to target.process");
    assert(wrapped.admission.hasSurface("s_atomic"), "admitted surface must be tracked");
    parityLog.push("hl:atomic_and_canonical=>ok");

    // HostlessAdmission constructor rejects non-v1.0 catalog definition fail-closed.
    let threw = false;
    try {
      new HostlessAdmission({ catalogs: [{ catalogId: "bad/v09", protocolVersion: "0.9", components: {} }] });
    } catch {
      threw = true;
    }
    assert(threw, "HostlessAdmission must fail closed on non-1.0 catalog definition");
  });

  runCase("hostless.pure_batch_rollback_on_uncoercible_version", () => {
    const { wrapped, spy } = makeHostless();
    // Valid createSurface followed by message with parsed JSON {"toString":0} as version:
    // diagnostics must never coerce untrusted values, and validator state commits only on full success.
    const badBatch = wrapped.process([
      { version: "1.0", createSurface: { surfaceId: "s_coerc", catalogId: BASIC_ID } },
      { version: JSON.parse('{"toString":0}'), createSurface: { surfaceId: "s_coerc_2", catalogId: BASIC_ID } },
    ]);
    assert(!badBatch.ok && !badBatch.admitted, "uncoercible version must return typed rejection without throwing");
    assert(spy.calls.length === 0, "target.process must not be called after uncoercible version rejection");
    assert(!wrapped.admission.hasSurface("s_coerc"), "uncoercible second message must not commit first surface");
    const retry = wrapped.process([
      { version: "1.0", createSurface: { surfaceId: "s_coerc", catalogId: BASIC_ID } },
    ]);
    assert(retry.ok && retry.admitted, "retrying first surface after rejected batch must succeed");
    assert(spy.calls.length === 1, "retried valid batch must forward once");
    assert(wrapped.admission.hasSurface("s_coerc"), "retried surface must now be committed");
    parityLog.push(`hl:pure_batch_uncoercible_version=>${badBatch.errors[0]!.code}@${badBatch.errors[0]!.pointer}`);
  });

  runCase("hostless.rejects_renderer_reserved_path_segments_before_mount", () => {
    for (const badPath of ["/constructor", "/__proto__", "/a/prototype/b"] as const) {
      const { wrapped, spy } = makeHostless();
      const res = wrapped.process([
        { version: "1.0", createSurface: { surfaceId: "s_res", catalogId: BASIC_ID } },
        { version: "1.0", updateDataModel: { surfaceId: "s_res", path: badPath, value: "sample" } },
      ]);
      assert(!res.ok && !res.admitted, `updateDataModel path "${badPath}" must be rejected before mount`);
      assert(spy.calls.length === 0, `target.process must not be called for "${badPath}"`);
      assert(!wrapped.admission.hasSurface("s_res"), `surface must not commit for "${badPath}"`);
      parityLog.push(`hl:reserved_udm_${badPath}=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
    }
    const { wrapped, spy } = makeHostless();
    const badBinding = wrapped.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_bind_res",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: { "@path": "/constructor" } }],
        },
      },
    ]);
    assert(!badBinding.ok && !badBinding.admitted, "binding @path '/constructor' must reject before mount");
    assert(spy.calls.length === 0, "target.process must not be called for binding @path '/constructor'");
    parityLog.push(`hl:reserved_binding=>${badBinding.errors[0]!.code}@${badBinding.errors[0]!.pointer}`);

    // Literal dataModel values containing `path` or `@path` strings with `/constructor` are literal data, not pointers.
    const literalDm = makeHostless();
    const okLiteral = literalDm.wrapped.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_literal_dm",
          catalogId: STD_ID,
          components: [{ id: "root", component: "Narrative", text: "hello" }],
          dataModel: {
            document: { path: "/api/constructor" },
            raw: { "@path": "/api/constructor" },
          },
        },
      },
    ]);
    assert(okLiteral.ok && okLiteral.admitted, `literal dataModel must pass admission: ${JSON.stringify(okLiteral)}`);
    assert(literalDm.spy.calls.length === 1, "literal dataModel batch must forward to target.process");
    parityLog.push("hl:literal_dataModel_path=>ok");
  });

  runCase("hostless.enforces_agent_rpc_caller_role_outer_and_nested", () => {
    const { wrapped, spy } = makeHostless();
    // Basic-catalog formatString defaults to allowedCallers="rendererOnly"; agent RPC must reject.
    const badOuter = wrapped.process([
      {
        version: "1.0",
        callRendererFunction: {
          functionCallId: "rpc_1",
          callFunction: {
            "@call": "formatString",
            catalogId: BASIC_ID,
            args: { value: "hello" },
          },
        },
      },
    ]);
    assert(!badOuter.ok && !badOuter.admitted, "callRendererFunction targeting rendererOnly formatString must reject");
    assert(spy.calls.length === 0, "target.process must not be called for rendererOnly agent RPC");
    parityLog.push(`hl:rpc_renderer_only=>${badOuter.errors[0]!.code}@${badOuter.errors[0]!.pointer}`);

    // Nested static rendererOnly call inside an agent-allowed RPC call must also reject.
    const rpcCatalog: CatalogDefinition = {
      catalogId: "test/rpc-roles/v1",
      protocolVersion: "1.0",
      components: {},
      functions: {
        agentPing: {
          type: "object",
          returnType: "string",
          allowedCallers: "agentOnly",
          properties: {
            "@call": { const: "agentPing" },
            args: {
              type: "object",
              properties: { msg: { $ref: "common_types.json#/$defs/DynamicString" } },
              additionalProperties: false,
            },
          },
          required: ["@call"],
        },
        sharedHelper: {
          type: "object",
          returnType: "string",
          allowedCallers: "rendererOrAgent",
          properties: {
            "@call": { const: "sharedHelper" },
            args: { type: "object", additionalProperties: false },
          },
          required: ["@call"],
        },
      },
    };
    const roleSpy = createSpyTarget();
    const roleWrapped = createHostlessRuntime(roleSpy.target, {
      catalogs: [fixtures.basicCatalog, rpcCatalog],
    });
    const badNested = roleWrapped.process([
      {
        version: "1.0",
        callRendererFunction: {
          functionCallId: "rpc_2",
          callFunction: {
            "@call": "agentPing",
            catalogId: rpcCatalog.catalogId,
            args: {
              msg: { "@call": "formatString", catalogId: BASIC_ID, args: { value: "nested" } },
            },
          },
        },
      },
    ]);
    assert(!badNested.ok && !badNested.admitted, "nested rendererOnly call inside agent RPC must reject");
    assert(roleSpy.calls.length === 0, "target.process must not be called for nested rendererOnly call");
    parityLog.push(`hl:rpc_nested_renderer_only=>${badNested.errors[0]!.code}@${badNested.errors[0]!.pointer}`);

    const okAgent = roleWrapped.process([
      {
        version: "1.0",
        callRendererFunction: {
          functionCallId: "rpc_3",
          callFunction: {
            "@call": "agentPing",
            catalogId: rpcCatalog.catalogId,
            args: {
              msg: { "@call": "sharedHelper", catalogId: rpcCatalog.catalogId, args: {} },
            },
          },
        },
      },
    ]);
    assert(okAgent.ok && okAgent.admitted, `agentOnly + nested rendererOrAgent RPC should pass: ${JSON.stringify(okAgent)}`);
    assert(roleSpy.calls.length === 1, "valid agent RPC should forward to target");
    parityLog.push("hl:rpc_agent_ok=>ok");
  });

  runCase("hostless.does_not_commit_state_when_renderer_profile_preflight_rejects", () => {
    const calls: unknown[][] = [];
    const target: HostlessRuntimeTarget = {
      process(messages) {
        calls.push([...messages]);
        for (const msg of messages) {
          const cs = (msg as { createSurface?: { surfaceId?: string; sendDataModel?: boolean } }).createSurface;
          if (cs?.sendDataModel === true) {
            return [
              {
                version: "1.0",
                error: {
                  code: "PROFILE_SEND_DATA_MODEL",
                  surfaceId: cs.surfaceId,
                  message: "sendDataModel must be false under the Host binding profile",
                },
              },
            ];
          }
        }
        return [];
      },
    };
    const wrapped = createHostlessRuntime(target, {
      catalogs: [fixtures.basicCatalog, fixtures.standardCatalog],
    });
    const first = wrapped.process([
      {
        version: "1.0",
        createSurface: { surfaceId: "s_prof", catalogId: BASIC_ID, sendDataModel: true },
      },
    ]);
    assert(!first.ok && !first.admitted, "renderer profile preflight rejection must not return ok");
    assert(first.runtimeErrors.length === 1, "renderer preflight error must be surfaced in runtimeErrors");
    assert(!wrapped.admission.hasSurface("s_prof"), "validator must not commit surfaceId on renderer preflight reject");

    const retry = wrapped.process([
      {
        version: "1.0",
        createSurface: { surfaceId: "s_prof", catalogId: BASIC_ID, sendDataModel: false },
      },
    ]);
    assert(retry.ok && retry.admitted, `retry after renderer preflight reject must succeed: ${JSON.stringify(retry)}`);
    assert(wrapped.admission.hasSurface("s_prof"), "retried surface must commit in validator");
    assert(calls.length === 2, "both batches should have reached target.process");
    parityLog.push("hl:profile_preflight_rollback=>ok");
  });

  runCase("hostless.rejects_reentrant_call_while_in_flight_without_state_change", () => {
    let wrapped!: ReturnType<typeof createHostlessRuntime>;
    let innerRes: ReturnType<ReturnType<typeof createHostlessRuntime>["process"]> | undefined;
    const processedSurfaces: string[] = [];
    const target: HostlessRuntimeTarget = {
      process(messages) {
        const sid = (messages[0] as { createSurface?: { surfaceId?: string } }).createSurface?.surfaceId;
        if (sid) processedSurfaces.push(sid);
        if (sid === "outer") {
          innerRes = wrapped.process([
            { version: "1.0", createSurface: { surfaceId: "inner", catalogId: BASIC_ID } },
          ]);
        }
        return [];
      },
    };
    wrapped = createHostlessRuntime(target, {
      catalogs: [fixtures.basicCatalog, fixtures.standardCatalog],
    });
    const outerRes = wrapped.process([
      { version: "1.0", createSurface: { surfaceId: "outer", catalogId: BASIC_ID } },
    ]);
    assert(outerRes.ok && outerRes.admitted, `outer call should succeed: ${JSON.stringify(outerRes)}`);
    assert(innerRes !== undefined && !innerRes.ok && !innerRes.admitted, "reentrant call must reject");
    assert(innerRes.errors[0]?.code === "schema_invalid", `expected schema_invalid, got ${JSON.stringify(innerRes)}`);
    assert(processedSurfaces.join(",") === "outer", `reentrant call must not reach target.process: ${processedSurfaces.join(",")}`);
    assert(wrapped.admission.hasSurface("outer"), "outer surface must commit");
    assert(!wrapped.admission.hasSurface("inner"), "rejected reentrant inner surface must not commit");
    parityLog.push(`hl:reentrant=>${innerRes.errors[0]!.code}`);
  });

  runCase("testkit.registration.accepts_valid_catalogs_and_rejects_broken_d31", () => {
    for (const [label, doc] of [
      ["standard", fixtures.standardCatalog],
      ["testkit-valid", fixtures.testkitValidCatalog],
      ["fin-ui", fixtures.finUiCatalog],
      ["bazi-ui", fixtures.baziUiCatalog],
    ] as const) {
      const findings = checkCatalogRegistration(doc);
      assert(findings.length === 0, `checkCatalogRegistration(${label}) failed: ${JSON.stringify(findings)}`);
      const reg = assertCatalogRegistration(doc);
      assert(reg.catalogId === doc.catalogId, `assertCatalogRegistration(${label}) returned wrong catalogId`);
      parityLog.push(`tk:${label}=>ok`);
    }

    const brokenCases: readonly {
      readonly label: string;
      readonly expectedCode: string;
      readonly catalog: unknown;
    }[] = [
      {
        label: "numeric_prop",
        expectedCode: "registration_numeric_prop",
        catalog: {
          catalogId: "example.org/broken-num/v1",
          protocolVersion: "1.0",
          components: {
            Bad: {
              type: "object",
              metadata: { extensions: { com_aimpact_genui: { hostBound: true, dataProp: "snapshot", evidence: ["/v"], citable: true } } },
              properties: { component: { const: "Bad" }, snapshot: { $ref: "common_types.json#/$defs/DataBinding" }, price: { type: "number" } },
              required: ["component", "snapshot"],
            },
          },
        },
      },
      {
        label: "plain_textFormat",
        expectedCode: "registration_declaration",
        catalog: {
          catalogId: "example.org/broken-plain/v1",
          protocolVersion: "1.0",
          components: {
            Bad: {
              type: "object",
              metadata: { extensions: { com_aimpact_genui: { textFormat: { text: "plain" } } } },
              properties: { component: { const: "Bad" }, text: { type: "string" } },
              required: ["component", "text"],
            },
          },
        },
      },
      {
        label: "writer_function",
        expectedCode: "data_model_write",
        catalog: {
          catalogId: "example.org/broken-writer/v1",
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
      },
      {
        label: "unsupported_format",
        expectedCode: "schema_invalid",
        catalog: {
          catalogId: "example.org/broken-format/v1",
          protocolVersion: "1.0",
          components: {
            Bad: {
              type: "object",
              properties: { component: { const: "Bad" }, id: { type: "string", format: "uuid" } },
              required: ["component"],
            },
          },
        },
      },
    ];

    for (const c of brokenCases) {
      const findings = checkCatalogRegistration(c.catalog);
      assert(findings.length > 0, `checkCatalogRegistration(${c.label}) should fail`);
      const hit = findings.find((f) => f.code === c.expectedCode && f.check === "registration");
      assert(hit !== undefined, `checkCatalogRegistration(${c.label}) expected ${c.expectedCode}, got ${JSON.stringify(findings)}`);
      parityLog.push(`tk:${c.label}=>${hit.code}@${hit.pointer}`);
    }
  });

  runCase("standard_catalog.table_nested_rows_checked_by_checkText", () => {
    const reg = registerCatalog(fixtures.standardCatalog);
    assert(reg.ok, `published standard catalog failed registration: ${JSON.stringify(reg)}`);
    const res = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["t"] },
          {
            id: "t",
            component: "Table",
            columns: [{ label: "Metric" }],
            rows: [[{ valueText: "guaranteed return" }]],
          },
        ],
      },
      {
        defaultCatalogId: reg.catalog.catalogId,
        catalogs: new Map([[reg.catalog.catalogId, reg.catalog]]),
        presentation: "card",
        checkText: (i) =>
          i.text.toLowerCase().includes("guaranteed")
            ? { ok: false, reason: "banned" }
            : { ok: true },
      },
    );
    assert(!res.ok, "shipped standard catalog Table rows[0][0].valueText must reach checkText");
    const hit = res.errors.find(
      (e) => e.code === "text_rejected" && e.pointer === "/components/1/rows/0/0/valueText",
    );
    assert(hit !== undefined, `Expected text_rejected@/components/1/rows/0/0/valueText, got ${JSON.stringify(res.errors)}`);
    parityLog.push(`std:table_cell=>${hit.code}@${hit.pointer}`);
  });

  runCase("standard_catalog.markdown_subset_text_parsed_before_checkText", () => {
    const reg = registerCatalog(fixtures.standardCatalog);
    assert(reg.ok, `published standard catalog failed registration: ${JSON.stringify(reg)}`);
    const stdCatalogs = new Map([[reg.catalog.catalogId, reg.catalog]]);

    const seen: { pointer: string; text: string }[] = [];
    const okRes = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["n1"] },
          {
            id: "n1",
            component: "Narrative",
            title: "Plain <b>Title</b>",
            text: "## Summary\n\nRevenue **grew** in *Q3*.",
          },
        ],
      },
      {
        defaultCatalogId: reg.catalog.catalogId,
        catalogs: stdCatalogs,
        presentation: "report",
        checkText: (i) => {
          seen.push({ pointer: i.pointer, text: i.text });
          return { ok: true };
        },
      },
    );
    assert(okRes.ok, `published standard Narrative markdown should pass: ${JSON.stringify(okRes)}`);
    assert(
      seen.some((s) => s.pointer === "/components/1/title" && s.text === "Plain <b>Title</b>"),
      `Narrative.title must remain plain: ${JSON.stringify(seen)}`,
    );
    assert(
      seen.some((s) => s.pointer === "/components/1/text" && s.text === "Summary\n\nRevenue grew in Q3."),
      `Narrative.text must pass plain-text projection: ${JSON.stringify(seen)}`,
    );

    const bannedRes = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["c1"] },
          { id: "c1", component: "Callout", text: "Offers **guaran**teed *return*." },
        ],
      },
      {
        defaultCatalogId: reg.catalog.catalogId,
        catalogs: stdCatalogs,
        presentation: "report",
        checkText: (i) =>
          i.text.toLowerCase().includes("guaranteed return")
            ? { ok: false, reason: "banned" }
            : { ok: true },
      },
    );
    assert(!bannedRes.ok, "Callout markdown hiding a banned word must reject");
    const bannedHit = bannedRes.errors.find(
      (e) => e.code === "text_rejected" && e.pointer === "/components/1/text",
    );
    assert(bannedHit !== undefined, `Expected text_rejected@/components/1/text, got ${JSON.stringify(bannedRes.errors)}`);
    parityLog.push(`std:md_banned=>${bannedHit.code}@${bannedHit.pointer}`);

    seen.length = 0;
    const htmlRes = admitModelSubmission(
      {
        components: [
          { id: "root", component: "Column", children: ["t1"] },
          { id: "t1", component: "Text", text: "Click <a href='x'>here</a>" },
        ],
      },
      {
        defaultCatalogId: reg.catalog.catalogId,
        catalogs: stdCatalogs,
        presentation: "card",
        checkText: (i) => {
          seen.push({ pointer: i.pointer, text: i.text });
          return { ok: true };
        },
      },
    );
    assert(!htmlRes.ok, "Text with raw HTML must reject with text_markup");
    const htmlHit = htmlRes.errors.find(
      (e) => e.code === "text_markup" && e.pointer === "/components/1/text",
    );
    assert(htmlHit !== undefined, `Expected text_markup@/components/1/text, got ${JSON.stringify(htmlRes.errors)}`);
    assert(seen.length === 0, `checkText must not run on raw HTML rejection: ${JSON.stringify(seen)}`);
    parityLog.push(`std:md_raw_html=>${htmlHit.code}@${htmlHit.pointer}`);

    // Parser limits surface as admission results, never as a thrown RangeError.
    const admitRootText = (text: string) =>
      admitModelSubmission(
        { components: [{ id: "root", component: "Text", text }] },
        {
          defaultCatalogId: reg.catalog.catalogId,
          catalogs: stdCatalogs,
          presentation: "card",
          checkText: (i) => {
            seen.push({ pointer: i.pointer, text: i.text });
            return { ok: true };
          },
        },
      );

    seen.length = 0;
    const unmatchedBackticks = "Prose " + "`".repeat(200000);
    const backticksRes = admitRootText(unmatchedBackticks);
    assert(backticksRes.ok, `Unmatched backticks must be admitted: ${JSON.stringify(backticksRes).slice(0, 500)}`);
    assert(
      seen.length === 1 && seen[0]?.pointer === "/components/0/text" && seen[0].text === unmatchedBackticks,
      "Unmatched backticks must reach checkText as literal text",
    );
    parityLog.push(`std:md_unmatched_backticks=>ok:${seen[0]?.text.length}`);

    seen.length = 0;
    const deepRes = admitRootText("*".repeat(24000) + "Prose" + "*".repeat(24000));
    assert(!deepRes.ok, "Over-deep emphasis nesting must reject with text_markup");
    const deepHit = deepRes.errors.find((e) => e.code === "text_markup" && e.pointer === "/components/0/text");
    assert(deepHit !== undefined, `Expected text_markup@/components/0/text, got ${JSON.stringify(deepRes.errors)}`);
    assert(seen.length === 0, `checkText must not run on deep emphasis rejection: ${JSON.stringify(seen)}`);
    parityLog.push(`std:md_deep_emphasis=>${deepHit.code}@${deepHit.pointer}`);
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
