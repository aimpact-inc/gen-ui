import { describe, expect, test } from "nsh/test";
import { parseModelText, projectPlainText, textFormatOf, type TextFormat } from "../../src/core/text/index.ts";

/** Parses `text`, requires acceptance, and checks that the plain text is the projection of the shown document. */
function accepted(text: string, format: TextFormat = "markdown-subset") {
  const parsed = parseModelText(text, format);
  if (!parsed.ok) throw new Error(`rejected at ${parsed.offset}: ${JSON.stringify(text)}`);
  expect(projectPlainText(parsed.document)).toBe(parsed.plainText);
  return parsed;
}

const rejectedAt = (offset: number) => ({
  ok: false,
  code: "text_markup",
  offset,
  message: "Raw HTML is outside the markdown subset and cannot be shown as literal text",
});

const md = (text: string) => parseModelText(text, "markdown-subset");

describe("model-text parser (src/core/text)", () => {
  test("plain text is one paragraph holding the string unchanged", () => {
    const parsed = accepted("Net **profit** <b>9</b>", "plain");
    expect(parsed).toEqual({
      ok: true,
      document: { blocks: [{ type: "paragraph", content: [{ type: "text", text: "Net **profit** <b>9</b>" }] }] },
      plainText: "Net **profit** <b>9</b>",
    });
  });

  test("the subset: headings 2-4, strong, emphasis and inline code", () => {
    const parsed = accepted("## Outlook\n\nRevenue **grew 12%** in *Q3*, see `HK.0700`.");
    expect(parsed.document.blocks).toEqual([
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
    expect(parsed.plainText).toBe("Outlook\n\nRevenue grew 12% in Q3, see HK.0700.");
  });

  test("strong and emphasis follow the CommonMark delimiter runs; nested pairs keep their delimiters", () => {
    const parsed = accepted("*italic **bold** italic*");
    expect(parsed.document.blocks).toEqual([
      {
        type: "paragraph",
        content: [
          {
            type: "emphasis",
            content: [
              { type: "text", text: "italic " },
              { type: "strong", content: [{ type: "text", text: "bold" }] },
              { type: "text", text: " italic" },
            ],
          },
        ],
      },
    ]);
    expect(parsed.plainText).toBe("italic bold italic");
    // Rule of three: a closer that can also open does not match here, so every delimiter stays text.
    expect(accepted("foo*bar**").plainText).toBe("foo*bar**");
    // Flanking reads the whole code point beside the run: an emoji is a symbol, not two surrogate halves.
    expect(accepted("💡_word_💡").document.blocks).toEqual([
      {
        type: "paragraph",
        content: [{ type: "text", text: "💡" }, { type: "emphasis", content: [{ type: "text", text: "word" }] }, { type: "text", text: "💡" }],
      },
    ]);
  });

  test("markup outside the subset stays literal text, never dropped", () => {
    const source = "# H1 [x](http://9.9) ![i](y) ~~s~~ $9$ [^1] snake_case_name";
    const parsed = accepted(source);
    expect(parsed.plainText).toBe(source);
    expect(parsed.document.blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: source }] }]);
  });

  test("fences, thematic breaks and setext underlines stay literal, never code, a list or a heading", () => {
    const fence = "```js\nconst x = 1;\n```";
    expect(accepted(fence).document.blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: fence }] }]);
    expect(accepted("- - -").document.blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: "- - -" }] }]);
    expect(accepted("Title\n---").plainText).toBe("Title\n\n---");
    expect(accepted("Title\n===").plainText).toBe("Title\n\n===");
    // Text inside a literal fence has no code exemption, backticks included.
    expect(md("```html\n<br>\n```")).toEqual(rejectedAt(8));
    expect(md("~~~\n`<b>`\n~~~")).toEqual(rejectedAt(5));
  });

  test("a fence-opening line inside list item content is rejected at its first fence character", () => {
    const itemFence = (offset: number) => ({
      ok: false,
      code: "text_markup",
      offset,
      message: "A code fence inside a list item is outside the markdown subset and cannot be shown as literal text",
    });
    expect(md("- ```\n sample\n ```\n- next")).toEqual(itemFence(2));
    expect(md("3. ```\n sample\n ```\n continued\n1. next")).toEqual(itemFence(3));
    expect(md("- a\n  ~~~\n  code\n  ~~~")).toEqual(itemFence(6));
    // The first construct in the source wins, whichever kind it is.
    expect(md("<b> x\n\n- ```")).toEqual(rejectedAt(0));
  });

  test("a thematic break after a list item, or after a nested item, ends the list and stays literal", () => {
    const after = accepted("- a\n- - -");
    expect(after.document.blocks).toEqual([
      { type: "list", ordered: false, items: [{ children: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] }] },
      { type: "paragraph", content: [{ type: "text", text: "- - -" }] },
    ]);
    expect(after.plainText).toBe("a\n\n- - -");
    expect(accepted("- a\n  - b\n  - - -").plainText).toBe("a\n  b\n\n- - -");
  });

  test("raw HTML is rejected with text_markup at its source offset", () => {
    expect(md("ok <span>9</span>")).toEqual(rejectedAt(3));
    // A backtick cannot open a code span across paragraphs, so the tag between them is raw HTML.
    expect(md("Start `\n\n<b>9</b>\n\nend `")).toEqual(rejectedAt(9));
    expect(md('See <img alt="<3" src="x">')).toEqual(rejectedAt(4));
    // Emphasis would close at the `*` inside the attribute; the `<` is checked against the source, not the slice.
    expect(md('*<img alt="x* y" src="x">')).toEqual(rejectedAt(1));
    expect(md('a <img\n\nsrc="x">')).toEqual(rejectedAt(2));
    // The first identical tag is inside a code span; the offset is the second one's own.
    expect(md("code `<b>` then <b>")).toEqual(rejectedAt(16));
  });

  test("raw HTML is any < with a letter, /, ! or ? after it, in the source or in the shown text; the first one is reported", () => {
    expect(md("See <br **hidden**>")).toEqual(rejectedAt(4));
    expect(md("See <br **hidden**> then <hr>")).toEqual(rejectedAt(4));
    expect(md("See <br\n- x>")).toEqual(rejectedAt(4));
    // `<**br**>` would show `<br>`.
    expect(md("See <**br**>")).toEqual(rejectedAt(4));
    expect(md("<https://a.b>")).toEqual(rejectedAt(0));
    expect(md("x </p> <!-- c --> <?php")).toEqual(rejectedAt(2));
  });

  test("rejection offsets map through headings, line breaks, indentation and list markers", () => {
    expect(md("## <b>9</b>")).toEqual(rejectedAt(3));
    expect(md("x\r\n  <b>9</b>")).toEqual(rejectedAt(5));
    expect(md("- a\n  <b>9</b>")).toEqual(rejectedAt(6));
    expect(md("- a\n  - **<i>9</i>**")).toEqual(rejectedAt(10));
  });

  test("a less-than sign that is no tag, and a tag inside a code span, stay literal", () => {
    expect(accepted("a < b and 3 > 2").plainText).toBe("a < b and 3 > 2");
    expect(accepted("code `<b>` stays").plainText).toBe("code <b> stays");
    expect(accepted("x <3 y").plainText).toBe("x <3 y");
  });

  test("lists nest two deep; a deeper marker stays literal; ordered markers are part of the checked text", () => {
    const parsed = accepted("- a\n  - b\n    - c\n\n7. seven\n8. eight");
    expect(parsed.document.blocks[0]).toEqual({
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
    expect(parsed.plainText).toBe("a\n  b\n- c\n\n7. seven\n8. eight");
  });

  test("a list item keeps its content after the marker and one space; the projection does not trim it", () => {
    const parsed = accepted("- ` 42`\n-  b");
    expect(parsed.document.blocks).toEqual([
      {
        type: "list",
        ordered: false,
        items: [
          { children: [{ type: "paragraph", content: [{ type: "code", code: " 42" }] }] },
          { children: [{ type: "paragraph", content: [{ type: "text", text: " b" }] }] },
        ],
      },
    ]);
    expect(parsed.plainText).toBe(" 42\n b");
  });

  test("textFormatOf reads the catalog declaration and fails closed on an unknown format", () => {
    const def = (textFormat: unknown) => ({ metadata: { extensions: { com_aimpact_genui: { textFormat } } } });
    expect(textFormatOf({}, "text")).toBe("plain");
    expect(textFormatOf(def({ text: "markdown-subset" }), "text")).toBe("markdown-subset");
    expect(textFormatOf(def({ text: "markdown-subset" }), "title")).toBe("plain");
    expect(textFormatOf(def({ text: "markdown-subset" }), "constructor")).toBe("plain");
    expect(() => textFormatOf(def({ text: "html" }), "text")).toThrow();
  });

  test("long unmatched backtick runs stay literal without argument spreading and preserve later offsets", () => {
    const trigger = "Prose " + "`".repeat(200000);
    const parsed = accepted(trigger);
    expect(parsed.plainText).toBe(trigger);
    expect(parsed.document.blocks).toEqual([{ type: "paragraph", content: [{ type: "text", text: trigger }] }]);
    expect(md(`${trigger} <b>`)).toEqual(rejectedAt(trigger.length + 1));
  });

  test("inline strong and emphasis nesting parses up to depth 16 and rejects deeper nesting at its source offset", () => {
    const tooDeepAt = (offset: number) => ({
      ok: false,
      code: "text_markup",
      offset,
      message: "Inline strong and emphasis nesting deeper than 16 is outside the markdown subset and cannot be shown as literal text",
    });

    // Depth 16, wide siblings, and unmatched outer delimiters all parse cleanly.
    expect(accepted("*".repeat(32) + "Prose" + "*".repeat(32)).plainText).toBe("Prose");
    expect(accepted("*a ".repeat(16) + "x" + " a*".repeat(16)).plainText).toBe("a ".repeat(16) + "x" + " a".repeat(16));
    expect(accepted("*a _b ".repeat(8) + "x" + " b_ a*".repeat(8)).plainText).toBe("a b ".repeat(8) + "x" + " b a".repeat(8));
    expect(accepted("*x " + "**a** ".repeat(40) + "x*").plainText).toBe("x " + "a ".repeat(40) + "x");
    expect(accepted("*".repeat(100) + "a" + "*".repeat(32)).plainText).toBe("*".repeat(68) + "a");

    // Depth 17 and deeply nested triggers are rejected with text_markup and the opener delimiter's source offset.
    expect(md("*".repeat(33) + "Prose" + "*".repeat(33))).toEqual(tooDeepAt(0));
    expect(md("*".repeat(34) + "Prose" + "*".repeat(34))).toEqual(tooDeepAt(0));
    expect(md("*a ".repeat(17) + "x" + " a*".repeat(17))).toEqual(tooDeepAt(0));
    expect(md("_z " + "*a _b ".repeat(8) + "x" + " b_ a*".repeat(8) + " z_")).toEqual(tooDeepAt(0));
    expect(md("## " + "*".repeat(34) + "a" + "*".repeat(34))).toEqual(tooDeepAt(3));
    expect(md("- a\n  - " + "*".repeat(34) + "a" + "*".repeat(34))).toEqual(tooDeepAt(8));
    expect(md("*".repeat(100) + "a" + "*".repeat(33))).toEqual(tooDeepAt(67));
    expect(md("*".repeat(24000) + "Prose" + "*".repeat(24000))).toEqual(tooDeepAt(23966));

    // Lowest source offset wins across rejection kinds.
    expect(md("<b> " + "*".repeat(24000) + "Prose" + "*".repeat(24000))).toEqual(rejectedAt(0));
    expect(md("*".repeat(34) + "a" + "*".repeat(34) + " <b>")).toEqual(tooDeepAt(0));
  });

  test("projected raw HTML before an over-deep delimiter is reported first", () => {
    expect(md("<" + "*a ".repeat(17) + "x" + " a*".repeat(17) + ">")).toEqual(rejectedAt(0));
  });
});
