import {
  CoreSurfaceValidator,
  createHostlessRuntime,
  type CatalogDefinition,
  type HostlessDiagnostic,
  type HostlessRuntimeTarget,
} from "../../../packages/host/src/index.ts";
import type { SuiteReport, TestCaseResult } from "./admission-suite.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface MountedSurfaceView {
  readonly rev: number;
  readonly componentCount: number;
  readonly dataModel: Readonly<Record<string, unknown>>;
}

/**
 * Stateful Rust/WASM-backed `HostlessRuntimeTarget` wrapping `CoreSurfaceValidator`
 * (`gen_ui_core::SurfaceValidator`) with optional Host-binding profile preflight and
 * subscriber notifications so hostless rollback and reentrancy are verified end-to-end
 * with zero legacy TS renderer imports.
 */
class WasmSurfaceRuntimeAdapter implements HostlessRuntimeTarget {
  readonly #validator: CoreSurfaceValidator;
  readonly #profile: boolean;
  readonly #diagnostics: ((d: HostlessDiagnostic) => void) | undefined;
  readonly #listeners = new Set<() => void>();

  constructor(options: {
    readonly catalogs: readonly CatalogDefinition[];
    readonly profile: boolean;
    readonly diagnostics?: (d: HostlessDiagnostic) => void;
  }) {
    const created = CoreSurfaceValidator.create({
      catalogs: options.catalogs,
      includeStandard: false,
    });
    if (!created.ok) {
      throw new Error(`WasmSurfaceRuntimeAdapter init failed: ${JSON.stringify(created.errors)}`);
    }
    this.#validator = created.validator;
    this.#profile = options.profile;
    this.#diagnostics = options.diagnostics;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  surface(surfaceId: string): MountedSurfaceView | undefined {
    const summary = this.#validator.surfaceSummary(surfaceId);
    if (!summary.exists) return undefined;
    return {
      rev: summary.rev,
      componentCount: summary.componentCount,
      dataModel: summary.dataModel,
    };
  }

  process(messages: readonly Record<string, unknown>[]): Record<string, unknown>[] {
    if (this.#profile) {
      for (const msg of messages) {
        const cs = msg.createSurface as { surfaceId?: string; sendDataModel?: boolean } | undefined;
        if (cs?.sendDataModel === true) {
          const message = "sendDataModel must be false under the Host binding profile";
          this.#diagnostics?.({
            kind: "a2ui_error",
            ...(cs.surfaceId !== undefined ? { surfaceId: cs.surfaceId } : {}),
            code: "PROFILE_SEND_DATA_MODEL",
            message,
          });
          return [
            {
              version: "1.0",
              error: {
                code: "PROFILE_SEND_DATA_MODEL",
                surfaceId: cs.surfaceId,
                message,
              },
            },
          ];
        }
      }
    }

    const res = this.#validator.processBatch(messages, "two_stage", true);
    if (!res.ok) {
      return res.errors.map((err) => {
        this.#diagnostics?.({
          kind: "a2ui_error",
          ...(err.surfaceId !== undefined ? { surfaceId: err.surfaceId } : {}),
          code: err.code,
          message: err.message,
          path: err.pointer,
        });
        return {
          version: "1.0",
          error: {
            code: err.code,
            surfaceId: err.surfaceId,
            message: err.message,
          },
        };
      });
    }

    for (const listener of Array.from(this.#listeners)) {
      listener();
    }
    return [];
  }

  free(): void {
    this.#validator.free();
  }
}

/**
 * Integration suite exercising `createHostlessRuntime` in front of a stateful Rust/WASM
 * `CoreSurfaceValidator` (`gen_ui_core::SurfaceValidator`) on Node and Bun.
 */
export function runHostlessSurfaceRuntimeSuite(
  runtimeLabel: string,
  fixtures: {
    readonly basicCatalog: CatalogDefinition;
    readonly standardCatalog: CatalogDefinition;
  },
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

  function withSession(
    profile: boolean,
    fn: (session: {
      readonly runtime: WasmSurfaceRuntimeAdapter;
      readonly hostless: ReturnType<typeof createHostlessRuntime<WasmSurfaceRuntimeAdapter>>;
      readonly diagnostics: HostlessDiagnostic[];
    }) => void,
  ): void {
    const diagnostics: HostlessDiagnostic[] = [];
    const runtime = new WasmSurfaceRuntimeAdapter({
      catalogs: [fixtures.basicCatalog, fixtures.standardCatalog],
      profile,
      diagnostics: (d) => diagnostics.push(d),
    });
    const hostless = createHostlessRuntime(runtime, {
      catalogs: [fixtures.basicCatalog, fixtures.standardCatalog],
      diagnostics: (d) => diagnostics.push(d),
    });
    try {
      fn({ runtime, hostless, diagnostics });
    } finally {
      runtime.free();
    }
  }

  const legacyForms: readonly {
    readonly name: string;
    readonly surfaceId: string;
    readonly input: unknown;
  }[] = [
    {
      name: "messages_wrapper",
      surfaceId: "rt_wrap",
      input: {
        messages: [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "rt_wrap",
              catalogId: BASIC_ID,
              components: [{ id: "root", component: "Text", text: "Wrapped" }],
            },
          },
        ],
      },
    },
    {
      name: "nested_arrays",
      surfaceId: "rt_nested",
      input: [
        [
          {
            version: "1.0",
            createSurface: {
              surfaceId: "rt_nested",
              catalogId: BASIC_ID,
              components: [{ id: "root", component: "Text", text: "Nested" }],
            },
          },
        ],
      ],
    },
    {
      name: "non_1_0_version",
      surfaceId: "rt_v09",
      input: [
        {
          version: "v0.9",
          createSurface: {
            surfaceId: "rt_v09",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Legacy v0.9" }],
          },
        },
      ],
    },
    {
      name: "bare_accessibility",
      surfaceId: "rt_a11y",
      input: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "rt_a11y",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Hi", accessibility: { label: "L" } }],
          },
        },
      ],
    },
    {
      name: "bare_checks",
      surfaceId: "rt_checks",
      input: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "rt_checks",
            catalogId: BASIC_ID,
            components: [
              {
                id: "root",
                component: "TextField",
                label: "Name",
                value: { "@path": "/name" },
                checks: [{ condition: { "@call": "required", args: { value: { "@path": "/name" } } }, message: "Req" }],
              },
            ],
          },
        },
      ],
    },
    {
      name: "bare_catalogId",
      surfaceId: "rt_cat",
      input: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "rt_cat",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Hi", catalogId: STD_ID }],
          },
        },
      ],
    },
    {
      name: "bare_metadata",
      surfaceId: "rt_meta",
      input: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "rt_meta",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Text", text: "Hi", metadata: { extensions: { vendor_x: 1 } } },
            ],
          },
        },
      ],
    },
  ];

  for (const form of legacyForms) {
    runCase(`hostless.surface_runtime.rejects_${form.name}_before_mount`, () => {
      withSession(false, ({ runtime, hostless, diagnostics }) => {
        const res = hostless.process(form.input);
        assert(!res.ok && !res.admitted, `${form.name}: expected rejection before mount`);
        assert(runtime.surface(form.surfaceId) === undefined, `${form.name}: surface must not mount on runtime`);
        assert(
          diagnostics.some((d) => d.kind === "a2ui_error" && d.code === "schema_invalid"),
          `${form.name}: expected schema_invalid diagnostic`,
        );
        parityLog.push(`hlrt:${form.name}=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
      });
    });
  }

  runCase("hostless.surface_runtime.mounts_canonical_v1_0_surface", () => {
    withSession(false, ({ runtime, hostless }) => {
      const res = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "rt_ok",
            catalogId: BASIC_ID,
            components: [
              { id: "root", component: "Column", children: ["t1"] },
              {
                id: "t1",
                component: "Text",
                "@catalogId": STD_ID,
                text: "Hello hostless",
                "@accessibility": { label: "Greeting" },
                "@metadata": { extensions: { vendor_ok: true } },
              },
            ],
          },
        },
      ]);
      assert(res.ok && res.admitted, `canonical v1.0 failed: ${JSON.stringify(res)}`);
      assert(res.runtimeErrors.length === 0, `unexpected runtimeErrors: ${JSON.stringify(res.runtimeErrors)}`);
      assert(runtime.surface("rt_ok") !== undefined, "canonical v1.0 surface should mount on runtime");
      parityLog.push("hlrt:canonical_mount=>ok");
    });
  });

  runCase("hostless.surface_runtime.rejects_reserved_data_path_before_mount", () => {
    withSession(false, ({ runtime, hostless, diagnostics }) => {
      const res = hostless.process([
        { version: "1.0", createSurface: { surfaceId: "s_proto", catalogId: BASIC_ID } },
        {
          version: "1.0",
          updateDataModel: { surfaceId: "s_proto", path: "/constructor", value: "sample" },
        },
      ]);
      assert(!res.ok && !res.admitted, "reserved /constructor path must reject before mount");
      assert(runtime.surface("s_proto") === undefined, "surface must not mount when updateDataModel uses /constructor");
      assert(
        diagnostics.some((d) => d.kind === "a2ui_error" && d.code === "schema_invalid"),
        "expected schema_invalid diagnostic for reserved path segment",
      );
      parityLog.push(`hlrt:reserved_path=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
    });
  });

  runCase("hostless.surface_runtime.treats_createSurface_dataModel_path_as_literal_data", () => {
    withSession(false, ({ runtime, hostless }) => {
      const res = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s_literal_dm",
            catalogId: STD_ID,
            components: [{ id: "root", component: "Narrative", text: "hello" }],
            dataModel: { document: { path: "/api/constructor" } },
          },
        },
      ]);
      assert(res.ok && res.admitted, `literal dataModel path must be admitted: ${JSON.stringify(res)}`);
      assert(res.runtimeErrors.length === 0, `unexpected runtimeErrors: ${JSON.stringify(res.runtimeErrors)}`);
      const surface = runtime.surface("s_literal_dm");
      assert(surface !== undefined, "surface with literal dataModel.document.path must mount");
      const docPath = (surface.dataModel.document as { path?: unknown } | undefined)?.path;
      assert(
        docPath === "/api/constructor",
        `literal dataModel path must be stored unchanged, got ${JSON.stringify(docPath)}`,
      );
      parityLog.push("hlrt:literal_dataModel_path=>ok");
    });
  });

  runCase("hostless.surface_runtime.does_not_commit_validator_state_when_profile_preflight_rejects", () => {
    withSession(true, ({ runtime, hostless, diagnostics }) => {
      const rejected = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s_profile_dm",
            catalogId: BASIC_ID,
            sendDataModel: true,
            components: [{ id: "root", component: "Text", text: "Hello" }],
          },
        },
      ]);
      assert(!rejected.ok && !rejected.admitted, "profile preflight rejection must not mark batch ok");
      assert(
        rejected.runtimeErrors.some(
          (e) => (e.error as { code?: unknown } | undefined)?.code === "PROFILE_SEND_DATA_MODEL",
        ),
        `expected PROFILE_SEND_DATA_MODEL runtime error, got ${JSON.stringify(rejected.runtimeErrors)}`,
      );
      assert(
        diagnostics.some((d) => d.kind === "a2ui_error" && d.code === "PROFILE_SEND_DATA_MODEL"),
        "expected PROFILE_SEND_DATA_MODEL diagnostic",
      );
      assert(runtime.surface("s_profile_dm") === undefined, "runtime must mount nothing on preflight reject");
      assert(
        !hostless.admission.hasSurface("s_profile_dm"),
        "validator must not retain surfaceId when renderer profile preflight rejects batch",
      );

      const retry = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "s_profile_dm",
            catalogId: BASIC_ID,
            sendDataModel: false,
            components: [{ id: "root", component: "Text", text: "Hello" }],
          },
        },
      ]);
      assert(retry.ok && retry.admitted, `corrected retry must succeed: ${JSON.stringify(retry)}`);
      assert(retry.runtimeErrors.length === 0, `unexpected retry runtimeErrors: ${JSON.stringify(retry.runtimeErrors)}`);
      assert(runtime.surface("s_profile_dm") !== undefined, "retried surface should mount on runtime");
      assert(hostless.admission.hasSurface("s_profile_dm"), "retried surface should now be committed in validator");
      parityLog.push("hlrt:profile_preflight_rollback=>ok");
    });
  });

  runCase("hostless.surface_runtime.rejects_reentrant_callback_call_without_state_change", () => {
    withSession(false, ({ runtime, hostless }) => {
      let innerRes: ReturnType<typeof hostless.process> | undefined;
      const unsubscribe = runtime.subscribe(() => {
        unsubscribe();
        innerRes = hostless.process([
          {
            version: "1.0",
            createSurface: {
              surfaceId: "inner",
              catalogId: BASIC_ID,
              components: [{ id: "root", component: "Text", text: "Inner" }],
            },
          },
        ]);
      });

      const outerRes = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "outer",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Outer" }],
          },
        },
      ]);
      assert(outerRes.ok && outerRes.admitted, `outer batch should succeed: ${JSON.stringify(outerRes)}`);
      assert(innerRes !== undefined, "subscriber callback should have attempted reentrant call");
      assert(!innerRes.ok && !innerRes.admitted, "reentrant hostless call must be rejected");
      assert(
        innerRes.errors.some((e) => e.code === "schema_invalid"),
        `reentrant call must return typed schema_invalid error, got ${JSON.stringify(innerRes)}`,
      );
      assert(
        runtime.surface("outer") !== undefined && hostless.admission.hasSurface("outer"),
        "outer surface must be mounted and tracked",
      );
      assert(runtime.surface("inner") === undefined, "reentrant inner surface must not mount");
      assert(!hostless.admission.hasSurface("inner"), "reentrant inner surface must not enter validator state");

      // A non-reentrant call after outer completes must succeed cleanly.
      const afterRes = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "inner",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Inner after" }],
          },
        },
      ]);
      assert(afterRes.ok && afterRes.admitted, `post-outer call for inner must succeed: ${JSON.stringify(afterRes)}`);
      assert(
        runtime.surface("inner") !== undefined && hostless.admission.hasSurface("inner"),
        "post-outer inner surface must mount and commit",
      );
      parityLog.push("hlrt:reentrant_rejected=>ok");
    });
  });

  runCase("hostless.surface_runtime.rejects_renderer_only_agent_rpc_before_mount", () => {
    withSession(false, ({ hostless, diagnostics }) => {
      const res = hostless.process([
        {
          version: "1.0",
          callRendererFunction: {
            functionCallId: "rt_rpc_1",
            callFunction: {
              "@call": "formatString",
              catalogId: BASIC_ID,
              args: { value: "hello" },
            },
          },
        },
      ]);
      assert(!res.ok && !res.admitted, "rendererOnly formatString via callRendererFunction must reject before forwarding");
      assert(
        diagnostics.some((d) => d.kind === "a2ui_error" && d.code === "schema_invalid"),
        "expected schema_invalid diagnostic for rendererOnly agent RPC",
      );
      parityLog.push(`hlrt:rpc_renderer_only=>${res.errors[0]!.code}@${res.errors[0]!.pointer}`);
    });
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    runtime: runtimeLabel,
    passed,
    failed,
    results,
    parityFingerprint: parityLog.join("|"),
  };
}
