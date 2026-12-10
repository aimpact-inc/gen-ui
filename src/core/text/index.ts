/**
 * Model-text parser: the one place gen-ui reads model-written text markup.
 *
 * The Host checks `plainText` and the renderer shows `document`, so the checked text and the shown text come
 * from one parse. UI-free: no NSH, DOM or Node-only import, so the Host entry runs it in workerd.
 * The block tree maps one-to-one onto the NSH v0.9.0 `TextView` `document` shape.
 */

export type TextFormat = "plain" | "markdown-subset";

export type TextInline =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "strong" | "emphasis"; readonly content: readonly TextInline[] }
  | { readonly type: "code"; readonly code: string };

export interface TextListItem {
  readonly children: readonly TextBlock[];
}

export type TextBlock =
  | { readonly type: "paragraph"; readonly content: readonly TextInline[] }
  | { readonly type: "heading"; readonly level: 2 | 3 | 4; readonly content: readonly TextInline[] }
  | { readonly type: "list"; readonly ordered: boolean; readonly start?: number; readonly items: readonly TextListItem[] };

export interface TextDocument {
  readonly blocks: readonly TextBlock[];
}

export type ParsedText =
  | { readonly ok: true; readonly document: TextDocument; readonly plainText: string }
  /** `offset` is where the rejected construct first occurs in the source text. */
  | { readonly ok: false; readonly code: "text_markup"; readonly offset: number; readonly message: string };

/** Key of the gen-ui extension in `ComponentDefinition.metadata.extensions` (ADR-068 D1). */
export const GENUI_EXTENSION_KEY = "com_aimpact_genui";

/**
 * The text format a catalog declares for one top-level prop of a component:
 * `metadata.extensions.com_aimpact_genui.textFormat: { "<prop>": "markdown-subset" }`. Undeclared props are plain.
 * Renderer and Host admission both read the format here, so the format shown and the format checked agree.
 */
export function textFormatOf(componentDefinition: unknown, prop: string): TextFormat {
  const decl = readRecord(readRecord(readRecord(componentDefinition)?.metadata)?.extensions)?.[GENUI_EXTENSION_KEY];
  const formats = readRecord(decl)?.textFormat;
  if (formats === undefined) return "plain";
  const table = readRecord(formats);
  if (!table) throw new Error(`${GENUI_EXTENSION_KEY}.textFormat must be an object keyed by prop name`);
  const value = table[prop];
  if (value === undefined) return "plain";
  if (value !== "markdown-subset") {
    throw new Error(`${GENUI_EXTENSION_KEY}.textFormat.${prop} must be "markdown-subset", got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Parses model text in `format`. Plain text is one paragraph holding the string unchanged. */
export function parseModelText(text: string, format: TextFormat): ParsedText {
  if (format === "plain") {
    return {
      ok: true,
      document: { blocks: [{ type: "paragraph", content: text.length > 0 ? [{ type: "text", text }] : [] }] },
      plainText: text,
    };
  }
  let blocks: TextBlock[];
  try {
    blocks = parseBlocks(text.split(/\r\n|\r|\n/));
  } catch (error) {
    if (!(error instanceof RawHtml)) throw error;
    return {
      ok: false,
      code: "text_markup",
      offset: Math.max(0, text.indexOf(error.tag)),
      message: "Raw HTML is outside the markdown subset and cannot be shown as literal text",
    };
  }
  const document: TextDocument = { blocks };
  return { ok: true, document, plainText: projectPlainText(document) };
}

/** The text a reader sees: blocks separated by blank lines, list items on their own lines with their markers. */
export function projectPlainText(document: TextDocument): string {
  return document.blocks.map((block) => blockText(block, "")).join("\n\n");
}

// --- blocks ---------------------------------------------------------------------------------------------

const HEADING = /^(#{2,4}) +(.*?)(?: +#+ *)?$/;
const BULLET = /^( {0,3})([-*+]) +(.*)$/;
const ORDERED = /^( {0,3})(\d{1,9})([.)]) +(.*)$/;
const MAX_LIST_DEPTH = 2;

interface ListMarker {
  readonly indent: number;
  readonly ordered: boolean;
  readonly start: number;
  readonly delimiter: string;
  readonly contentIndent: number;
  readonly content: string;
}

function listMarker(line: string): ListMarker | null {
  const bullet = BULLET.exec(line);
  if (bullet) {
    const indent = bullet[1]!.length;
    return {
      indent,
      ordered: false,
      start: 1,
      delimiter: bullet[2]!,
      contentIndent: line.length - bullet[3]!.length,
      content: bullet[3]!,
    };
  }
  const ordered = ORDERED.exec(line);
  if (ordered) {
    return {
      indent: ordered[1]!.length,
      ordered: true,
      start: Number(ordered[2]),
      delimiter: ordered[3]!,
      contentIndent: line.length - ordered[4]!.length,
      content: ordered[4]!,
    };
  }
  return null;
}

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

function parseBlocks(lines: readonly string[]): TextBlock[] {
  const blocks: TextBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1]!.length as 2 | 3 | 4, content: parseInline(heading[2]!) });
      i += 1;
      continue;
    }
    const marker = listMarker(line);
    if (marker && marker.indent === 0) {
      const parsed = parseList(lines, i, 0, 1);
      blocks.push(parsed.block);
      i = parsed.next;
      continue;
    }
    const start = i;
    while (i < lines.length && !isBlank(lines[i]!) && (i === start || (!HEADING.test(lines[i]!) && !isTopLevelMarker(lines[i]!)))) {
      i += 1;
    }
    blocks.push({ type: "paragraph", content: parseInline(lines.slice(start, i).map((l) => l.trim()).join("\n")) });
  }
  return blocks;
}

function isTopLevelMarker(line: string): boolean {
  const marker = listMarker(line);
  return marker !== null && marker.indent === 0;
}

/**
 * One list at `baseIndent`. An item's lines are its marker line plus following lines indented to its content;
 * an item at depth 2 keeps deeper markers as literal text, so nesting never exceeds `MAX_LIST_DEPTH`.
 */
function parseList(
  lines: readonly string[],
  from: number,
  baseIndent: number,
  depth: number,
): { block: TextBlock; next: number } {
  const first = listMarker(lines[from]!.slice(baseIndent))!;
  const items: TextListItem[] = [];
  let i = from;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) break;
    const marker = indentOf(line) === baseIndent ? listMarker(line.slice(baseIndent)) : null;
    if (!marker || marker.ordered !== first.ordered || marker.delimiter !== first.delimiter) break;
    const contentIndent = baseIndent + marker.contentIndent;
    const children: TextBlock[] = [];
    const textLines: string[] = [marker.content];
    i += 1;
    while (i < lines.length && !isBlank(lines[i]!) && indentOf(lines[i]!) >= contentIndent) {
      const nested = depth < MAX_LIST_DEPTH ? listMarker(lines[i]!.slice(contentIndent)) : null;
      if (nested && nested.indent === 0) {
        if (textLines.length > 0) children.push(paragraphOf(textLines.splice(0)));
        const parsed = parseList(lines, i, contentIndent, depth + 1);
        children.push(parsed.block);
        i = parsed.next;
        continue;
      }
      textLines.push(lines[i]!.trim());
      i += 1;
    }
    if (textLines.length > 0) children.push(paragraphOf(textLines));
    items.push({ children });
  }
  const block: TextBlock = first.ordered
    ? { type: "list", ordered: true, start: first.start, items }
    : { type: "list", ordered: false, items };
  return { block, next: i };
}

function paragraphOf(lines: readonly string[]): TextBlock {
  return { type: "paragraph", content: parseInline(lines.join("\n")) };
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

// --- inline ---------------------------------------------------------------------------------------------

/**
 * Strong (`**`, `__`), emphasis (`*`, `_`) and code spans; any other character, unmatched ones included, is text.
 * Raw HTML is looked for here, in text positions only, so it is found on exactly the block and code-span
 * boundaries this parser draws.
 */
function parseInline(source: string): TextInline[] {
  const out: TextInline[] = [];
  let text = "";
  const flush = () => {
    if (text.length > 0) out.push({ type: "text", text });
    text = "";
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "`") {
      const run = runLength(source, i, "`");
      const close = findCodeClose(source, i + run, run);
      if (close >= 0) {
        flush();
        out.push({ type: "code", code: trimCodeSpan(source.slice(i + run, close)) });
        i = close + run;
        continue;
      }
      text += source.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === "*" || ch === "_") {
      const run = runLength(source, i, ch);
      const width = run >= 2 ? 2 : 1;
      const delim = ch.repeat(width);
      if (canOpen(source, i, width, ch)) {
        const close = findDelimiterClose(source, i + width, delim, ch);
        if (close >= 0) {
          flush();
          out.push({ type: width === 2 ? "strong" : "emphasis", content: parseInline(source.slice(i + width, close)) });
          i = close + width;
          continue;
        }
      }
      text += source.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === "<") {
      const tag = HTML_TAG.exec(source.slice(i));
      if (tag) throw new RawHtml(tag[0]);
    }
    text += ch;
    i += 1;
  }
  flush();
  return out;
}

function runLength(source: string, at: number, ch: string): number {
  let n = 0;
  while (source[at + n] === ch) n += 1;
  return n;
}

function findCodeClose(source: string, from: number, run: number): number {
  let i = from;
  while (i < source.length) {
    if (source[i] === "`") {
      const len = runLength(source, i, "`");
      if (len === run) return i;
      i += len;
      continue;
    }
    i += 1;
  }
  return -1;
}

function trimCodeSpan(code: string): string {
  return code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0
    ? code.slice(1, -1)
    : code;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
}

function isSpace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function canOpen(source: string, at: number, width: number, ch: string): boolean {
  const after = source[at + width];
  if (isSpace(after)) return false;
  // `_` inside a word (snake_case) is text, as in CommonMark.
  return !(ch === "_" && isWordChar(source[at - 1]));
}

function findDelimiterClose(source: string, from: number, delim: string, ch: string): number {
  let i = from;
  while (i < source.length) {
    if (source[i] === "`") {
      const run = runLength(source, i, "`");
      const close = findCodeClose(source, i + run, run);
      i = close >= 0 ? close + run : i + run;
      continue;
    }
    if (source[i] === ch) {
      const run = runLength(source, i, ch);
      if (run >= delim.length && i > from && !isSpace(source[i - 1])) {
        const closeAt = i + run - delim.length;
        if (!(ch === "_" && isWordChar(source[closeAt + delim.length]))) return closeAt;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

// --- raw HTML ---------------------------------------------------------------------------------------------

/** An opening tag (attribute values may be quoted and hold `<` or `>`), a closing tag, a comment, CDATA, a declaration or a processing instruction. */
const HTML_TAG =
  /^(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>|<!--|<!\[CDATA\[|<![A-Za-z]|<\?)/;

class RawHtml extends Error {
  readonly tag: string;
  constructor(tag: string) {
    super("raw HTML");
    this.tag = tag;
  }
}

// --- plain-text projection ---------------------------------------------------------------------------------

function inlineText(content: readonly TextInline[]): string {
  return content
    .map((node) => (node.type === "text" ? node.text : node.type === "code" ? node.code : inlineText(node.content)))
    .join("");
}

function blockText(block: TextBlock, indent: string): string {
  if (block.type !== "list") return indent + inlineText(block.content);
  return block.items
    .map((item, index) => {
      // Ordered markers are digits the reader sees, so they are part of the checked text.
      const marker = block.ordered ? `${(block.start ?? 1) + index}. ` : "";
      const [head, ...rest] = item.children;
      const headText = head ? blockText(head, "").trimStart() : "";
      const lines = [`${indent}${marker}${headText}`];
      for (const child of rest) lines.push(blockText(child, `${indent}  `));
      return lines.join("\n");
    })
    .join("\n");
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
