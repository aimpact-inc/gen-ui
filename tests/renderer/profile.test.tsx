import { describe, expect, test } from "nsh/test";
import { SurfaceRuntime, type ReadResult, type RendererDiagnostic } from "../../src/index.ts";
import { standardRegistry, textSurface } from "./support/fixtures.ts";

describe("profile boundary", () => {
  function profileRuntime() {
    const diagnostics: RendererDiagnostic[] = [];
    const runtime = new SurfaceRuntime({ registry: standardRegistry(), profile: true, diagnostics: (d) => diagnostics.push(d) });
    return { runtime, diagnostics };
  }

  test("a createSurface with sendDataModel true is rejected under the profile", () => {
    const { runtime, diagnostics } = profileRuntime();
    const read = textSurface("item", 1) as Extract<ReadResult, { kind: "surface" }>;
    const message = { ...read.createSurface, createSurface: { ...read.createSurface.createSurface, sendDataModel: true } };
    runtime.process([message]);
    expect(runtime.surface("item.r1")).toBeUndefined();
    expect(diagnostics.map((d) => (d.kind === "a2ui_error" ? d.code : d.kind))).toContain("PROFILE_SEND_DATA_MODEL");
  });

  test("only the Host update itself writes Host-owned paths; renderer listeners run after it", () => {
    const { runtime, diagnostics } = profileRuntime();
    runtime.process([(textSurface("item", 1) as Extract<ReadResult, { kind: "surface" }>).createSurface]);
    const model = runtime.surface("item.r1")!.dataModel;
    // What the first renderer notification sees: the whole Host batch applied, or only part of it.
    let seenByFirstNotification: unknown = "not notified";
    runtime.subscribe(() => {
      if (seenByFirstNotification === "not notified") seenByFirstNotification = model.get("/status/root");
      model.set("/status/root", "failed");
    });
    model.subscribe("/ui/choice", () => model.set("/bindings/injected", 1));

    runtime.process([
      { version: "1.0", updateDataModel: { surfaceId: "item.r1", path: "/ui/choice", value: "quarterly" } },
      { version: "1.0", updateDataModel: { surfaceId: "item.r1", path: "/status/root", value: "degraded" } },
    ]);

    expect(seenByFirstNotification).toBe("degraded");
    expect(model.get("/ui/choice")).toBe("quarterly");
    expect(model.get("/status/root")).toBe("degraded");
    expect(model.get("/bindings/injected")).toBeUndefined();
    const blocked = diagnostics.filter((d) => d.kind === "write_blocked").map((d) => (d as { path: string }).path);
    expect(blocked).toContain("/bindings/injected");
    expect(blocked).toContain("/status/root");
  });
});
