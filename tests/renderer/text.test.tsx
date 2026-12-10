import { describe, expect, test } from "nsh/test";
import { parseModelText, textFormatOf } from "../../src/core/text/index.ts";

const md = (text: string) => parseModelText(text, "markdown-subset");

describe("model-text parser (src/core/text)", () => {
  test("plain text is one paragraph holding the string unchanged", () => {
    const parsed = parseModelText("Net **profit** <b>9</b>", "plain");
    expect(parsed).toEqual({
      ok: true,
      document: { blocks: [{ type: "paragraph", content: [{ type: "text", text: "Net **profit** <b>9</b>" }] }] },
      plainText: "Net **profit** <b>9</b>",
    });
  });

  test("the subset: headings 2-4, strong, emphasis and inline code", () => {
    const parsed = md("## Outlook\n\nRevenue **grew 12%** in *Q3*, see `HK.0700`.");
    expect(parsed.ok && parsed.document.blocks).toEqual([
      { type: "heading", level: 2, content: [{ type: "text", text: "Outlook" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Revenue " },
          { type: "strong", content: [{ type: "text", text: "grew 12%" }] },
          { type: "text", text: " in " },
          { type: "emphasis", content: [{ type: "text", text: "Q3" }] },
          { type: "text", text: ", see " },
          { type: "code", code: "HK.0700" },
          { type: "text", text: "." },
        ],
      },
    ]);
    expect(parsed.ok && parsed.plainText).toBe("Outlook\n\nRevenue grew 12% in Q3, see HK.0700.");
  });

  test("markup outside the subset stays literal text, never dropped", () => {
    const source = "# H1 [x](http://9.9) ![i](y) <https://a.b> ~~s~~ $9$ [^1] snake_case_name";
    const parsed = md(source);
    expect(parsed.ok && parsed.plainText).toBe(source);
    expect(parsed.ok && parsed.document.blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: source }] }]);
  });

  test("raw HTML is rejected with text_markup and its offset", () => {
    expect(md("ok <span>9</span>")).toEqual({
      ok: false,
      code: "text_markup",
      offset: 3,
      message: "Raw HTML is outside the markdown subset and cannot be shown as literal text",
    });
    expect(md("code `<b>` stays").ok).toBe(true);
  });

  test("raw HTML is found on the same block and inline boundaries as code spans, quoted attributes included", () => {
    // A backtick cannot open a code span across paragraphs, so the tag between them is raw HTML.
    expect(md("Start `\n\n<b>9</b>\n\nend `").ok).toBe(false);
    expect(md('See <img alt="<3" src="x">').ok).toBe(false);
    expect(md("a < b and 3 > 2").ok).toBe(true);
  });

  test("lists nest two deep; a deeper marker stays literal; ordered markers are part of the checked text", () => {
    const parsed = md("- a\n  - b\n    - c\n\n7. seven\n8. eight");
    expect(parsed.ok && parsed.document.blocks[0]).toEqual({
      type: "list",
      ordered: false,
      items: [
        {
          children: [
            { type: "paragraph", content: [{ type: "text", text: "a" }] },
            { type: "list", ordered: false, items: [{ children: [{ type: "paragraph", content: [{ type: "text", text: "b\n- c" }] }] }] },
          ],
        },
      ],
    });
    expect(parsed.ok && parsed.plainText).toBe("a\n  b\n- c\n\n7. seven\n8. eight");
  });

  test("textFormatOf reads the catalog declaration and fails closed on an unknown format", () => {
    const def = (textFormat: unknown) => ({ metadata: { extensions: { com_aimpact_genui: { textFormat } } } });
    expect(textFormatOf({}, "text")).toBe("plain");
    expect(textFormatOf(def({ text: "markdown-subset" }), "text")).toBe("markdown-subset");
    expect(textFormatOf(def({ text: "markdown-subset" }), "title")).toBe("plain");
    expect(() => textFormatOf(def({ text: "html" }), "text")).toThrow();
  });
});
