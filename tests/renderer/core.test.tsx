import { describe, expect, test } from "nsh/test";
import basicCatalogJson from "../../node_modules/.gen-ui-upstream/a2ui/catalogs/basic/v1/catalog.json";
import {
  CatalogRegistry,
  isComponentNode,
  SurfaceRuntime,
  unwrapProps,
  WritableBinding,
  type ActionPayload,
  type ComponentImplementation,
  type ComponentNode,
  type FunctionImplementation,
  type OutboundMessage,
  type OutboundMessageListener,
  type RendererDiagnostic,
} from "../../src/index.ts";
import { createBasicCatalogFunctions, evalFormatString, validateRegex } from "../../src/renderer/core/basic-functions.ts";
import { compileCatalog } from "../../src/renderer/core/catalog-compile.ts";
import { resolveDataPath, SurfaceDataModel } from "../../src/renderer/core/data-model.ts";
import { parseExpressionTemplate } from "../../src/renderer/core/expressions.ts";
import { MessageEngine } from "../../src/renderer/core/processor.ts";

const stub: ComponentImplementation = { render: () => null as never };
const BASIC_ID = basicCatalogJson.catalogId;

function makeBasicRuntime(options?: {
  extraFunctions?: readonly FunctionImplementation[];
  extraCatalogs?: ReadonlyArray<{ definition: Record<string, unknown>; functions?: readonly FunctionImplementation[] }>;
  onAction?: (action: ActionPayload) => void;
  outboundListener?: OutboundMessageListener;
  validationConfig?: ConstructorParameters<typeof SurfaceRuntime>[0]["validationConfig"];
}) {
  const registry = new CatalogRegistry();
  const components = Object.fromEntries(
    Object.keys(basicCatalogJson.components).map((name) => [name, stub]),
  );
  registry.register({
    definition: basicCatalogJson as never,
    components,
    functions: [...createBasicCatalogFunctions(), ...(options?.extraFunctions ?? [])],
  });
  for (const extra of options?.extraCatalogs ?? []) {
    const extraComps = Object.fromEntries(
      Object.keys((extra.definition.components as Record<string, unknown> | undefined) ?? {}).map((name) => [name, stub]),
    );
    registry.register({ definition: extra.definition as never, components: extraComps, functions: extra.functions });
  }
  const diagnostics: RendererDiagnostic[] = [];
  const runtime = new SurfaceRuntime({
    registry,
    profile: false,
    diagnostics: (d) => diagnostics.push(d),
    onAction: options?.onAction,
    outboundListener: options?.outboundListener,
    validationConfig: options?.validationConfig,
  });
  return { runtime, diagnostics };
}

describe("gen-ui A2UI v1.0 renderer core", () => {
  test("data model handles RFC 6901 escapes, auto-vivification, null deletion and forbidden segments", () => {
    const model = new SurfaceDataModel({
      "a/b": { "c~d": "orig" },
      "m~0": "v0",
      "m/1": "v1",
      "m~1": "v2",
      "m/0": "v3",
      items: ["a", "b", "c"],
      user: { name: "Ada", bio: "eng" },
    });

    model.set("/a~1b/c~0d", "escaped");
    model.set("/m~00", "u0").set("/m~11", "u1").set("/m~01", "u2").set("/m~10", "u3");
    expect(model.get("/a~1b/c~0d")).toBe("escaped");
    expect([model.get("/m~00"), model.get("/m~11"), model.get("/m~01"), model.get("/m~10")]).toEqual(["u0", "u1", "u2", "u3"]);

    // Empty pointer tokens stay distinct; identical primitive writes do not notify.
    let notified = 0;
    model.subscribe("/foo/", () => { notified += 1; });
    model.set("/foo/", "bar");
    model.set("/foo/", "bar");
    expect(model.get("/foo")).toEqual({ "": "bar" });
    expect(notified).toBe(1);

    // Auto-vivification picks list vs object based on next segment.
    model.set("/nested/0/title", "first");
    expect(Array.isArray(model.get("/nested"))).toBe(true);
    expect(model.get("/nested/0/title")).toBe("first");

    // Deleting a key removes it without vivifying missing parents; array null preserves index.
    model.set("/user/bio", null);
    expect(model.get("/user")).toEqual({ name: "Ada" });
    model.set("/missing/deep/key", null);
    expect(model.get("/missing")).toBeUndefined();
    model.set("/items/1", null);
    expect(model.get("/items")).toEqual(["a", undefined, "c"]);

    // Leading zeros, non-numeric array indices, write through primitive and prototype segments fail.
    expect(() => model.set("/items/01", "x")).toThrow();
    expect(() => model.set("/items/bad", "x")).toThrow();
    expect(() => model.set("/user/name/sub", "x")).toThrow();
    for (const forbidden of ["/__proto__/x", "/constructor", "/a/prototype"]) {
      expect(() => model.get(forbidden)).toThrow();
      expect(() => model.set(forbidden, 1)).toThrow();
    }

    // Root replacement and root deletion reset cleanly without notifying unrelated absent subscribers.
    let unrelated = 0;
    model.subscribe("/unrelated", () => { unrelated += 1; });
    model.set("/", { fresh: 1 });
    expect(model.get("/")).toEqual({ fresh: 1 });
    expect(unrelated).toBe(0);
    model.set("/", null);
    expect(model.get("/")).toEqual({});
  });

  test("updates the whole JSON data model and leaves absent array slots untouched", () => {
    const { runtime } = makeBasicRuntime();
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_model", catalogId: BASIC_ID,
      dataModel: { items: ["A"], parent: null },
      components: [
        { id: "root", component: "List", children: { componentId: "item", path: "/items" } },
        { id: "item", component: "Text", text: { "@path": "." } },
      ],
    } }]);
    const update = (value: unknown, path?: string) => runtime.process([{
      version: "1.0", updateDataModel: { surfaceId: "s_model", path, value },
    }]);
    const model = runtime.surface("s_model")!.dataModel;
    update(null, "/items/3");
    expect(runtime.root("s_model")?.props.children).toHaveLength(1);
    update(null, "/items/0");
    expect(model.get("/items")).toHaveLength(1);
    expect(model.get("/items/0")).toBeUndefined();
    expect(update("empty key", "/parent/")).toEqual([]);
    expect(model.get("/parent")).toEqual({ "": "empty key" });
    expect(update(["new root"])).toEqual([]);
    expect(model.get("/0")).toBe("new root");
    expect(update(false, "/")).toEqual([]);
    expect(model.get("/")).toBe(false);
  });

  test("rejects a malformed surface operation body before applying it", () => {
    const { runtime } = makeBasicRuntime();
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_body", catalogId: BASIC_ID,
      components: [{ id: "root", component: "TextField", label: "Draft", value: { "@path": "/draft" } }],
    } }]);
    expect(runtime.write("s_body", runtime.root("s_body")!.props.value, "unsent")).toEqual({ ok: true });
    for (const path of [null, 7, "draft", "/a~2"]) {
      expect(runtime.process([{ version: "1.0", updateDataModel: { surfaceId: "s_body", path, value: "server edit" } }]))
        .toMatchObject([{ error: { code: "VALIDATION_FAILED", surfaceId: "s_body" } }]);
    }
    expect(runtime.surface("s_body")!.dataModel.get("/")).toEqual({ draft: "unsent" });
    expect(runtime.process([{ version: "1.0", updateDataModel: { surfaceId: "s_body", path: "", value: { draft: "root" } } }])).toEqual([]);
    expect(runtime.surface("s_body")!.dataModel.get("/draft")).toBe("root");

    for (const [field, value] of [["catalogId", 7], ["sendDataModel", "yes"], ["dataModel", [1]], ["unknown", 1]] as const) {
      expect(runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_bad", catalogId: BASIC_ID, [field]: value } }]))
        .toMatchObject([{ error: { code: "VALIDATION_FAILED", surfaceId: "s_bad" } }]);
      expect(runtime.surface("s_bad")).toBeUndefined();
    }
    expect(runtime.process([{ version: "1.0", deleteSurface: { surfaceId: "s_body", extra: true } }]))
      .toMatchObject([{ error: { code: "VALIDATION_FAILED", surfaceId: "s_body" } }]);
    expect(runtime.surface("s_body")).toBeDefined();
  });

  test("path resolution resolves relative, dot, empty and trailing-slash contexts", () => {
    expect(resolveDataPath("name", "/user")).toBe("/user/name");
    expect(resolveDataPath("address/city", "/user/")).toBe("/user//address/city");
    expect(resolveDataPath("/list/0", "/user")).toBe("/list/0");
    expect(resolveDataPath("", "/user/")).toBe("/user/");
    expect(resolveDataPath(".", "/user")).toBe("/user");
    expect(resolveDataPath(".", "/")).toBe("/");
  });

  test("template children iterate arrays and maps, evaluate @index with offset, and error outside loops", () => {
    const { runtime, diagnostics } = makeBasicRuntime();
    runtime.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_tpl",
          catalogId: BASIC_ID,
          dataModel: {
            entries: { first: { name: "Alpha" }, second: { name: "Beta" } },
          },
          components: [
            { id: "root", component: "Column", children: ["list", "bad_index"] },
            { id: "list", component: "List", children: { componentId: "row", path: "/entries" } },
            {
              id: "row",
              component: "Text",
              text: { "@call": "formatString", args: { value: "${@index(offset: 1)}:${name}" } },
            },
            { id: "bad_index", component: "Text", text: { "@call": "@index", args: {} } },
          ],
        },
      },
    ]);

    const root = runtime.root("s_tpl")!;
    expect(isComponentNode(root)).toBe(true);
    const [listNode] = root.props.children as ComponentNode[];
    const rows = listNode!.props.children as ComponentNode[];
    expect(rows.map((r) => unwrapProps(r.props).text)).toEqual(["1:Alpha", "2:Beta"]);
    expect(rows.map((r) => r.dataPath)).toEqual(["/entries/first", "/entries/second"]);
    expect(diagnostics.some((d) => d.kind === "a2ui_error" && d.code === "EXPRESSION_ERROR" && d.message.includes("@index"))).toBe(true);

    // Shrinking collection disposes removed row nodes.
    const removedRow = rows[1]!;
    runtime.process([
      { version: "1.0", updateDataModel: { surfaceId: "s_tpl", path: "/entries", value: { first: { name: "Alpha" } } } },
    ]);
    const updatedRows = ((runtime.root("s_tpl")!.props.children as ComponentNode[])[0]!.props.children) as ComponentNode[];
    expect(updatedRows).toHaveLength(1);
    expect(removedRow.disposed).toBe(true);
  });

  test("two-way bindings, DynamicBoolean coercion, and @@ literal key unescaping follow v1.0 rules", () => {
    const customCatalog = {
      catalogId: "test/custom/v1",
      protocolVersion: "1.0",
      components: {
        Probe: {
          type: "object",
          properties: {
            component: { const: "Probe" },
            details: { type: "object" },
          },
          required: ["component"],
        },
      },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition: customCatalog }] });
    runtime.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_bind",
          catalogId: BASIC_ID,
          dataModel: { flag: "True", name: "Ada" },
          components: [
            { id: "root", component: "Column", children: ["cb", "probe", "literal_txt"] },
            { id: "cb", component: "CheckBox", label: "Agree", value: { "@path": "/flag" } },
            {
              id: "probe",
              component: "Probe",
              "@catalogId": "test/custom/v1",
              details: { "@@path": "/literal/not/bound", "@@metadata": "ok", path: "plain", call: "plain" },
            },
            { id: "literal_txt", component: "Text", text: "Fixed" },
          ],
        },
      },
    ]);

    const [cb, probe, literalTxt] = runtime.root("s_bind")!.props.children as ComponentNode[];
    expect(cb!.props.value instanceof WritableBinding).toBe(true);
    expect(unwrapProps(cb!.props).value).toBe(true);
    expect(unwrapProps(probe!.props).details).toEqual({
      "@path": "/literal/not/bound",
      "@metadata": "ok",
      path: "plain",
      call: "plain",
    });

    // Non-writable literal prop fails write cleanly.
    expect(runtime.write("s_bind", literalTxt!.props.text, "Other")).toEqual({ ok: false, reason: "not_writable" });

    // Coercion table across string, number, null, and ValidationResult.
    for (const [raw, expected] of [
      ["FALSE", false],
      ["other", false],
      [-3, true],
      [0, false],
      [null, false],
      [{ valid: false, message: "Bad" }, false],
      [{ valid: true }, true],
    ] as const) {
      runtime.process([{ version: "1.0", updateDataModel: { surfaceId: "s_bind", path: "/flag", value: raw } }]);
      const refreshed = (runtime.root("s_bind")!.props.children as ComponentNode[])[0]!;
      expect(unwrapProps(refreshed.props).value).toBe(expected);
    }
  });

  test("expression parser and basic functions cover escaping, formatting, regex dialect and logical coercion", () => {
    expect(parseExpressionTemplate("\\${lit} ${/user/name} ${add(a: -5, b: 1.5e2)}")).toEqual([
      "${lit} ",
      { path: "/user/name" },
      " ",
      { call: "add", args: { a: -5, b: 150 }, returnType: "any" },
    ]);
    expect(parseExpressionTemplate("${trueish} ${nullß}")).toEqual([{ path: "trueish" }, " ", { path: "nullß" }]);
    expect(() => parseExpressionTemplate("hello ${world")).toThrow(/Unclosed/);
    expect(() => parseExpressionTemplate("${foo-bar()}")).toThrow(/Invalid function name/);
    expect(() => parseExpressionTemplate("${add(: 1)}")).toThrow(/argument name/);

    const { runtime, diagnostics } = makeBasicRuntime();
    runtime.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_fn",
          catalogId: BASIC_ID,
          dataModel: { email: "bad", ok: true, count: 1, date: "2026-09-04T12:00:00Z", amount: 1234.5 },
          components: [
            { id: "root", component: "Column", children: ["d", "c", "p", "and_t", "or_t", "not_t", "re_ok", "re_nl", "re_bad"] },
            { id: "d", component: "Text", text: { "@call": "formatDate", args: { value: { "@path": "/date" }, format: "yyyy-MM-dd" } } },
            { id: "c", component: "Text", text: { "@call": "formatCurrency", args: { value: { "@path": "/amount" }, currency: "USD", decimals: 2 } } },
            { id: "p", component: "Text", text: { "@call": "pluralize", args: { value: { "@path": "/count" }, one: "1 item", other: "many" } } },
            {
              id: "and_t",
              component: "Text",
              text: { "@call": "and", args: { values: [{ "@call": "email", args: { value: { "@path": "/email" } } }, { "@path": "/ok" }] } },
            },
            {
              id: "or_t",
              component: "Text",
              text: { "@call": "or", args: { values: [{ "@call": "email", args: { value: { "@path": "/email" } } }, { "@path": "/ok" }] } },
            },
            {
              id: "not_t",
              component: "Text",
              text: { "@call": "not", args: { value: { "@call": "email", args: { value: { "@path": "/email" } } } } },
            },
            { id: "re_ok", component: "Text", text: { "@call": "regex", args: { value: "😀", pattern: "^.$" } } },
            { id: "re_nl", component: "Text", text: { "@call": "regex", args: { value: "abc\n", pattern: "^abc$" } } },
            { id: "re_bad", component: "Text", text: { "@call": "regex", args: { value: "aa", pattern: "(a)\\1" } } },
          ],
        },
      },
    ]);

    const kids = runtime.root("s_fn")!.props.children as ComponentNode[];
    const vals = kids.map((k) => unwrapProps(k.props).text);
    expect(vals.slice(0, 8)).toEqual(["2026-09-04", "$1,234.50", "1 item", false, true, true, { valid: true }, { valid: false, code: "INVALID_FORMAT", message: "Value does not match the required pattern.", severity: "error" }]);
    expect(diagnostics.some((d) => d.kind === "a2ui_error" && d.message.includes("UNSUPPORTED_SYNTAX"))).toBe(true);
  });

  test("regex uses the pinned dialect and code-point budgets", () => {
    for (const [pattern, value] of [
      ["^(a{1,2}){1,2}$", "aaa"],
      ["^(a+)?$", "aaa"],
      ["^(?:a|b)+$", "abb"],
      ["^a+b+a+$", "aba"],
      ["^.+$", "😀".repeat(4096)],
    ] as const) expect(validateRegex(value, pattern).valid).toBe(true);
    for (const pattern of ["(a+)+", "(?:a|ab)*", "[a-z]+(?=a)a+", "(\\d+)\\s*\\d+", "\\cA", "(?i:a)", "a".repeat(257)]) {
      expect(() => validateRegex("aaa", pattern)).toThrow();
    }
    expect(validateRegex("😀".repeat(4097), "^.+$")).toEqual({ valid: false });
  });

  test("validates a full updateComponents batch before changing the surface", () => {
    const { runtime } = makeBasicRuntime({ validationConfig: {} });
    const base = { id: "root", component: "Text", text: "original" };
    runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_batch", catalogId: BASIC_ID, components: [base] } }]);
    for (const [components, code] of [
      [[{ ...base, text: "changed" }, null], "VALIDATION_FAILED"],
      [[{ ...base, text: 7 }], "VALIDATION_FAILED"],
      [[{ id: "root", component: "Column", children: ["missing"] }], "INTEGRITY_ERROR"],
      [[base, { ...base, id: "orphan" }], "INTEGRITY_ERROR"],
      [[{ id: "root", component: "Unknown" }], "VALIDATION_FAILED"],
    ] as const) {
      expect(runtime.process([{ version: "1.0", updateComponents: { surfaceId: "s_batch", components } }])[0])
        .toMatchObject({ error: { code, surfaceId: "s_batch" } });
      expect(runtime.instance("s_batch", "root")).toEqual(base);
    }
    const children = [{ id: "child", component: "Text", text: "progressive" }] as const;
    const relaxed = makeBasicRuntime({ validationConfig: { allowMissingRoot: true, allowOrphanComponents: true } }).runtime;
    expect(relaxed.process([{ version: "1.0", createSurface: { surfaceId: "s_progressive", catalogId: BASIC_ID, components: children } }])).toEqual([]);
    expect(relaxed.instance("s_progressive", "child")).toEqual(children[0]);
  });

  test("enforces allowedChildren and allowedParents on the root-reachable tree after each batch", () => {
    const leaf = (name: string, extra: Record<string, unknown> = {}) => ({
      type: "object", properties: { component: { const: name } }, ...extra,
    });
    const box = (name: string, extra: Record<string, unknown> = {}) => ({
      type: "object", properties: { component: { const: name }, child: { $ref: "common_types.json#/$defs/ComponentId" } }, ...extra,
    });
    const definition = {
      catalogId: "test/composition/v1", protocolVersion: "1.0",
      components: {
        Unused: null,
        Box: box("Box", { allowedChildren: ["Other"] }),
        Holder: box("Holder"),
        Leaf: leaf("Leaf"),
        Picky: leaf("Picky", { allowedParents: ["Other"] }),
        Page: box("Page"),
        Slot: box("Slot", { allowedChildren: ["Label"] }),
        Label: leaf("Label"),
        Tag: leaf("Tag"),
        Badge: leaf("Badge", { allowedParents: ["Page"] }),
      },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition }] });
    const create = (surfaceId: string, components: readonly Record<string, unknown>[]) =>
      runtime.process([{ version: "1.0", createSurface: { surfaceId, catalogId: definition.catalogId, components } }]);
    for (const [surfaceId, components, code] of [
      ["s_child", [{ id: "root", component: "Box", child: "leaf" }, { id: "leaf", component: "Leaf" }], "UNALLOWED_CHILD"],
      ["s_parent", [{ id: "root", component: "Holder", child: "picky" }, { id: "picky", component: "Picky" }], "UNALLOWED_PARENT"],
      ["s_root", [{ id: "root", component: "Picky" }], "UNALLOWED_PARENT"],
    ] as const) {
      expect(create(surfaceId, components)).toMatchObject([{ error: { code, surfaceId } }]);
      expect(runtime.surface(surfaceId)).toBeUndefined();
    }
    expect(create("s_later", [{ id: "root", component: "Box", child: "later" }])).toEqual([]);
    expect(runtime.process([{ version: "1.0", updateComponents: { surfaceId: "s_later", components: [{ id: "later", component: "Leaf" }] } }]))
      .toMatchObject([{ error: { code: "UNALLOWED_CHILD", surfaceId: "s_later" } }]);

    const update = (target: SurfaceRuntime, surfaceId: string, components: readonly Record<string, unknown>[]) =>
      target.process([{ version: "1.0", updateComponents: { surfaceId, components } }]);
    const tolerant = makeBasicRuntime({ extraCatalogs: [{ definition }], validationConfig: { allowOrphanComponents: true } }).runtime;
    for (const target of [runtime, tolerant]) {
      for (const [surfaceId, slot, replacement] of [["s_reparent_child", "Slot", "Tag"], ["s_reparent_parent", "Holder", "Badge"]] as const) {
        expect(target.process([{ version: "1.0", createSurface: { surfaceId, catalogId: definition.catalogId, components: [
          { id: "root", component: "Page", child: "old" }, { id: "old", component: slot, child: "item" }, { id: "item", component: "Label" },
        ] } }])).toEqual([]);
        expect(update(target, surfaceId, [{ id: "root", component: "Page", child: "item" }, { id: "item", component: replacement }])).toEqual([]);
        expect(target.instance(surfaceId, "root")).toMatchObject({ child: "item" });
        expect(target.instance(surfaceId, "item")).toMatchObject({ component: replacement });
      }
    }
    const detached = [{ id: "root", component: "Page" }, { id: "slot", component: "Slot", child: "tag" }, { id: "tag", component: "Tag" }];
    expect(create("s_attach", detached)).toEqual([]);
    expect(update(runtime, "s_attach", [{ id: "root", component: "Page", child: "slot" }]))
      .toMatchObject([{ error: { code: "UNALLOWED_CHILD", surfaceId: "s_attach" } }]);
    expect(runtime.instance("s_attach", "root")).toEqual(detached[0]);
    const strict = makeBasicRuntime({ extraCatalogs: [{ definition }], validationConfig: {} }).runtime;
    expect(strict.process([{ version: "1.0", createSurface: { surfaceId: "s_masked", catalogId: definition.catalogId, components: [
      { id: "root", component: "Box", child: "leaf" }, { id: "leaf", component: "Leaf" }, { id: "stray", component: "Leaf" },
    ] } }])).toMatchObject([{ error: { code: "UNALLOWED_CHILD", surfaceId: "s_masked" } }]);
  });

  test("validates and retains createSurface metadata and reports its changes", () => {
    const { runtime } = makeBasicRuntime();
    const create = (surfaceId: string, metadata: unknown) =>
      runtime.process([{ version: "1.0", createSurface: { surfaceId, catalogId: BASIC_ID, metadata } }]);
    for (const [surfaceId, metadata] of [["s_meta_key", { foo: 1 }], ["s_meta_ext", { extensions: { "1bad": true } }]] as const) {
      expect(create(surfaceId, metadata)).toMatchObject([{ error: { code: "VALIDATION_FAILED", surfaceId } }]);
      expect(runtime.surface(surfaceId)).toBeUndefined();
    }
    expect(create("s_meta", { extensions: { com_example_trace: "trace-1" } })).toEqual([]);
    const surface = runtime.surface("s_meta")!;
    expect(surface.metadata).toEqual({ extensions: { com_example_trace: "trace-1" } });
    const changes: unknown[] = [];
    surface.onMetadataChanged.subscribe((metadata) => changes.push(metadata));
    surface.metadata = { extensions: { com_example_trace: "trace-1" } };
    surface.metadata = { extensions: { com_example_trace: "trace-2" } };
    expect(changes).toEqual([{ extensions: { com_example_trace: "trace-2" } }]);
    expect(() => { surface.metadata = { foo: 1 } as never; }).toThrow();
  });

  test("creates surfaces without a default catalog when the component names its catalog", () => {
    const { runtime } = makeBasicRuntime();
    const errors = runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_explicit",
      components: [{ id: "root", component: "Text", "@catalogId": BASIC_ID, text: "visible" }],
    } }]);
    expect(errors).toEqual([]);
    expect(runtime.surface("s_explicit")?.catalogId).toBeUndefined();
    expect(runtime.root("s_explicit")?.props.text).toBe("visible");
  });

  test("sibling fields resolve the same local $def and a self-referencing $def terminates", () => {
    const definition = {
      catalogId: "test/split/v1",
      protocolVersion: "1.0",
      $defs: {
        Pane: { $ref: "common_types.json#/$defs/Child" },
        Loop: { type: "object", properties: { next: { $ref: "#/$defs/Loop" } } },
      },
      components: {
        Split: { type: "object", properties: {
          component: { const: "Split" },
          panes: { type: "object", properties: { left: { $ref: "#/$defs/Pane" }, right: { $ref: "#/$defs/Pane" } } },
          loop: { $ref: "#/$defs/Loop" },
        } },
        Leaf: { type: "object", properties: { component: { const: "Leaf" } } },
      },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition }], validationConfig: {} });
    expect(runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_split", catalogId: definition.catalogId, components: [
      { id: "root", component: "Split", panes: { left: "l", right: "r" } },
      { id: "l", component: "Leaf" },
      { id: "r", component: "Leaf" },
    ] } }])).toEqual([]);
  });

  test("a property declared by several allOf branches keeps the child schema of every branch", () => {
    const definition = {
      catalogId: "test/split-allof/v1",
      protocolVersion: "1.0",
      $defs: {
        Base: { type: "object", properties: { slot: { type: "string" } } },
        WithChild: { allOf: [{ $ref: "#/$defs/Base" }, { type: "object", properties: { slot: { $ref: "common_types.json#/$defs/Child" } } }] },
        WithCaption: { allOf: [{ $ref: "#/$defs/Base" }, { type: "object", properties: { caption: { type: "string" } } }] },
      },
      components: {
        Split: { allOf: [
          { type: "object", properties: { component: { const: "Split" } } },
          { $ref: "#/$defs/WithChild" },
          { $ref: "#/$defs/WithCaption" },
        ] },
        Leaf: { type: "object", properties: { component: { const: "Leaf" } } },
      },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition }], validationConfig: {} });
    expect(runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_split_allof", catalogId: definition.catalogId, components: [
      { id: "root", component: "Split", slot: "leaf", caption: "ok" },
      { id: "leaf", component: "Leaf" },
    ] } }])).toEqual([]);
  });

  test("a local $defs key escaped as an RFC 6901 token resolves to a child node", () => {
    const definition = {
      catalogId: "test/escaped-def/v1",
      protocolVersion: "1.0",
      $defs: { "slot/name": { $ref: "common_types.json#/$defs/ComponentId" } },
      components: {
        Holder: { type: "object", properties: { component: { const: "Holder" }, slot: { $ref: "#/$defs/slot~1name" } } },
        Leaf: { type: "object", properties: { component: { const: "Leaf" } } },
      },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition }], validationConfig: {} });
    expect(runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_escaped_def", catalogId: definition.catalogId, components: [
      { id: "root", component: "Holder", slot: "leaf" },
      { id: "leaf", component: "Leaf" },
    ] } }])).toEqual([]);
  });

  test("object and array prop plans merge fields from $ref, allOf and sibling keywords", () => {
    const child = { $ref: "common_types.json#/$defs/Child" };
    const definition = {
      catalogId: "test/grid-merge/v1",
      protocolVersion: "1.0",
      $defs: {
        Top: { type: "object", properties: { top: child } },
        Base: { type: "object", properties: {
          panes: { type: "object", properties: { left: child } },
          rows: { type: "array", items: { type: "object", properties: { a: child } } },
        } },
        Extension: { type: "object", properties: {
          panes: { $ref: "#/$defs/Top", allOf: [{ type: "object", properties: { bottom: child } }], properties: { right: child } },
          rows: { type: "array", items: { type: "object", properties: { b: child } } },
        } },
      },
      components: {
        Grid: { allOf: [
          { type: "object", properties: { component: { const: "Grid" } } },
          { $ref: "#/$defs/Base" },
          { $ref: "#/$defs/Extension" },
        ] },
        Leaf: { type: "object", properties: { component: { const: "Leaf" } } },
      },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition }], validationConfig: {} });
    const leaves = ["l", "t", "bo", "r", "a", "b"];
    expect(runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_grid_merge", catalogId: definition.catalogId, components: [
      { id: "root", component: "Grid", panes: { left: "l", top: "t", bottom: "bo", right: "r" }, rows: [{ a: "a", b: "b" }] },
      ...leaves.map((id) => ({ id, component: "Leaf" })),
    ] } }])).toEqual([]);
  });

  test("checks prefer the result message and fall back to the rule message", () => {
    const { runtime } = makeBasicRuntime({ extraFunctions: [{
      name: "checkMessage",
      execute: (args) => args.explicit ? { valid: false, message: "failed check" } : { valid: false },
    }] });
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_checks", catalogId: BASIC_ID,
      components: [{ id: "root", component: "TextField", label: "Entry", value: "", "@checks": [
        { condition: { "@call": "checkMessage", args: { explicit: true } }, message: "overridden" },
        { condition: { "@call": "checkMessage" }, message: "fallback" },
      ] }],
    } }]);
    expect(runtime.root("s_checks")?.props.validationErrors).toEqual(["failed check", "fallback"]);
  });

  test("Basic openUrl opens only http: and https: URLs", () => {
    const opened: string[] = [];
    const openUrl = createBasicCatalogFunctions({ onOpenUrl: (url) => { opened.push(url); } }).filter((fn) => fn.name === "openUrl");
    const { runtime, diagnostics } = makeBasicRuntime({ extraFunctions: openUrl });
    const button = (id: string, url: string) => ({
      id, component: "Button", child: "label", action: { functionCall: { "@call": "openUrl", args: { url } } },
    });
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_url", catalogId: BASIC_ID,
      components: [
        { id: "root", component: "Column", children: ["ftp", "web"] },
        button("ftp", "ftp://example.org/docs"),
        button("web", "https://example.org/docs"),
        { id: "label", component: "Text", text: "Open" },
      ],
    } }]);
    runtime.invokeAction("s_url", "ftp", "action", { userActivation: true });
    runtime.invokeAction("s_url", "web", "action", { userActivation: true });
    expect(opened).toEqual(["https://example.org/docs"]);
    expect(diagnostics).toMatchObject([{ kind: "a2ui_error", surfaceId: "s_url", code: "EXECUTION_ERROR" }]);
  });

  test("outboundListener carries action and surface error envelopes with opted-in transport data", () => {
    const outbound: OutboundMessage[] = [];
    const metadata: unknown[] = [];
    const actions: ActionPayload[] = [];
    const { runtime } = makeBasicRuntime({
      onAction: (action) => actions.push(action),
      outboundListener: (message, transport) => { outbound.push(message); metadata.push(transport); },
    });
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_outbound", catalogId: BASIC_ID, sendDataModel: true, dataModel: { draft: "Ada" },
      components: [
        { id: "root", component: "Button", child: "label", action: { event: { name: "submit" } } },
        { id: "label", component: "Text", text: "Submit" },
      ],
    } }]);
    runtime.invokeAction("s_outbound", "root", "action", { metadata: { extensions: { com_test: true } } });
    expect(actions).toHaveLength(1);
    expect(outbound).toEqual([{ version: "1.0", action: actions[0] }]);
    runtime.surface("s_outbound")?.dataModel.set("/draft", "edited");
    runtime.invokeAction("s_outbound", "root", "action", { metadata: { invalid: true } });
    expect(outbound[1]).toMatchObject({ version: "1.0", error: { code: "VALIDATION_FAILED", surfaceId: "s_outbound" } });
    expect(metadata).toEqual(["Ada", "edited"].map((draft) => ({
      a2uiRendererDataModel: { version: "1.0", surfaces: { s_outbound: { draft } } },
    })));
  });

  test("deleting a surface invalidates its revision and settles pending actions", async () => {
    const outbound: OutboundMessage[] = [];
    const definition = {
      catalogId: "test/remote/v1", protocolVersion: "1.0",
      functions: { remote: { type: "object" } },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition }], outboundListener: (m) => outbound.push(m) });
    const create = (label: string) => ({ version: "1.0", createSurface: {
      surfaceId: "s_recreate", catalogId: BASIC_ID,
      components: [
        { id: "root", component: "Button", child: "label", action: {
          functionCall: { "@call": "remote", catalogId: definition.catalogId },
        } },
        { id: "label", component: "Text", text: label },
      ],
    } });
    runtime.process([create("first")]);
    const oldRoot = runtime.root("s_recreate")!;
    const oldVersion = runtime.surfaceVersion("s_recreate");
    const pending = runtime.invokeAction("s_recreate", "root");
    expect(outbound).toHaveLength(1);
    runtime.process([{ version: "1.0", deleteSurface: { surfaceId: "s_recreate" } }, create("second")]);
    expect(runtime.surfaceVersion("s_recreate")).toBeGreaterThan(oldVersion);
    expect(oldRoot.disposed).toBe(true);
    const settled = await Promise.race([
      Promise.resolve(pending).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10)),
    ]);
    expect(settled).toBe(true);
  });

  test("agent RPC enforces caller and argument schemas and settles resolved results", async () => {
    const outbound: OutboundMessage[] = [];
    let sideEffects = 0;
    const definition = {
      catalogId: "test/agent/v1", protocolVersion: "1.0",
      functions: {
        echo: { allowedCallers: "rendererOrAgent", properties: { args: {
          type: "object", properties: { value: { type: "string" }, side: {} }, required: ["value"],
        } } },
        bump: { allowedCallers: "agentOnly" },
        privateFn: {},
        gesture: { requiresUserActivation: true },
        template: { allowedCallers: "agentOnly" },
      },
    };
    const { runtime } = makeBasicRuntime({ extraCatalogs: [{ definition, functions: [
      { name: "echo", execute: async (args) => args.value },
      { name: "bump", execute: () => { sideEffects += 1; } },
      { name: "privateFn", allowedCallers: "rendererOrAgent", execute: () => "private" },
      { name: "gesture", execute: () => "gesture" },
      { name: "template", execute: (args, context) => evalFormatString(args.value, context) },
    ] }], outboundListener: (m) => outbound.push(m) });
    const catalogId = definition.catalogId;
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_agent", catalogId, dataModel: { title: "Ada" },
    } }]);
    const call = (functionCallId: string, name: string, args: Record<string, unknown>, id = catalogId) => ({
      version: "1.0", callRendererFunction: { surfaceId: "s_agent", functionCallId, callFunction: { "@call": name, catalogId: id, args } },
    });
    runtime.process([
      call("basic-default", "formatNumber", { value: 123 }, BASIC_ID),
      call("missing-arg", "echo", {}),
      call("nested-private", "echo", { value: { "@call": "bump" }, side: [{ "@call": "privateFn" }] }),
      call("nested-activation", "echo", { value: { "@call": "gesture" } }),
      call("template-private", "template", { value: "${bump()} ${privateFn()}" }),
      call("async-resolved", "echo", { value: { "@path": "/title" } }),
      { version: "1.0", updateDataModel: { surfaceId: "s_agent", path: "/title", value: "Later" } },
    ]);
    const refused = ["basic-default", "missing-arg", "nested-private", "nested-activation", "template-private"];
    for (const id of refused) {
      expect(outbound.find((m) => "rendererFunctionResponse" in m && m.rendererFunctionResponse.functionCallId === id))
        .toMatchObject({ rendererFunctionResponse: { error: { code: "INVALID_FUNCTION_CALL" } } });
    }
    expect(sideEffects).toBe(0);
    expect(outbound).toHaveLength(refused.length);
    await Promise.resolve();
    expect(outbound[refused.length]).toEqual({ version: "1.0", rendererFunctionResponse: { functionCallId: "async-resolved", value: "Ada" } });
  });

  test("agent RPC applies every fragment of function args split across $ref, allOf and sibling properties", () => {
    const outbound: OutboundMessage[] = [];
    const definition = {
      catalogId: "test/split-args/v1", protocolVersion: "1.0",
      $defs: { PickBase: { properties: { args: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } } } },
      functions: { pick: {
        allowedCallers: "rendererOrAgent",
        $ref: "#/$defs/PickBase",
        allOf: [{ properties: { args: { properties: { b: { type: "number" } } } } }],
        properties: { args: { properties: { c: { type: "string", maxLength: 3 } } } },
      } },
    };
    const { runtime } = makeBasicRuntime({
      extraCatalogs: [{ definition, functions: [{ name: "pick", execute: (args) => args.a }] }],
      outboundListener: (m) => outbound.push(m),
    });
    runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_split_args", catalogId: definition.catalogId } }]);
    runtime.process(([
      ["missing-a", { b: 1, c: "x" }],
      ["bad-b", { a: "x", b: "no", c: "x" }],
      ["bad-c", { a: "x", b: 1, c: "long" }],
      ["ok", { a: "x", b: 1, c: "x" }],
    ] as const).map(([functionCallId, args]) => ({
      version: "1.0", callRendererFunction: { surfaceId: "s_split_args", functionCallId, callFunction: {
        "@call": "pick", catalogId: definition.catalogId, args,
      } },
    })));
    expect(outbound.map((m) => "rendererFunctionResponse" in m ? m.rendererFunctionResponse : m)).toMatchObject([
      { functionCallId: "missing-a", error: { code: "INVALID_FUNCTION_CALL" } },
      { functionCallId: "bad-b", error: { code: "INVALID_FUNCTION_CALL" } },
      { functionCallId: "bad-c", error: { code: "INVALID_FUNCTION_CALL" } },
      { functionCallId: "ok", value: "x" },
    ]);
  });

  test("agent RPC resolves each split args fragment's local $defs against that fragment", () => {
    const outbound: OutboundMessage[] = [];
    const definition = {
      catalogId: "test/split-args-root/v1", protocolVersion: "1.0",
      functions: { greet: {
        allowedCallers: "rendererOrAgent",
        allOf: [{ properties: { args: { maxProperties: 1 } } }],
        properties: { args: { type: "object", $defs: { Name: { type: "string" } }, properties: { name: { $ref: "#/$defs/Name" } } } },
      } },
    };
    const { runtime } = makeBasicRuntime({
      extraCatalogs: [{ definition, functions: [{ name: "greet", execute: (args) => args.name }] }],
      outboundListener: (m) => outbound.push(m),
    });
    runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_split_args_root", catalogId: definition.catalogId } }]);
    runtime.process(([
      ["ok", { name: "Ada" }],
      ["bad-name", { name: 1 }],
      ["too-many", { name: "Ada", extra: "x" }],
    ] as const).map(([functionCallId, args]) => ({
      version: "1.0", callRendererFunction: { surfaceId: "s_split_args_root", functionCallId, callFunction: {
        "@call": "greet", catalogId: definition.catalogId, args,
      } },
    })));
    expect(outbound.map((m) => "rendererFunctionResponse" in m ? m.rendererFunctionResponse : m)).toMatchObject([
      { functionCallId: "ok", value: "Ada" },
      { functionCallId: "bad-name", error: { code: "INVALID_FUNCTION_CALL" } },
      { functionCallId: "too-many", error: { code: "INVALID_FUNCTION_CALL" } },
    ]);
  });

  test("agent RPC validates written arguments against their Dynamic wire schema before resolving them", () => {
    const outbound: OutboundMessage[] = [];
    const definition = {
      catalogId: "test/truth/v1", protocolVersion: "1.0",
      functions: { truth: { allowedCallers: "rendererOrAgent", properties: { args: {
        type: "object", properties: { value: { $ref: "common_types.json#/$defs/DynamicBoolean" } }, required: ["value"],
      } } } },
    };
    const { runtime } = makeBasicRuntime({
      extraCatalogs: [{ definition, functions: [{ name: "truth", execute: (args) => args.value }] }],
      outboundListener: (m) => outbound.push(m),
    });
    runtime.process([{ version: "1.0", createSurface: { surfaceId: "s_truth", catalogId: definition.catalogId, dataModel: { flag: "True" } } }]);
    runtime.process([["string", "true"], ["literal", true], ["bound", { "@path": "/flag" }]].map(([functionCallId, value]) => ({
      version: "1.0", callRendererFunction: { surfaceId: "s_truth", functionCallId, callFunction: {
        "@call": "truth", catalogId: definition.catalogId, args: { value },
      } },
    })));
    expect(outbound.map((m) => "rendererFunctionResponse" in m ? m.rendererFunctionResponse : m)).toMatchObject([
      { functionCallId: "string", error: { code: "INVALID_FUNCTION_CALL" } },
      { functionCallId: "literal", value: true },
      { functionCallId: "bound", value: true },
    ]);
  });

  test("ordinary calls route through the surface catalog and refresh reactive RPC results", async () => {
    const outbound: OutboundMessage[] = [];
    const catalogId = "test/reactive/v1";
    const definition = {
      catalogId, protocolVersion: "1.0",
      components: { Text: basicCatalogJson.components.Text },
      functions: {
        remoteText: { properties: { args: {
          type: "object", properties: { value: { type: "string", default: "default" } },
        } } },
        localText: {},
        privateFn: { allowedCallers: "agentOnly" },
      },
    };
    const { runtime, diagnostics } = makeBasicRuntime({
      extraCatalogs: [{ definition, functions: [{ name: "localText", execute: () => "surface default" }] }],
      outboundListener: (message) => outbound.push(message),
    });
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_reactive", catalogId,
      components: [
        { id: "root", component: "Column", "@catalogId": BASIC_ID, children: ["label", "local", "button", "private", "invalid"] },
        { id: "label", component: "Text", text: { "@call": "remoteText" } },
        { id: "local", component: "Text", "@catalogId": BASIC_ID, text: { "@call": "localText" } },
        { id: "button", component: "Button", "@catalogId": BASIC_ID, child: "local",
          action: { functionCall: { "@call": "remoteText" } } },
        { id: "private", component: "Text", text: { "@call": "privateFn" } },
        { id: "invalid", component: "Text", text: { "@call": "remoteText", args: { value: 123 } } },
      ],
    } }]);
    const getRpc = (index: number) => {
      const message = outbound[index];
      if (message && "callAgentFunction" in message) return message.callAgentFunction;
      throw new Error("Expected callAgentFunction");
    };
    const reply = (functionCallId: string, value: unknown) => runtime.process([{
      version: "1.0", agentFunctionResponse: { functionCallId, value },
    }]);
    const bindingRpc = getRpc(0);
    expect(bindingRpc.callFunction).toEqual({ "@call": "remoteText", catalogId, args: { value: "default" } });
    const children = () => runtime.root("s_reactive")!.props.children as ComponentNode[];
    expect(unwrapProps(children()[1]!.props).text).toBe("surface default");
    reply(bindingRpc.functionCallId, "from agent");
    await Promise.resolve();
    expect(unwrapProps(children()[0]!.props).text).toBe("from agent");
    const calls = () => outbound.filter((message) => "callAgentFunction" in message).map((message) => message.callAgentFunction);
    expect(calls()).toHaveLength(1);
    expect(diagnostics.filter((d) => d.kind === "a2ui_error" && d.code === "EXPRESSION_ERROR").length).toBeGreaterThanOrEqual(2);
    const action = runtime.invokeAction("s_reactive", "button");
    expect(calls()[1]?.callFunction).toEqual(bindingRpc.callFunction);
    expect(calls()[1]?.functionCallId).not.toBe(bindingRpc.functionCallId);
    reply(calls()[1]!.functionCallId, "action complete");
    await action;
  });

  test("agent RPC failures settle pending calls and apply the protocol failure results", async () => {
    const outbound: OutboundMessage[] = [];
    let offline = false;
    const definition = {
      catalogId: "test/failure/v1", protocolVersion: "1.0",
      components: { Text: basicCatalogJson.components.Text },
      functions: { remote: {}, remoteCheck: {}, boom: {} },
    };
    const { runtime, diagnostics } = makeBasicRuntime({
      extraCatalogs: [{ definition, functions: [{ name: "boom", execute: () => { throw new Error("boom failed"); } }] }],
      outboundListener: (message) => {
        outbound.push(message);
        return (offline ? Promise.reject(new Error("offline")) : undefined) as never;
      },
    });
    runtime.process([{ version: "1.0", createSurface: {
      surfaceId: "s_fail", catalogId: definition.catalogId,
      components: [
        { id: "root", component: "Column", "@catalogId": BASIC_ID, children: ["text", "field", "remoteBtn", "localBtn"] },
        { id: "text", component: "Text", text: { "@call": "remote" } },
        { id: "field", component: "TextField", "@catalogId": BASIC_ID, label: "Field", value: "",
          "@checks": [{ condition: { "@call": "remoteCheck", catalogId: definition.catalogId } }] },
        { id: "remoteBtn", component: "Button", "@catalogId": BASIC_ID, child: "text",
          action: { functionCall: { "@call": "remote", catalogId: definition.catalogId } } },
        { id: "localBtn", component: "Button", "@catalogId": BASIC_ID, child: "text",
          action: { functionCall: { "@call": "boom", catalogId: definition.catalogId } } },
      ],
    } }]);
    const calls = outbound.flatMap((m) => "callAgentFunction" in m ? [m.callAgentFunction.functionCallId] : []);
    expect(calls).toHaveLength(2);
    runtime.process(calls.map((functionCallId) => ({
      version: "1.0", agentFunctionResponse: { functionCallId, error: { code: "EXECUTION_ERROR", message: "agent down" } },
    })));
    await Promise.resolve();
    const [text, field] = runtime.root("s_fail")!.props.children as ComponentNode[];
    expect(unwrapProps(text!.props).text).toBeNull();
    expect(field!.props.validationResults).toEqual([{ valid: false, message: "agent down", severity: "error" }]);
    expect(outbound).toContainEqual({ version: "1.0", error: { code: "EXPRESSION_ERROR", message: "agent down", functionCallId: calls[0] } });

    offline = true;
    const settled = await Promise.race([
      Promise.resolve(runtime.invokeAction("s_fail", "remoteBtn")).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20)),
    ]);
    expect(settled).toBe(true);
    expect(diagnostics.filter((d) => d.kind === "a2ui_error" && d.message.includes("offline"))).toHaveLength(1);

    await runtime.invokeAction("s_fail", "localBtn", "action", { userActivation: true });
    expect(diagnostics.at(-1)).toMatchObject({ kind: "a2ui_error", surfaceId: "s_fail", code: "EXECUTION_ERROR", message: "boom failed" });

    const engine = new MessageEngine({
      catalogs: [compileCatalog(definition as never, [])], outboundListener: () => {}, agentCallTimeoutMs: 5,
    });
    engine.processMessages([{ version: "1.0", createSurface: { surfaceId: "s_timeout", catalogId: definition.catalogId } }]);
    await expect(engine.getSurface("s_timeout")!.callAgentFunction({ "@call": "remote", catalogId: definition.catalogId, args: {} }))
      .rejects.toMatchObject({ code: "TIMEOUT", functionCallId: "call-1" });
  });

  test("RPC handles callRendererFunction guards and callAgentFunction success/error correlation", async () => {
    const outbound: OutboundMessage[] = [];
    const actions: ActionPayload[] = [];
    const rpcCatalog = {
      catalogId: "test/rpc/v1",
      protocolVersion: "1.0",
      functions: {
        allowedFn: { type: "object", allowedCallers: "rendererOrAgent" },
        privateFn: { type: "object", allowedCallers: "rendererOnly" },
        remoteStep: { type: "object", allowedCallers: "rendererOrAgent" },
      },
    };
    const { runtime } = makeBasicRuntime({
      extraFunctions: [
        {
          name: "addToCount",
          execute: (args, ctx) => {
            ctx.dataModel.set("/count", Number(ctx.dataModel.get("/count") ?? 0) + Number(args.step ?? 0));
          },
        },
      ],
      extraCatalogs: [
        {
          definition: rpcCatalog,
          functions: [
            { name: "allowedFn", allowedCallers: "rendererOrAgent", execute: (args) => ({ echoed: args.x }) },
            { name: "privateFn", allowedCallers: "rendererOnly", execute: () => "secret" },
          ],
        },
      ],
      onAction: (a) => actions.push(a),
      outboundListener: (m) => outbound.push(m),
    });

    runtime.process([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s_rpc",
          catalogId: BASIC_ID,
          dataModel: { count: 10 },
          components: [
            { id: "root", component: "Column", children: ["btn"] },
            {
              id: "btn",
              component: "Button",
              child: "lbl",
              action: {
                functionCall: {
                  "@call": "addToCount",
                  args: { step: { "@call": "remoteStep", catalogId: "test/rpc/v1", args: { id: "a1" } } },
                },
              },
            },
            { id: "lbl", component: "Text", text: "Run" },
          ],
        },
      },
      {
        version: "1.0",
        callRendererFunction: {
          functionCallId: "rf-1",
          callFunction: { "@call": "allowedFn", catalogId: "test/rpc/v1", args: { x: 7 } },
        },
      },
      {
        version: "1.0",
        callRendererFunction: {
          functionCallId: "rf-2",
          callFunction: { "@call": "privateFn", catalogId: "test/rpc/v1", args: {} },
        },
      },
      {
        version: "1.0",
        agentFunctionResponse: { functionCallId: "unknown-id", value: 99 },
      },
    ]);

    expect(outbound).toEqual([
      { version: "1.0", rendererFunctionResponse: { functionCallId: "rf-1", value: { echoed: 7 } } },
      {
        version: "1.0",
        rendererFunctionResponse: {
          functionCallId: "rf-2",
          error: { code: "INVALID_FUNCTION_CALL", message: "Function 'privateFn' cannot be called by agent (allowedCallers is rendererOnly)." },
        },
      },
    ]);

    // Invoke remote agent function and deliver a successful response -> continuation updates /count.
    outbound.length = 0;
    const action = runtime.invokeAction("s_rpc", "btn", "action", { userActivation: true });
    expect(outbound).toHaveLength(1);
    const callId = (outbound[0] as { callAgentFunction: { functionCallId: string } }).callAgentFunction.functionCallId;
    runtime.process([{ version: "1.0", agentFunctionResponse: { functionCallId: callId, value: 5 } }]);
    await action;
    expect(runtime.surface("s_rpc")!.dataModel.get("/count")).toBe(15);
    expect(actions).toEqual([]);
  });
});
