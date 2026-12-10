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
  const scan: Scan = { source: text, rejected: null };
  const blocks = parseBlocks(splitLines(text), scan);
  if (scan.rejected !== null) return { ok: false, code: "text_markup", ...scan.rejected };
  const textDocument: TextDocument = { blocks };
  return { ok: true, document: textDocument, plainText: projectPlainText(textDocument) };
}

/** The text a reader sees: blocks separated by blank lines, list items on their own lines with their markers. */
export function projectPlainText(textDocument: TextDocument): string {
  return textDocument.blocks.map((block) => blockText(block, "")).join("\n\n");
}

// --- source spans -------------------------------------------------------------------------------------------

interface Line {
  readonly text: string;
  /** Source offset of the line's first character. */
  readonly start: number;
}

/**
 * Text cut out of the source with the source offset of each character. Block and inline parsing slice and
 * rejoin lines, so a rejection reads its offset here and the raw-HTML check reads the source itself.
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

function appendRange(target: number[], source: readonly number[], from: number, to: number): void {
  for (let i = from; i < to; i += 1) target.push(source[i]!);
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
    appendRange(at, part.at, 0, part.at.length);
  });
  return { text, at };
}

// --- blocks ---------------------------------------------------------------------------------------------

const HEADING = /^(#{2,4})( +)(.*?)(?: +#+ *)?$/;
// A list item's content starts after its marker and one space; the rest of the line is content as written.
const BULLET = /^( {0,3})([-*+]) (.*)$/;
const ORDERED = /^( {0,3})(\d{1,9})([.)]) (.*)$/;
const MAX_LIST_DEPTH = 2;
/** A line that opens a code fence (any info string; a backtick fence's info has no backtick). */
const FENCE = /^ *(?:(`{3,})[^`]*|(~{3,}).*)$/;
/** Thematic breaks (`---`, `* * *`, `___`) and setext underlines (`===`, `---`). */
const BREAK_LINE = /^ *(?:([-*_])(?:[ \t]*\1){2,}|=+|-+)[ \t]*$/;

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

function parseBlocks(lines: readonly Line[], scan: Scan): TextBlock[] {
  const blocks: TextBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    // Fences, thematic breaks and setext underlines are outside the subset: their lines stay literal text,
    // never code, a list or a heading.
    if (FENCE.test(line.text)) {
      const end = fenceEnd(lines, i);
      blocks.push(literalBlock(lines.slice(i, end).map((l) => lineSpan(l, 0, l.text.length)), scan));
      i = end;
      continue;
    }
    if (BREAK_LINE.test(line.text)) {
      blocks.push(literalBlock([trimmedLine(line)], scan));
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line.text);
    if (heading) {
      const from = heading[1]!.length + heading[2]!.length;
      const content = parseInline(lineSpan(line, from, from + heading[3]!.length), scan);
      blocks.push({ type: "heading", level: heading[1]!.length as 2 | 3 | 4, content });
      i += 1;
      continue;
    }
    if (isTopLevelMarker(line)) {
      const parsed = parseList(lines, i, 0, 1, scan);
      blocks.push(parsed.block);
      i = parsed.next;
      continue;
    }
    const start = i;
    while (i < lines.length && !isBlank(lines[i]!) && (i === start || (!HEADING.test(lines[i]!.text) && !isTopLevelMarker(lines[i]!) && !isLiteralLine(lines[i]!)))) {
      i += 1;
    }
    blocks.push(paragraphOf(lines.slice(start, i).map(trimmedLine), scan));
  }
  return blocks;
}

function isLiteralLine(line: Line): boolean {
  return FENCE.test(line.text) || BREAK_LINE.test(line.text);
}

/** Index after the fence's closing line, or the end of the text when the fence is never closed. */
function fenceEnd(lines: readonly Line[], from: number): number {
  const open = FENCE.exec(lines[from]!.text)!;
  const marker = open[1] ?? open[2]!;
  const ch = marker[0]!;
  for (let i = from + 1; i < lines.length; i += 1) {
    if (isClosingFence(lines[i]!.text, ch, marker.length)) return i + 1;
  }
  return lines.length;
}

function isClosingFence(line: string, ch: string, minLength: number): boolean {
  let i = 0;
  while (line[i] === " ") i += 1;
  const run = runLength(line, i, ch);
  if (run < minLength) return false;
  for (let j = i + run; j < line.length; j += 1) {
    if (line[j] !== " " && line[j] !== "\t") return false;
  }
  return true;
}

/** Lines shown exactly as written in one text node; raw HTML in them is rejected, as no code span exempts it. */
function literalBlock(lines: readonly LineSpan[], scan: Scan): TextBlock {
  const span = joinLines(lines);
  checkRun(scan, span.text, span.at);
  return { type: "paragraph", content: span.text.length > 0 ? [{ type: "text", text: span.text }] : [] };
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
  scan: Scan,
): { block: TextBlock; next: number } {
  const first = listMarker(lines[from]!.text.slice(baseIndent))!;
  const items: TextListItem[] = [];
  let i = from;
  while (i < lines.length) {
    const line = lines[i]!;
    // A thematic break or fence line ends the list before it could read as a sibling marker (`- - -`).
    if (isBlank(line) || isLiteralLine(line)) break;
    const marker = indentOf(line.text) === baseIndent ? listMarker(line.text.slice(baseIndent)) : null;
    if (!marker || marker.ordered !== first.ordered || marker.delimiter !== first.delimiter) break;
    const contentIndent = baseIndent + marker.contentIndent;
    const children: TextBlock[] = [];
    const textLines: LineSpan[] = [lineSpan(line, contentIndent, line.text.length)];
    rejectItemFence(scan, textLines[0]!);
    i += 1;
    while (i < lines.length && !isBlank(lines[i]!) && indentOf(lines[i]!.text) >= contentIndent) {
      if (FENCE.test(lines[i]!.text)) rejectItemFence(scan, trimmedLine(lines[i]!));
      else if (BREAK_LINE.test(lines[i]!.text)) break;
      const nested = depth < MAX_LIST_DEPTH ? listMarker(lines[i]!.text.slice(contentIndent)) : null;
      if (nested && nested.indent === 0) {
        if (textLines.length > 0) children.push(paragraphOf(textLines.splice(0), scan));
        const parsed = parseList(lines, i, contentIndent, depth + 1, scan);
        children.push(parsed.block);
        i = parsed.next;
        continue;
      }
      textLines.push(trimmedLine(lines[i]!));
      i += 1;
    }
    if (textLines.length > 0) children.push(paragraphOf(textLines, scan));
    items.push({ children });
  }
  const block: TextBlock = first.ordered
    ? { type: "list", ordered: true, start: first.start, items }
    : { type: "list", ordered: false, items };
  return { block, next: i };
}

/**
 * A fence cannot stay literal inside a list item without breaking the item's continuation and numbering, so a
 * fence-opening line in item content is rejected at its first fence character.
 */
function rejectItemFence(scan: Scan, content: Span): void {
  if (FENCE.test(content.text)) reject(scan, content.at[indentOf(content.text)]!, ITEM_FENCE);
}

function paragraphOf(lines: readonly LineSpan[], scan: Scan): TextBlock {
  return { type: "paragraph", content: parseInline(joinLines(lines), scan) };
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

// --- inline ---------------------------------------------------------------------------------------------

const MAX_INLINE_DEPTH = 16;

/** An inline node while emphasis is resolved; text and delimiter characters keep their source offsets. */
type InlineNode =
  | { readonly kind: "text"; readonly text: string; readonly at: readonly number[] }
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "elem"; readonly type: "strong" | "emphasis"; readonly children: InlineNode[]; readonly depth: number }
  | Delimiter;

/** A `*` or `_` run; `at[start..end)` holds the offsets of its characters not yet used by a match. */
interface Delimiter {
  readonly kind: "delim";
  readonly ch: "*" | "_";
  readonly at: readonly number[];
  start: number;
  end: number;
  /** Length of the run as written, for the rule of three. */
  readonly length: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  /** Position among the delimiter runs of the inline, in source order. */
  readonly seq: number;
  inert: boolean;
}

/**
 * Code spans, then strong and emphasis by the CommonMark delimiter-run algorithm (flanking runs, the rule of
 * three, openers bottoms) limited to `*` and `_`; every other character, unmatched delimiters included, is text.
 */
function parseInline(span: Span, scan: Scan): TextInline[] {
  const nodes = tokenize(span);
  resolveEmphasis(nodes, scan);
  checkProjection(scan, nodes);
  return scan.rejected !== null ? [] : toTextInlines(nodes);
}

function tokenize(span: Span): InlineNode[] {
  const input = span.text;
  const nodes: InlineNode[] = [];
  let text = "";
  let at: number[] = [];
  let seq = 0;
  const flush = () => {
    if (text.length > 0) nodes.push({ kind: "text", text, at });
    text = "";
    at = [];
  };
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "`") {
      const run = runLength(input, i, "`");
      const close = findCodeClose(input, i + run, run);
      if (close >= 0) {
        flush();
        nodes.push({ kind: "code", code: trimCodeSpan(input.slice(i + run, close)) });
        i = close + run;
        continue;
      }
      text += input.slice(i, i + run);
      appendRange(at, span.at, i, i + run);
      i += run;
      continue;
    }
    if (ch === "*" || ch === "_") {
      const run = runLength(input, i, ch);
      flush();
      nodes.push({ kind: "delim", ch, at: span.at, start: i, end: i + run, length: run, ...flanking(input, i, run, ch), seq, inert: false });
      seq += 1;
      i += run;
      continue;
    }
    text += ch;
    at.push(span.at[i]!);
    i += 1;
  }
  flush();
  return nodes;
}

function flanking(input: string, at: number, run: number, ch: "*" | "_"): { canOpen: boolean; canClose: boolean } {
  const before = codePointBefore(input, at);
  const after = codePointAt(input, at + run);
  const left = !isSpace(after) && (!isPunctuation(after) || isSpace(before) || isPunctuation(before));
  const right = !isSpace(before) && (!isPunctuation(before) || isSpace(after) || isPunctuation(after));
  if (ch === "*") return { canOpen: left, canClose: right };
  return { canOpen: left && (!right || isPunctuation(before)), canClose: right && (!left || isPunctuation(after)) };
}

function resolveEmphasis(nodes: InlineNode[], scan: Scan): void {
  // Per closer kind, the delimiter `seq` at or below which no opener can match it any more.
  const bottoms = new Map<string, number>();
  let i = 0;
  while (i < nodes.length) {
    const closer = nodes[i]!;
    if (closer.kind !== "delim" || closer.inert || !closer.canClose) {
      i += 1;
      continue;
    }
    const key = `${closer.ch}${closer.canOpen ? 1 : 0}${closer.length % 3}`;
    const floor = bottoms.get(key) ?? -1;
    let o = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      const n = nodes[j]!;
      if (n.kind !== "delim" || n.inert) continue;
      if (n.seq <= floor) break;
      if (n.ch === closer.ch && n.canOpen && !breaksRuleOfThree(n, closer)) {
        o = j;
        break;
      }
    }
    if (o < 0) {
      bottoms.set(key, closer.seq - 1);
      if (!closer.canOpen) closer.inert = true;
      i += 1;
      continue;
    }
    const opener = nodes[o] as Delimiter;
    const use = opener.end - opener.start >= 2 && closer.end - closer.start >= 2 ? 2 : 1;
    const depth = maxElemDepth(nodes, o + 1, i) + 1;
    // Record the pair that first exceeds the limit. Keep matching outer delimiters because they can
    // expose raw HTML earlier in the projection.
    if (depth === MAX_INLINE_DEPTH + 1) reject(scan, opener.at[opener.end - use]!, INLINE_DEPTH);
    opener.end -= use;
    closer.start += use;
    nodes.splice(o + 1, i - o - 1, {
      kind: "elem",
      type: use === 2 ? "strong" : "emphasis",
      children: nodes.slice(o + 1, i),
      depth,
    });
    i = o + 2;
    if (opener.start === opener.end) {
      nodes.splice(o, 1);
      i -= 1;
    }
    if (closer.start === closer.end) nodes.splice(i, 1);
  }
}

function maxElemDepth(nodes: readonly InlineNode[], from: number, to: number): number {
  let max = 0;
  for (let i = from; i < to; i += 1) {
    const node = nodes[i]!;
    if (node.kind === "elem" && node.depth > max) max = node.depth;
  }
  return max;
}

function breaksRuleOfThree(opener: Delimiter, closer: Delimiter): boolean {
  return (
    (opener.canClose || closer.canOpen) &&
    (opener.length + closer.length) % 3 === 0 &&
    !(opener.length % 3 === 0 && closer.length % 3 === 0)
  );
}

function toTextInlines(nodes: readonly InlineNode[]): TextInline[] {
  const out: TextInline[] = [];
  let text = "";
  const flush = () => {
    if (text.length > 0) out.push({ type: "text", text });
    text = "";
  };
  for (const node of nodes) {
    if (node.kind === "text") text += node.text;
    else if (node.kind === "delim") text += node.ch.repeat(node.end - node.start);
    else {
      flush();
      out.push(node.kind === "code" ? { type: "code", code: node.code } : { type: node.type, content: toTextInlines(node.children) });
    }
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

/** The whole code point ending just before `index`, so an astral symbol such as an emoji is classified as one. */
function codePointBefore(input: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const low = input.charCodeAt(index - 1);
  const high = index >= 2 ? input.charCodeAt(index - 2) : 0;
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? input.slice(index - 2, index) : input[index - 1];
}

function codePointAt(input: string, index: number): string | undefined {
  const cp = input.codePointAt(index);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
}

/** Line ends and the start and end of the inline count as white space, as in CommonMark. */
function isSpace(ch: string | undefined): boolean {
  return ch === undefined || /\s/u.test(ch);
}

function isPunctuation(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{P}\p{S}]/u.test(ch);
}

// --- raw HTML ---------------------------------------------------------------------------------------------

/** The source being parsed and the construct found at the lowest source offset that cannot stay literal. */
interface Scan {
  readonly source: string;
  rejected: { readonly offset: number; readonly message: string } | null;
}

const RAW_HTML = "Raw HTML is outside the markdown subset and cannot be shown as literal text";
const ITEM_FENCE = "A code fence inside a list item is outside the markdown subset and cannot be shown as literal text";
const INLINE_DEPTH = `Inline strong and emphasis nesting deeper than ${MAX_INLINE_DEPTH} is outside the markdown subset and cannot be shown as literal text`;

function reject(scan: Scan, offset: number, message: string): void {
  if (scan.rejected === null || offset < scan.rejected.offset) scan.rejected = { offset, message };
}

/** A character after `<` that opens raw HTML: a tag name, a closing tag, a comment or declaration, a processing instruction. */
const TAG_OPEN = /^[A-Za-z/!?]$/;

/**
 * Raw HTML is a `<` outside an emitted code node followed by a tag-open character, either in the source or in
 * the text the reader sees (`<**br**>` shows `<br>`). The first such `<` in the source is the rejected one.
 */
function checkRun(scan: Scan, text: string, at: readonly number[]): void {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "<") continue;
    const offset = at[i]!;
    const next = [text[i + 1], scan.source[offset + 1]];
    if (next.some((ch) => ch !== undefined && TAG_OPEN.test(ch))) reject(scan, offset, RAW_HTML);
  }
}

/** Checks each run of non-code text as the reader sees it: strong and emphasis are transparent, code ends a run. */
function checkProjection(scan: Scan, nodes: readonly InlineNode[]): void {
  let text = "";
  let at: number[] = [];
  // Rejected spans can still contain deeply nested elements after delimiter resolution.
  const stack = [nodes.values()];
  while (stack.length > 0) {
    const next = stack[stack.length - 1]!.next();
    if (next.done) {
      stack.pop();
      continue;
    }
    const node = next.value;
    if (node.kind === "elem") {
      stack.push(node.children.values());
    } else if (node.kind === "code") {
      checkRun(scan, text, at);
      text = "";
      at = [];
    } else if (node.kind === "text") {
      text += node.text;
      appendRange(at, node.at, 0, node.at.length);
    } else {
      text += node.ch.repeat(node.end - node.start);
      appendRange(at, node.at, node.start, node.end);
    }
  }
  checkRun(scan, text, at);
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
