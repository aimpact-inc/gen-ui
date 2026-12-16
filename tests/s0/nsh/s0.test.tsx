import { describe, expect, open, test, type App } from "nsh/test";
import { checkMissingValue } from "nsh-gen-ui/testkit/render";

const DESKTOP = {
  platform: "macos" as const,
  width: 1100,
  height: 1200,
  host: {
    handlers: {
      action: null,
      retry: null,
      diagnostic: null,
      ui_draft: null,
      select_state: null,
      events_snapshot: null,
    },
  },
};

async function post<T>(app: App, event: string, reply: string, payload?: unknown): Promise<T> {
  const before = app.host.posts().length;
  await app.host.send(event, payload);
  await app.waitUntil(() => app.host.posts().slice(before).some((p) => p.name === reply));
  return app.host.posts().slice(before).findLast((p) => p.name === reply)!.data as T;
}

describe("ADR-068 D8 S0 NSH Gates on Rust-backed nsh-gen-ui (hardened QuickJS)", () => {
  test("Gate 1 (Runtime): mounts real fin-ui KpiStrip and real bazi-ui PaipanGrid under hardened runtime", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.waitFor("text:125.5M");
    await app.host.send("test_hardening");
    expect(app.shows("text:HARDENED:true:true")).toBe(true);

    const texts = app.texts();
    // Real fin-ui@cc032eb KpiStrip rendered values
    expect(texts).toContain("USD");
    expect(texts).toContain("Revenue");
    expect(texts).toContain("125.5M");
    expect(texts).toContain("▲ +12.3%");
    expect(texts).toContain("Gross Margin");
    expect(texts).toContain("45.6%");
    expect(texts).toContain("Diluted EPS");
    expect(texts).toContain("3.42");

    // Real astrozi-ai/bazi@063e941 PaipanGrid rendered values
    expect(texts).toContain("年柱");
    expect(texts).toContain("日柱");
    expect(texts).toContain("城头土");
    expect(texts).toContain("涧下水");
    expect(texts).toContain("白蜡金");
    expect(texts).toContain("8岁2个月");
    expect(texts).toContain("逢8字年3月换大运");
  });

  test("Gate 2 (Reader actions): reader actions mutate only /ui; verified values and rev stay unchanged", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.waitFor("text:125.5M");
    expect(app.accessibility("id:a2ui-domain1-mode_picker-option-summary")?.selected).toBe(true);

    // Reader action updates /ui/mode via native ChoicePicker
    await app.press("id:a2ui-domain1-mode_picker-option-detail");
    expect(app.accessibility("id:a2ui-domain1-mode_picker-option-detail")?.selected).toBe(true);
    expect(app.texts()).toContain("125.5M");

    const draftInfo = await post<{ draft: { mode?: string } | null; rev: number }>(app, "check_domain_ui_draft", "ui_draft");
    expect(draftInfo.rev).toBe(1);
    expect(draftInfo.draft).toEqual({ mode: "detail" });

    // Attempts to write /bindings/* or /status/* from renderer are rejected with write_blocked; rev stays 1
    await app.host.send("attempt_host_path_write");
    await app.waitUntil(
      () =>
        app.host
          .posts()
          .filter(
            (p) =>
              p.name === "diagnostic" &&
              (p.data as { kind?: string }).kind === "write_blocked",
          ).length >= 2,
    );
    await app.host.send("check_blocked_writes");
    await app.waitFor("text:BLOCKED:true:rev=1");
    expect(app.texts()).toContain("125.5M");
  });

  test("Gate 3 (FilterBar + visibleWhen): filters switch visibility locally and match nsh-gen-ui/select", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "filter");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Annual revenue rose 12%.")));
    expect(app.texts()).toContain("Annual revenue rose 12%.[1]");
    expect(app.texts().some((t) => t.includes("Quarterly revenue rose 3%."))).toBe(false);

    await app.press("id:a2ui-filter1-flt-option-quarterly");
    await app.waitUntil(() => app.texts().some((t) => t.includes("Quarterly revenue rose 3%.")));
    expect(app.texts().some((t) => t.includes("Annual revenue rose 12%."))).toBe(false);

    const sel = await post<{
      activeSel: Record<string, string>;
      activeIds: string[];
      defaultIds: string[];
      actionCount: number;
    }>(app, "check_select", "select_state");
    expect(sel.activeSel).toEqual({ period: "quarterly" });
    expect(sel.activeIds).toContain("nar_qtr");
    expect(sel.activeIds).not.toContain("nar_ann");
    expect(sel.defaultIds).toContain("nar_ann");
    expect(sel.defaultIds).not.toContain("nar_qtr");
    expect(sel.actionCount).toBe(0);
  });

  test("Gate 4 (Standard primitives & block status): DataAsOf, StatusLine, ValueText missing-value safety, and failed/degraded block chrome", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "primitives");
    await app.waitFor("id:block-failed-kpi_failed");

    // Standard primitives from nsh-gen-ui/standard
    expect(app.shows("id:s0-asof")).toBe(true);
    expect(app.shows("text:Data as of 2026-12-09")).toBe(true);
    expect(app.shows("text:◑ Feed stale")).toBe(true);
    await app.host.send("set_std_status", "failed");
    await app.waitFor("text:⚠ Feed stale");

    // ValueText missing-value safety passes testkit checkMissingValue (zero text child + accessibilityValue === "no value")
    expect(checkMissingValue(app, "id:s0-value-missing", "no value")).toEqual([]);
    await app.host.send("set_std_value", "$12.4M");
    await app.waitFor("text:$12.4M");
    expect(app.accessibility("id:s0-value-missing")?.value).toBe("$12.4M");

    // Standalone UpgradeNotice
    expect(app.shows("id:s0-upgrade-notice >> text:Update the app to view this content")).toBe(true);
    expect(app.shows("id:s0-upgrade-notice >> text:example.org/future/v2")).toBe(true);

    // Degraded block renders verified KpiStrip content alongside degraded status caption
    expect(app.texts()).toContain("125.5M");
    expect(app.shows("text:◑ Part of this data is missing")).toBe(true);

    // Failed block hides body, shows failed status + Retry button, and fires onRetry
    await app.press("id:block-retry-kpi_failed");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "retry"));
    const retry = app.host.posts().find((p) => p.name === "retry")!.data as {
      botId: string;
      itemKey: string;
      surfaceId: string;
      componentId: string;
    };
    expect(retry).toEqual({
      botId: "bot-a",
      itemKey: "status1",
      surfaceId: "status1.r1",
      componentId: "kpi_failed",
    });
  });

  test("Gate 5 (Upgrade): inline UpgradeRequired block keeps fin-ui sibling and item-level UpgradeRequired projection renders", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "upgrade");
    await app.waitFor("id:a2ui-upgrade1-bazi_blk");
    await app.waitFor("id:upgrade-upgrade-item");

    const texts = app.texts();
    // Sibling real fin-ui KpiStrip still renders normally
    expect(texts).toContain("Revenue");
    expect(texts).toContain("125.5M");
    // Unknown PaipanGrid was substituted with UpgradeRequired in place
    expect(app.shows("id:a2ui-upgrade1-bazi_blk >> text:Update the app to view this content")).toBe(true);
    expect(app.shows("id:a2ui-upgrade1-bazi_blk >> text:astrozi-ai/bazi-ui/v1")).toBe(true);
    expect(texts).not.toContain("城头土");
    // Item-level upgradeRequired projection renders cleanly
    expect(app.shows("id:upgrade-upgrade-item >> text:Update the app to view this content")).toBe(true);
    expect(app.shows("id:upgrade-upgrade-item >> text:astrozi-ai/bazi-ui/v1")).toBe(true);
  });

  test("Gate 6 (Actions, one-shot lock, error fallback & diagnostics): Form submits once, leaf crash isolates to fallback, raw HTML and unknown component report diagnostics", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "actions");
    await app.waitFor("id:a2ui-actions1-order_form-submit");
    await app.waitFor("id:s0-fallback-broken_leaf");

    // Throwing TSX leaf is isolated to renderFallback without crashing sibling Form
    expect(app.shows("text:Fallback(broken_leaf): chart crashed")).toBe(true);

    // Raw HTML in markdown-subset Narrative never leaks to screen
    expect(app.texts().some((t) => t.includes("script") || t.includes("bad"))).toBe(false);

    // Unknown component takes no layout
    expect(app.layout("id:a2ui-actions1-unknown_blk")).toBeNull();

    // Form submission dispatches once; Host accepting via projection.acceptedActions locks the form & input one-shot
    await app.type("id:a2ui-actions1-note_field-input", "LMT 100");
    expect(app.enabled("id:a2ui-actions1-order_form-submit")).toBe(true);
    expect(app.enabled("id:a2ui-actions1-note_field-input")).toBe(true);
    await app.press("id:a2ui-actions1-order_form-submit");
    await app.waitUntil(() => app.host.posts().some((p) => p.name === "action"));

    // Host marks order_form accepted in projection -> submit button and child input lock without remounting
    await app.host.send("accept_order_form");
    expect(app.enabled("id:a2ui-actions1-order_form-submit")).toBe(false);
    expect(app.enabled("id:a2ui-actions1-note_field-input")).toBe(false);
    await expect(app.press("id:a2ui-actions1-order_form-submit")).rejects.toMatchObject({
      code: "ERR_NSH_TEST_DISABLED",
    });

    const snap = await post<{
      actions: Array<{
        botId: string;
        itemKey: string;
        rev: number;
        surfaceId: string;
        name: string;
        sourceComponentId: string;
        context: Record<string, unknown>;
      }>;
      diagnostics: Array<{ kind: string; componentId?: string; componentType?: string; prop?: string }>;
    }>(app, "events_snapshot", "events_snapshot");

    expect(snap.actions).toEqual([
      {
        botId: "bot-a",
        itemKey: "actions1",
        rev: 1,
        surfaceId: "actions1.r1",
        name: "place_order",
        sourceComponentId: "order_form",
        context: { note: "LMT 100", source: "s0" },
      },
    ]);
    expect(
      snap.diagnostics.some((d) => d.kind === "text_markup" && d.componentId === "bad_html" && d.prop === "text"),
    ).toBe(true);
    expect(
      snap.diagnostics.some(
        (d) =>
          d.kind === "unknown_component" &&
          d.componentId === "unknown_blk" &&
          d.componentType === "NotInstalledWidget",
      ),
    ).toBe(true);
  });
});
