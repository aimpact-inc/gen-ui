import { describe, expect, open, test } from "nsh/test";

describe("ADR-068 O2 minimal app", () => {
  test("mounts one standard-catalog surface through the nsh-gen-ui package entry", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 600,
      height: 400,
      host: {},
    });
    await app.waitFor("text:Hello gen-ui");
    expect(app.shows("text:Hello gen-ui")).toBe(true);
  });
});
