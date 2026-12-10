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
  /** `offset` is the source offset of the rejected construct's first character. */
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
  // Own properties only: a prop named like an Object.prototype member is undeclared, not inherited.
  if (!Object.prototype.hasOwnProperty.call(table, prop)) return "plain";
  const value = table[prop];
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
    blocks = parseBlocks(splitLines(text), text);
  } catch (error) {
    if (!(error instanceof RawHtml)) throw error;
    return {
      ok: false,
      code: "text_markup",
      offset: error.offset,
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

// --- source spans -------------------------------------------------------------------------------------------

interface Line {
  readonly text: string;
  /** Source offset of the line's first character. */
  readonly start: number;
}

/**
 * Text cut out of the source with the source offset of each character. Block and inline parsing slice and
 * rejoin lines, so a rejection reads its offset here and the raw-HTML match reads the source itself.
 */
interface Span {
  readonly text: string;
  readonly at: readonly number[];
}

/** A span from one line; `eol` is the source offset of that line's terminator. */
interface LineSpan extends Span {
  readonly eol: number;
}

function splitLines(source: string): Line[] {
  const lines: Line[] = [];
  const terminator = /\r\n|\r|\n/g;
  let start = 0;
  for (let m = terminator.exec(source); m; m = terminator.exec(source)) {
    lines.push({ text: source.slice(start, m.index), start });
    start = m.index + m[0].length;
  }
  lines.push({ text: source.slice(start), start });
  return lines;
}

function lineSpan(line: Line, from: number, to: number): LineSpan {
  const at: number[] = [];
  for (let col = from; col < to; col += 1) at.push(line.start + col);
  return { text: line.text.slice(from, to), at, eol: line.start + line.text.length };
}

function trimmedLine(line: Line): LineSpan {
  return lineSpan(line, indentOf(line.text), line.text.trimEnd().length);
}

function joinLines(parts: readonly LineSpan[]): Span {
  let text = "";
  const at: number[] = [];
  parts.forEach((part, k) => {
    if (k > 0) {
      text += "\n";
      at.push(parts[k - 1]!.eol);
    }
    text += part.text;
    for (const offset of part.at) at.push(offset);
  });
  return { text, at };
}

function subSpan(span: Span, from: number, to: number): Span {
  return { text: span.text.slice(from, to), at: span.at.slice(from, to) };
}

// --- blocks ---------------------------------------------------------------------------------------------

const HEADING = /^(#{2,4})( +)(.*?)(?: +#+ *)?$/;
// A list item's content starts after its marker and one space; the rest of the line is content as written.
const BULLET = /^( {0,3})([-*+]) (.*)$/;
const ORDERED = /^( {0,3})(\d{1,9})([.)]) (.*)$/;
const MAX_LIST_DEPTH = 2;

interface ListMarker {
  readonly indent: number;
  readonly ordered: boolean;
  readonly start: number;
  readonly delimiter: string;
  readonly contentIndent: number;
}

function listMarker(line: string): ListMarker | null {
  const bullet = BULLET.exec(line);
  if (bullet) {
    return {
      indent: bullet[1]!.length,
      ordered: false,
      start: 1,
      delimiter: bullet[2]!,
      contentIndent: line.length - bullet[3]!.length,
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
    };
  }
  return null;
}

function isBlank(line: Line): boolean {
  return line.text.trim().length === 0;
}

function parseBlocks(lines: readonly Line[], source: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line.text);
    if (heading) {
      const from = heading[1]!.length + heading[2]!.length;
      const content = parseInline(lineSpan(line, from, from + heading[3]!.length), source);
      blocks.push({ type: "heading", level: heading[1]!.length as 2 | 3 | 4, content });
      i += 1;
      continue;
    }
    if (isTopLevelMarker(line)) {
      const parsed = parseList(lines, i, 0, 1, source);
      blocks.push(parsed.block);
      i = parsed.next;
      continue;
    }
    const start = i;
    while (i < lines.length && !isBlank(lines[i]!) && (i === start || (!HEADING.test(lines[i]!.text) && !isTopLevelMarker(lines[i]!)))) {
      i += 1;
    }
    blocks.push(paragraphOf(lines.slice(start, i).map(trimmedLine), source));
  }
  return blocks;
}

function isTopLevelMarker(line: Line): boolean {
  const marker = listMarker(line.text);
  return marker !== null && marker.indent === 0;
}

/**
 * One list at `baseIndent`. An item's lines are its marker line plus following lines indented to its content;
 * an item at depth 2 keeps deeper markers as literal text, so nesting never exceeds `MAX_LIST_DEPTH`.
 */
function parseList(
  lines: readonly Line[],
  from: number,
  baseIndent: number,
  depth: number,
  source: string,
): { block: TextBlock; next: number } {
  const first = listMarker(lines[from]!.text.slice(baseIndent))!;
  const items: TextListItem[] = [];
  let i = from;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) break;
    const marker = indentOf(line.text) === baseIndent ? listMarker(line.text.slice(baseIndent)) : null;
    if (!marker || marker.ordered !== first.ordered || marker.delimiter !== first.delimiter) break;
    const contentIndent = baseIndent + marker.contentIndent;
    const children: TextBlock[] = [];
    const textLines: LineSpan[] = [lineSpan(line, contentIndent, line.text.length)];
    i += 1;
    while (i < lines.length && !isBlank(lines[i]!) && indentOf(lines[i]!.text) >= contentIndent) {
      const nested = depth < MAX_LIST_DEPTH ? listMarker(lines[i]!.text.slice(contentIndent)) : null;
      if (nested && nested.indent === 0) {
        if (textLines.length > 0) children.push(paragraphOf(textLines.splice(0), source));
        const parsed = parseList(lines, i, contentIndent, depth + 1, source);
        children.push(parsed.block);
        i = parsed.next;
        continue;
      }
      textLines.push(trimmedLine(lines[i]!));
      i += 1;
    }
    if (textLines.length > 0) children.push(paragraphOf(textLines, source));
    items.push({ children });
  }
  const block: TextBlock = first.ordered
    ? { type: "list", ordered: true, start: first.start, items }
    : { type: "list", ordered: false, items };
  return { block, next: i };
}

function paragraphOf(lines: readonly LineSpan[], source: string): TextBlock {
  return { type: "paragraph", content: parseInline(joinLines(lines), source) };
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

// --- inline ---------------------------------------------------------------------------------------------

/**
 * Strong (`**`, `__`), emphasis (`*`, `_`) and code spans; any other character, unmatched ones included, is text.
 * Every `<` outside a code span is matched as raw HTML against the whole source at its own offset, because a
 * tag can hold blank lines or emphasis delimiters that the block and inline slicing here would cut it at.
 */
function parseInline(span: Span, source: string): TextInline[] {
  const input = span.text;
  const out: TextInline[] = [];
  let text = "";
  const flush = () => {
    if (text.length > 0) out.push({ type: "text", text });
    text = "";
  };
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "`") {
      const run = runLength(input, i, "`");
      const close = findCodeClose(input, i + run, run);
      if (close >= 0) {
        flush();
        out.push({ type: "code", code: trimCodeSpan(input.slice(i + run, close)) });
        i = close + run;
        continue;
      }
      text += input.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === "*" || ch === "_") {
      const run = runLength(input, i, ch);
      const width = run >= 2 ? 2 : 1;
      const delim = ch.repeat(width);
      if (canOpen(input, i, width, ch)) {
        const close = findDelimiterClose(input, i + width, delim, ch);
        if (close >= 0) {
          flush();
          out.push({ type: width === 2 ? "strong" : "emphasis", content: parseInline(subSpan(span, i + width, close), source) });
          i = close + width;
          continue;
        }
      }
      text += input.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === "<" && isRawHtmlAt(source, span.at[i]!)) throw new RawHtml(span.at[i]!);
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

/**
 * An opening tag (attribute values may be quoted and hold `<`, `>`, delimiters or line breaks), a closing tag,
 * a comment, CDATA, a declaration or a processing instruction. Sticky: it matches at `lastIndex` only.
 */
const HTML_TAG =
  /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>|<!--|<!\[CDATA\[|<![A-Za-z]|<\?/y;

function isRawHtmlAt(source: string, offset: number): boolean {
  HTML_TAG.lastIndex = offset;
  return HTML_TAG.test(source);
}

class RawHtml extends Error {
  readonly offset: number;
  constructor(offset: number) {
    super("raw HTML");
    this.offset = offset;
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
      const headText = head ? blockText(head, "") : "";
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
