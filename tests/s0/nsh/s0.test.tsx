import { describe, expect, open, test } from "nsh/test";

const DESKTOP = { platform: "macos" as const, width: 1100, height: 900, host: {} };

describe("ADR-068 D8 S0 NSH Gates on the public renderer API (hardened QuickJS)", () => {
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
    await app.waitFor("text:mode=summary");
    expect(app.texts()).toContain("125.5M");

    // Reader action updates /ui/mode
    await app.press("id:choice-domain1-mode_picker-detail");
    expect(app.shows("text:mode=detail")).toBe(true);
    expect(app.texts()).toContain("125.5M");

    // Attempts to write /bindings/* or /status/* from renderer are rejected; rev stays 1
    await app.host.send("attempt_host_path_write");
    expect(app.shows("text:BLOCKED:true:rev=1")).toBe(true);
    expect(app.texts()).toContain("125.5M");
  });

  test("Gate 5 (Upgrade): unknown single domain block renders UpgradeRequired in place while fin-ui sibling renders", async () => {
    const app = await open("./App.tsx", DESKTOP);
    await app.host.send("scene", "upgrade");
    await app.waitFor("text:Update required to view PaipanGrid");
    const texts = app.texts();
    // Sibling real fin-ui KpiStrip still renders normally
    expect(texts).toContain("Revenue");
    expect(texts).toContain("125.5M");
    // Unknown PaipanGrid was substituted with UpgradeRequired in place
    expect(texts).toContain("Update required to view PaipanGrid");
    expect(texts).not.toContain("城头土");
  });
});
