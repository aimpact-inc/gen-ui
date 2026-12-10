import { describe, expect, test } from "nsh/test";
import basicCatalogJson from "../../node_modules/.gen-ui-upstream/a2ui/catalogs/basic/v1/catalog.json";
import standardCatalogJson from "../../catalogs/standard/catalog.json";
import {
  createHostlessRuntime,
  type CatalogDefinition,
} from "../../src/host/index.ts";
import {
  CatalogRegistry,
  SurfaceRuntime,
  type ComponentImplementation,
  type RendererDiagnostic,
} from "../../src/index.ts";

const stub: ComponentImplementation = { render: () => null as never };

function makeHostlessSession(profile = false) {
  const catalogs = [
    basicCatalogJson as unknown as CatalogDefinition,
    standardCatalogJson as unknown as CatalogDefinition,
  ];
  const registry = new CatalogRegistry();
  for (const def of catalogs) {
    const components = Object.fromEntries(
      Object.keys(def.components ?? {}).map((name) => [name, stub]),
    );
    registry.register({ definition: def as never, components });
  }
  const diagnostics: RendererDiagnostic[] = [];
  const runtime = new SurfaceRuntime({
    registry,
    profile,
    diagnostics: (d) => diagnostics.push(d),
  });
  const hostless = createHostlessRuntime(runtime, {
    catalogs,
    diagnostics: (d) => diagnostics.push(d),
  });
  return { runtime, hostless, diagnostics };
}

const BASIC_ID = basicCatalogJson.catalogId;
const STD_ID = standardCatalogJson.catalogId;

describe("hostless pre-mount A2UI v1.0 admission through the public renderer entry", () => {
  test("rejects a {messages} wrapper before mount", () => {
    const { runtime, hostless, diagnostics } = makeHostlessSession();
    const res = hostless.process({
      messages: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "hl_wrap",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Wrapped" }],
          },
        },
      ],
    });
    expect(res.ok).toBe(false);
    expect(runtime.surface("hl_wrap")).toBeUndefined();
    expect(diagnostics.some((d) => d.kind === "a2ui_error" && d.code === "schema_invalid")).toBe(true);
  });

  test("rejects nested message arrays before mount", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "hl_nested",
            catalogId: BASIC_ID,
            components: [{ id: "root", component: "Text", text: "Nested" }],
          },
        },
      ],
    ]);
    expect(res.ok).toBe(false);
    expect(runtime.surface("hl_nested")).toBeUndefined();
  });

  test("rejects non-1.0 protocol versions before mount", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      {
        version: "v0.9",
        createSurface: {
          surfaceId: "hl_v09",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: "Legacy" }],
        },
      },
    ]);
    expect(res.ok).toBe(false);
    expect(runtime.surface("hl_v09")).toBeUndefined();
  });

  test("rejects bare accessibility mixin before mount", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_a11y",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: "Hi", accessibility: { label: "Greeting" } }],
        },
      },
    ]);
    expect(res.ok).toBe(false);
    expect(runtime.surface("hl_a11y")).toBeUndefined();
  });

  test("rejects bare checks mixin before mount", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_checks",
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
    ]);
    expect(res.ok).toBe(false);
    expect(runtime.surface("hl_checks")).toBeUndefined();
  });

  test("rejects bare catalogId mixin before mount", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_cat",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: "Hi", catalogId: STD_ID }],
        },
      },
    ]);
    expect(res.ok).toBe(false);
    expect(runtime.surface("hl_cat")).toBeUndefined();
  });

  test("rejects bare metadata mixin before mount", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_meta",
          catalogId: BASIC_ID,
          components: [
            { id: "root", component: "Text", text: "Hi", metadata: { extensions: { vendor_tag: "v1" } } },
          ],
        },
      },
    ]);
    expect(res.ok).toBe(false);
    expect(runtime.surface("hl_meta")).toBeUndefined();
  });

  test("rejects bare accessibility, checks, catalogId and metadata even when declared in component schema", () => {
    const customCatalog: CatalogDefinition = {
      catalogId: "test/custom-bare/v1",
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
    const registry = new CatalogRegistry();
    registry.register({ definition: customCatalog as never, components: { CustomBox: stub } });
    const runtime = new SurfaceRuntime({ registry, profile: false, diagnostics: () => {} });
    const hostless = createHostlessRuntime(runtime, { catalogs: [customCatalog] });

    for (const bareKey of ["accessibility", "checks", "catalogId", "metadata"] as const) {
      const sid = `hl_custom_${bareKey}`;
      const res = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: sid,
            catalogId: customCatalog.catalogId,
            components: [{ id: "root", component: "CustomBox", [bareKey]: "val" }],
          },
        },
      ]);
      expect(res.ok).toBe(false);
      expect(runtime.surface(sid)).toBeUndefined();
    }
  });

  test("keeps validator state clean when a batch fails on an uncoercible version object", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      { version: "1.0", createSurface: { surfaceId: "hl_coerc", catalogId: BASIC_ID } },
      { version: JSON.parse('{"toString":0}'), createSurface: { surfaceId: "hl_coerc_2", catalogId: BASIC_ID } },
    ]);
    expect(res.ok).toBe(false);
    expect(hostless.admission.hasSurface("hl_coerc")).toBe(false);
    expect(runtime.surface("hl_coerc")).toBeUndefined();

    const retry = hostless.process([
      { version: "1.0", createSurface: { surfaceId: "hl_coerc", catalogId: BASIC_ID } },
    ]);
    expect(retry.ok).toBe(true);
    expect(hostless.admission.hasSurface("hl_coerc")).toBe(true);
    expect(runtime.surface("hl_coerc")).toBeDefined();
  });

  test("rejects renderer-forbidden data path segments like /constructor before mount", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      { version: "1.0", createSurface: { surfaceId: "hl_proto", catalogId: BASIC_ID } },
      { version: "1.0", updateDataModel: { surfaceId: "hl_proto", path: "/constructor", value: "sample" } },
    ]);
    expect(res.ok).toBe(false);
    expect(hostless.admission.hasSurface("hl_proto")).toBe(false);
    expect(runtime.surface("hl_proto")).toBeUndefined();
  });

  test("treats literal createSurface.dataModel path values as data rather than renderer pointers", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_literal_dm",
          catalogId: STD_ID,
          components: [{ id: "root", component: "Narrative", text: "hello" }],
          dataModel: { document: { path: "/api/constructor" } },
        },
      },
    ]);
    expect(res.ok).toBe(true);
    expect(res.runtimeErrors).toEqual([]);
    expect(runtime.surface("hl_literal_dm")?.dataModel.get("/document/path")).toBe("/api/constructor");
  });

  test("does not commit validator surface state when SurfaceRuntime profile preflight rejects sendDataModel", () => {
    const { runtime, hostless } = makeHostlessSession(true);
    const rejected = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_prof_dm",
          catalogId: BASIC_ID,
          sendDataModel: true,
          components: [{ id: "root", component: "Text", text: "Hello" }],
        },
      },
    ]);
    expect(rejected.ok).toBe(false);
    expect(rejected.runtimeErrors.length).toBeGreaterThan(0);
    expect(runtime.surface("hl_prof_dm")).toBeUndefined();
    expect(hostless.admission.hasSurface("hl_prof_dm")).toBe(false);

    const retry = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_prof_dm",
          catalogId: BASIC_ID,
          sendDataModel: false,
          components: [{ id: "root", component: "Text", text: "Hello" }],
        },
      },
    ]);
    expect(retry.ok).toBe(true);
    expect(retry.runtimeErrors).toEqual([]);
    expect(runtime.surface("hl_prof_dm")).toBeDefined();
    expect(hostless.admission.hasSurface("hl_prof_dm")).toBe(true);
  });

  test("rejects reentrant hostless calls from a SurfaceRuntime subscriber without state change", () => {
    const { runtime, hostless } = makeHostlessSession(false);
    let innerRes: ReturnType<typeof hostless.process> | undefined;
    const unsubscribe = runtime.subscribe(() => {
      unsubscribe();
      innerRes = hostless.process([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "hl_inner",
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
          surfaceId: "hl_outer",
          catalogId: BASIC_ID,
          components: [{ id: "root", component: "Text", text: "Outer" }],
        },
      },
    ]);
    expect(outerRes.ok).toBe(true);
    expect(innerRes?.ok).toBe(false);
    expect(innerRes?.errors[0]?.code).toBe("schema_invalid");
    expect(runtime.surface("hl_outer")).toBeDefined();
    expect(hostless.admission.hasSurface("hl_outer")).toBe(true);
    expect(runtime.surface("hl_inner")).toBeUndefined();
    expect(hostless.admission.hasSurface("hl_inner")).toBe(false);
  });

  test("admits and mounts a canonical A2UI v1.0 batch", () => {
    const { runtime, hostless } = makeHostlessSession();
    const res = hostless.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "hl_ok",
          catalogId: BASIC_ID,
          components: [
            { id: "root", component: "Column", children: ["t1"] },
            {
              id: "t1",
              component: "Text",
              "@catalogId": STD_ID,
              text: "Canonical",
              "@accessibility": { label: "Greeting" },
              "@metadata": { extensions: { vendor_ok: true } },
            },
          ],
        },
      },
    ]);
    expect(res.ok).toBe(true);
    expect(res.runtimeErrors).toEqual([]);
    expect(runtime.surface("hl_ok")).toBeDefined();
  });
});
