import { describe, expect, open, test } from "nsh/test";
import { checkPropNames, type CatalogDocument } from "gen-ui/testkit";
import { checkMissingValue } from "gen-ui/testkit/render";

const labelAs = (catalogId: string, type: string): CatalogDocument => ({
  catalogId,
  components: { Tag: { type: "object", properties: { label: { type } } } },
});

describe("an app that depends on gen-ui through nsh.json", () => {
  test("renders a standard-catalog surface from the package exports", async () => {
    const app = await open("./App.tsx", { platform: "macos", width: 800, height: 1200 });
    await app.waitFor("text:125.5");
    expect(app.shows("text:Filters: period")).toBe(true);
    expect(app.shows("text:Diagnostics: 0")).toBe(true);
    expect(app.shows("text:Quarterly revenue rose 3%.")).toBe(false);
    expect(checkMissingValue(app, "id:a2ui-cat-mt_missing-value", "no value")).toEqual([]);
  });

  test("runs the catalog checks of the test kit", () => {
    expect(checkPropNames([labelAs("example.org/a/v1", "string"), labelAs("example.org/b/v1", "string")])).toEqual([]);
    expect(checkPropNames([labelAs("example.org/a/v1", "string"), labelAs("example.org/b/v1", "number")]).map((f) => f.check)).toEqual(["prop-name"]);
  });
});
