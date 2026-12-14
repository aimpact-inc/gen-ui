//! Model-text parser: the single Rust authority for `plain` and `markdown-subset` markup.
//!
//! Mirrors `src/core/text/index.ts` exactly: headings (`##`–`####`), 2-level lists, code spans,
//! CommonMark `*`/`_` emphasis/strong (flanking runs, rule of three, openers bottoms, max depth 16),
//! literal code fences / thematic breaks / setext underlines, and raw-HTML rejection on both
//! source and rendered projection. Error offsets are UTF-16 code unit indices for JS parity.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Key of the gen-ui extension in `ComponentDefinition.metadata.extensions`.
pub const GENUI_EXTENSION_KEY: &str = "com_aimpact_genui";

const MAX_LIST_DEPTH: usize = 2;
const MAX_INLINE_DEPTH: usize = 16;

const RAW_HTML_MSG: &str =
    "Raw HTML is outside the markdown subset and cannot be shown as literal text";
const ITEM_FENCE_MSG: &str =
    "A code fence inside a list item is outside the markdown subset and cannot be shown as literal text";
const INLINE_DEPTH_MSG: &str =
    "Inline strong and emphasis nesting deeper than 16 is outside the markdown subset and cannot be shown as literal text";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelTextFormat {
    #[serde(rename = "plain")]
    Plain,
    #[serde(rename = "markdown-subset")]
    MarkdownSubset,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TextInline {
    Text { text: String },
    Strong { content: Vec<TextInline> },
    Emphasis { content: Vec<TextInline> },
    Code { code: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextListItem {
    pub children: Vec<TextBlock>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TextBlock {
    Paragraph {
        content: Vec<TextInline>,
    },
    Heading {
        level: u8,
        content: Vec<TextInline>,
    },
    List {
        ordered: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        start: Option<u64>,
        items: Vec<TextListItem>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextDocument {
    pub blocks: Vec<TextBlock>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextMarkupError {
    pub code: String,
    pub offset: usize,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedText {
    Ok {
        document: TextDocument,
        plain_text: String,
    },
    Err(TextMarkupError),
}

/// Reads `metadata.extensions.com_aimpact_genui.textFormat[prop]` from a component definition.
pub fn text_format_of(component_definition: &Value, prop: &str) -> Result<ModelTextFormat, String> {
    let decl = component_definition
        .as_object()
        .and_then(|m| m.get("metadata"))
        .and_then(Value::as_object)
        .and_then(|m| m.get("extensions"))
        .and_then(Value::as_object)
        .and_then(|m| m.get(GENUI_EXTENSION_KEY))
        .and_then(Value::as_object);
    let Some(formats_val) = decl.and_then(|d| d.get("textFormat")) else {
        return Ok(ModelTextFormat::Plain);
    };
    let Some(table) = formats_val.as_object() else {
        return Err(format!(
            "{GENUI_EXTENSION_KEY}.textFormat must be an object keyed by prop name"
        ));
    };
    let Some(val) = table.get(prop) else {
        return Ok(ModelTextFormat::Plain);
    };
    if val.as_str() == Some("markdown-subset") {
        Ok(ModelTextFormat::MarkdownSubset)
    } else {
        Err(format!(
            "{GENUI_EXTENSION_KEY}.textFormat.{prop} must be \"markdown-subset\", got {val}"
        ))
    }
}

/// Parses model text in `format`. Plain text is one paragraph holding the string unchanged.
#[must_use]
pub fn parse_model_text(text: &str, format: ModelTextFormat) -> ParsedText {
    if format == ModelTextFormat::Plain {
        let content = if text.is_empty() {
            Vec::new()
        } else {
            vec![TextInline::Text {
                text: text.to_owned(),
            }]
        };
        return ParsedText::Ok {
            document: TextDocument {
                blocks: vec![TextBlock::Paragraph { content }],
            },
            plain_text: text.to_owned(),
        };
    }

    let mut scan = Scan {
        source: text,
        rejected: None,
    };
    let lines = split_lines(text);
    let blocks = parse_blocks(&lines, &mut scan);
    if let Some((offset, message)) = scan.rejected {
        return ParsedText::Err(TextMarkupError {
            code: "text_markup".to_owned(),
            offset,
            message,
        });
    }
    let document = TextDocument { blocks };
    let plain_text = project_plain_text(&document);
    ParsedText::Ok {
        document,
        plain_text,
    }
}

/// Projects a parsed `TextDocument` into the plain text shown to the reader.
#[must_use]
pub fn project_plain_text(doc: &TextDocument) -> String {
    doc.blocks
        .iter()
        .map(|b| block_text(b, ""))
        .collect::<Vec<_>>()
        .join("\n\n")
}

// --- source spans --------------------------------------------------------------------------

struct Line {
    text: String,
    /// Per-char UTF-16 offset in the original source.
    char_u16: Vec<usize>,
    /// Per-char UTF-8 byte offset in the original source.
    char_byte: Vec<usize>,
    /// UTF-16 offset of the end of this line (position of its line terminator).
    eol_u16: usize,
    /// UTF-8 byte offset of the end of this line.
    eol_byte: usize,
}

#[derive(Clone)]
struct Span {
    chars: Vec<char>,
    u16_at: Vec<usize>,
    byte_at: Vec<usize>,
    eol_u16: usize,
    eol_byte: usize,
}

impl Span {
    fn as_string(&self) -> String {
        self.chars.iter().collect()
    }
}

struct Scan<'a> {
    source: &'a str,
    rejected: Option<(usize, String)>,
}

fn reject(scan: &mut Scan<'_>, offset: usize, message: &str) {
    match &scan.rejected {
        None => scan.rejected = Some((offset, message.to_owned())),
        Some((prev, _)) if offset < *prev => scan.rejected = Some((offset, message.to_owned())),
        _ => {}
    }
}

fn split_lines(source: &str) -> Vec<Line> {
    let mut lines = Vec::new();
    let bytes = source.as_bytes();
    let mut byte_idx = 0usize;
    let mut u16_idx = 0usize;
    let mut line_start_byte = 0usize;

    let mut char_u16 = Vec::new();
    let mut char_byte = Vec::new();

    while byte_idx < bytes.len() {
        let ch = source[byte_idx..].chars().next().unwrap();
        if ch == '\r' || ch == '\n' {
            lines.push(Line {
                text: source[line_start_byte..byte_idx].to_owned(),
                char_u16: std::mem::take(&mut char_u16),
                char_byte: std::mem::take(&mut char_byte),
                eol_u16: u16_idx,
                eol_byte: byte_idx,
            });
            if ch == '\r' && byte_idx + 1 < bytes.len() && bytes[byte_idx + 1] == b'\n' {
                byte_idx += 2;
                u16_idx += 2;
            } else {
                byte_idx += 1;
                u16_idx += 1;
            }
            line_start_byte = byte_idx;
        } else {
            char_u16.push(u16_idx);
            char_byte.push(byte_idx);
            byte_idx += ch.len_utf8();
            u16_idx += ch.len_utf16();
        }
    }

    lines.push(Line {
        text: source[line_start_byte..].to_owned(),
        char_u16,
        char_byte,
        eol_u16: u16_idx,
        eol_byte: bytes.len(),
    });
    lines
}

fn line_span_chars(line: &Line, from_char: usize, to_char: usize) -> Span {
    let all_chars: Vec<char> = line.text.chars().collect();
    let to = to_char.min(all_chars.len());
    let from = from_char.min(to);
    Span {
        chars: all_chars[from..to].to_vec(),
        u16_at: line.char_u16[from..to].to_vec(),
        byte_at: line.char_byte[from..to].to_vec(),
        eol_u16: line.eol_u16,
        eol_byte: line.eol_byte,
    }
}

fn trimmed_line_span(line: &Line) -> Span {
    let chars: Vec<char> = line.text.chars().collect();
    let start = chars.iter().take_while(|&&c| is_js_whitespace(c)).count();
    let end = chars.len()
        - chars
            .iter()
            .rev()
            .take_while(|&&c| is_js_whitespace(c))
            .count();
    let end = end.max(start);
    line_span_chars(line, start, end)
}

fn join_spans(parts: &[Span]) -> Span {
    let mut chars = Vec::new();
    let mut u16_at = Vec::new();
    let mut byte_at = Vec::new();
    for (k, part) in parts.iter().enumerate() {
        if k > 0 {
            chars.push('\n');
            u16_at.push(parts[k - 1].eol_u16);
            byte_at.push(parts[k - 1].eol_byte);
        }
        chars.extend_from_slice(&part.chars);
        u16_at.extend_from_slice(&part.u16_at);
        byte_at.extend_from_slice(&part.byte_at);
    }
    let last = parts.last();
    Span {
        chars,
        u16_at,
        byte_at,
        eol_u16: last.map_or(0, |p| p.eol_u16),
        eol_byte: last.map_or(0, |p| p.eol_byte),
    }
}

fn indent_chars(text: &str) -> usize {
    text.chars().take_while(|&c| is_js_whitespace(c)).count()
}

fn indent_u16_or_chars_prefix(text: &str, skip_chars: usize) -> &str {
    let mut iter = text.char_indices();
    for _ in 0..skip_chars {
        if iter.next().is_none() {
            return "";
        }
    }
    match iter.next() {
        Some((idx, _)) => &text[idx..],
        None => "",
    }
}

fn is_blank(line: &Line) -> bool {
    line.text.chars().all(is_js_whitespace)
}

// --- block patterns ------------------------------------------------------------------------

fn heading_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(#{2,4})( +)(.*?)(?: +#+ *)?$").unwrap())
}

fn bullet_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^( {0,3})([-*+]) (.*)$").unwrap())
}

fn ordered_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^( {0,3})(\d{1,9})([.)]) (.*)$").unwrap())
}

fn fence_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^ *(?:(`{3,})[^`]*|(~{3,}).*)$").unwrap())
}

/// Thematic breaks (`---`, `* * *`, `___`) and setext underlines (`===`, `---`).
fn is_break_line(text: &str) -> bool {
    let s = text.trim_start_matches(' ');
    if s.is_empty() {
        return false;
    }
    let trimmed = s.trim_end_matches([' ', '\t']);
    if trimmed.is_empty() {
        return false;
    }
    let first = trimmed.chars().next().unwrap();
    // Setext underlines: `=+` or `-+` (no internal spaces).
    if (first == '=' || first == '-') && trimmed.chars().all(|c| c == first) {
        return true;
    }
    // Thematic breaks: 3+ of `-`, `*`, or `_` with optional spaces/tabs between.
    if first == '-' || first == '*' || first == '_' {
        let mut count = 0usize;
        for c in trimmed.chars() {
            if c == first {
                count += 1;
            } else if c != ' ' && c != '\t' {
                return false;
            }
        }
        return count >= 3;
    }
    false
}

fn is_literal_line(line: &Line) -> bool {
    fence_re().is_match(&line.text) || is_break_line(&line.text)
}

struct ListMarker {
    indent: usize,
    ordered: bool,
    start: u64,
    delimiter: char,
    content_indent: usize,
}

fn list_marker(line: &str) -> Option<ListMarker> {
    if let Some(caps) = bullet_re().captures(line) {
        let indent = caps[1].len();
        let delimiter = caps[2].chars().next().unwrap();
        let rest_chars = caps[3].chars().count();
        let total_chars = line.chars().count();
        return Some(ListMarker {
            indent,
            ordered: false,
            start: 1,
            delimiter,
            content_indent: total_chars - rest_chars,
        });
    }
    if let Some(caps) = ordered_re().captures(line) {
        let indent = caps[1].len();
        let start = caps[2].parse::<u64>().ok()?;
        let delimiter = caps[3].chars().next().unwrap();
        let rest_chars = caps[4].chars().count();
        let total_chars = line.chars().count();
        return Some(ListMarker {
            indent,
            ordered: true,
            start,
            delimiter,
            content_indent: total_chars - rest_chars,
        });
    }
    None
}

fn is_top_level_marker(line: &Line) -> bool {
    list_marker(&line.text).is_some_and(|m| m.indent == 0)
}

fn fence_end(lines: &[Line], from: usize) -> usize {
    let caps = fence_re().captures(&lines[from].text).unwrap();
    let marker = caps.get(1).or_else(|| caps.get(2)).unwrap().as_str();
    let ch = marker.chars().next().unwrap();
    let min_len = marker.len();
    for (idx, line) in lines.iter().enumerate().skip(from + 1) {
        if is_closing_fence(&line.text, ch, min_len) {
            return idx + 1;
        }
    }
    lines.len()
}

fn is_closing_fence(line: &str, ch: char, min_len: usize) -> bool {
    let rest = line.trim_start_matches(' ');
    let run = rest.chars().take_while(|&c| c == ch).count();
    if run < min_len {
        return false;
    }
    rest.chars().skip(run).all(|c| c == ' ' || c == '\t')
}

fn parse_blocks(lines: &[Line], scan: &mut Scan<'_>) -> Vec<TextBlock> {
    let mut blocks = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = &lines[i];
        if is_blank(line) {
            i += 1;
            continue;
        }
        if fence_re().is_match(&line.text) {
            let end = fence_end(lines, i);
            let spans: Vec<Span> = lines[i..end]
                .iter()
                .map(|l| line_span_chars(l, 0, l.char_u16.len()))
                .collect();
            blocks.push(literal_block(&spans, scan));
            i = end;
            continue;
        }
        if is_break_line(&line.text) {
            blocks.push(literal_block(&[trimmed_line_span(line)], scan));
            i += 1;
            continue;
        }
        if let Some(caps) = heading_re().captures(&line.text) {
            let level = caps[1].len() as u8;
            let from_chars = caps[1].len() + caps[2].len();
            let text_chars = caps[3].chars().count();
            let span = line_span_chars(line, from_chars, from_chars + text_chars);
            let content = parse_inline(&span, scan);
            blocks.push(TextBlock::Heading { level, content });
            i += 1;
            continue;
        }
        if is_top_level_marker(line) {
            let (block, next) = parse_list(lines, i, 0, 1, scan);
            blocks.push(block);
            i = next;
            continue;
        }
        let start = i;
        while i < lines.len()
            && !is_blank(&lines[i])
            && (i == start
                || (!heading_re().is_match(&lines[i].text)
                    && !is_top_level_marker(&lines[i])
                    && !is_literal_line(&lines[i])))
        {
            i += 1;
        }
        let spans: Vec<Span> = lines[start..i].iter().map(trimmed_line_span).collect();
        blocks.push(paragraph_of(&spans, scan));
    }
    blocks
}

fn literal_block(spans: &[Span], scan: &mut Scan<'_>) -> TextBlock {
    let joined = join_spans(spans);
    check_run(scan, &joined.chars, &joined.u16_at, &joined.byte_at);
    let text = joined.as_string();
    let content = if text.is_empty() {
        Vec::new()
    } else {
        vec![TextInline::Text { text }]
    };
    TextBlock::Paragraph { content }
}

fn reject_item_fence(scan: &mut Scan<'_>, content: &Span) {
    let text = content.as_string();
    if fence_re().is_match(&text) {
        let idx = indent_chars(&text);
        if let Some(&u16_off) = content.u16_at.get(idx) {
            reject(scan, u16_off, ITEM_FENCE_MSG);
        }
    }
}

fn parse_list(
    lines: &[Line],
    from: usize,
    base_indent: usize,
    depth: usize,
    scan: &mut Scan<'_>,
) -> (TextBlock, usize) {
    let first = list_marker(indent_u16_or_chars_prefix(&lines[from].text, base_indent)).unwrap();
    let mut items = Vec::new();
    let mut i = from;
    while i < lines.len() {
        let line = &lines[i];
        if is_blank(line) || is_literal_line(line) {
            break;
        }
        let marker = if indent_chars(&line.text) == base_indent {
            list_marker(indent_u16_or_chars_prefix(&line.text, base_indent))
        } else {
            None
        };
        let Some(marker) = marker else {
            break;
        };
        if marker.ordered != first.ordered || marker.delimiter != first.delimiter {
            break;
        }
        let content_indent = base_indent + marker.content_indent;
        let mut children = Vec::new();
        let mut text_lines = vec![line_span_chars(line, content_indent, line.char_u16.len())];
        reject_item_fence(scan, &text_lines[0]);
        i += 1;
        while i < lines.len()
            && !is_blank(&lines[i])
            && indent_chars(&lines[i].text) >= content_indent
        {
            if fence_re().is_match(&lines[i].text) {
                reject_item_fence(scan, &trimmed_line_span(&lines[i]));
            } else if is_break_line(&lines[i].text) {
                break;
            }
            let nested = if depth < MAX_LIST_DEPTH {
                list_marker(indent_u16_or_chars_prefix(&lines[i].text, content_indent))
            } else {
                None
            };
            if let Some(n) = nested
                && n.indent == 0
            {
                if !text_lines.is_empty() {
                    children.push(paragraph_of(&text_lines, scan));
                    text_lines.clear();
                }
                let (nested_block, next_i) = parse_list(lines, i, content_indent, depth + 1, scan);
                children.push(nested_block);
                i = next_i;
                continue;
            }
            text_lines.push(trimmed_line_span(&lines[i]));
            i += 1;
        }
        if !text_lines.is_empty() {
            children.push(paragraph_of(&text_lines, scan));
        }
        items.push(TextListItem { children });
    }
    let block = if first.ordered {
        TextBlock::List {
            ordered: true,
            start: Some(first.start),
            items,
        }
    } else {
        TextBlock::List {
            ordered: false,
            start: None,
            items,
        }
    };
    (block, i)
}

fn paragraph_of(lines: &[Span], scan: &mut Scan<'_>) -> TextBlock {
    let joined = join_spans(lines);
    TextBlock::Paragraph {
        content: parse_inline(&joined, scan),
    }
}

// --- inline --------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum ElemKind {
    Strong,
    Emphasis,
}

struct Delimiter {
    ch: char,
    u16_at: Vec<usize>,
    byte_at: Vec<usize>,
    start: usize,
    end: usize,
    length: usize,
    can_open: bool,
    can_close: bool,
    seq: usize,
    inert: bool,
}

enum InlineNode {
    Text {
        chars: Vec<char>,
        u16_at: Vec<usize>,
        byte_at: Vec<usize>,
    },
    Code {
        code: String,
    },
    Elem {
        kind: ElemKind,
        children: Vec<InlineNode>,
        depth: usize,
    },
    Delim(Delimiter),
}

impl Drop for InlineNode {
    fn drop(&mut self) {
        // Avoid recursive Drop overflowing the smaller WASM stack on deeply nested emphasis spans.
        if let Self::Elem { children, .. } = self
            && !children.is_empty()
        {
            let mut stack = std::mem::take(children);
            while let Some(mut node) = stack.pop() {
                if let Self::Elem {
                    children: inner, ..
                } = &mut node
                {
                    stack.append(inner);
                }
            }
        }
    }
}

fn parse_inline(span: &Span, scan: &mut Scan<'_>) -> Vec<TextInline> {
    let mut nodes = tokenize(span);
    resolve_emphasis(&mut nodes, scan);
    check_projection(scan, &nodes);
    if scan.rejected.is_some() {
        Vec::new()
    } else {
        to_text_inlines(&nodes)
    }
}

fn run_length(chars: &[char], at: usize, ch: char) -> usize {
    let mut n = 0;
    while at + n < chars.len() && chars[at + n] == ch {
        n += 1;
    }
    n
}

fn find_code_close(chars: &[char], from: usize, run: usize) -> Option<usize> {
    let mut i = from;
    while i < chars.len() {
        if chars[i] == '`' {
            let len = run_length(chars, i, '`');
            if len == run {
                return Some(i);
            }
            i += len;
            continue;
        }
        i += 1;
    }
    None
}

fn trim_code_span(code: String) -> String {
    if code.len() >= 2
        && code.starts_with(' ')
        && code.ends_with(' ')
        && !code.chars().all(is_js_whitespace)
    {
        code[1..code.len() - 1].to_owned()
    } else {
        code
    }
}

fn tokenize(span: &Span) -> Vec<InlineNode> {
    let input = &span.chars;
    let mut nodes = Vec::new();
    let mut text_chars = Vec::new();
    let mut text_u16 = Vec::new();
    let mut text_byte = Vec::new();
    let mut seq = 0usize;

    let flush = |nodes: &mut Vec<InlineNode>,
                 tc: &mut Vec<char>,
                 tu: &mut Vec<usize>,
                 tb: &mut Vec<usize>| {
        if !tc.is_empty() {
            nodes.push(InlineNode::Text {
                chars: std::mem::take(tc),
                u16_at: std::mem::take(tu),
                byte_at: std::mem::take(tb),
            });
        }
    };

    let mut i = 0;
    while i < input.len() {
        let ch = input[i];
        if ch == '`' {
            let run = run_length(input, i, '`');
            if let Some(close) = find_code_close(input, i + run, run) {
                flush(&mut nodes, &mut text_chars, &mut text_u16, &mut text_byte);
                let code: String = input[i + run..close].iter().collect();
                nodes.push(InlineNode::Code {
                    code: trim_code_span(code),
                });
                i = close + run;
                continue;
            }
            text_chars.extend_from_slice(&input[i..i + run]);
            text_u16.extend_from_slice(&span.u16_at[i..i + run]);
            text_byte.extend_from_slice(&span.byte_at[i..i + run]);
            i += run;
            continue;
        }
        if ch == '*' || ch == '_' {
            let run = run_length(input, i, ch);
            flush(&mut nodes, &mut text_chars, &mut text_u16, &mut text_byte);
            let (can_open, can_close) = flanking(input, i, run, ch);
            nodes.push(InlineNode::Delim(Delimiter {
                ch,
                u16_at: span.u16_at[i..i + run].to_vec(),
                byte_at: span.byte_at[i..i + run].to_vec(),
                start: 0,
                end: run,
                length: run,
                can_open,
                can_close,
                seq,
                inert: false,
            }));
            seq += 1;
            i += run;
            continue;
        }
        text_chars.push(ch);
        text_u16.push(span.u16_at[i]);
        text_byte.push(span.byte_at[i]);
        i += 1;
    }
    flush(&mut nodes, &mut text_chars, &mut text_u16, &mut text_byte);
    nodes
}

fn flanking(input: &[char], at: usize, run: usize, ch: char) -> (bool, bool) {
    let before = if at > 0 { Some(input[at - 1]) } else { None };
    let after = input.get(at + run).copied();
    let left = !is_space(after)
        && (!is_punctuation(after) || is_space(before) || is_punctuation(before));
    let right = !is_space(before)
        && (!is_punctuation(before) || is_space(after) || is_punctuation(after));
    if ch == '*' {
        (left, right)
    } else {
        (
            left && (!right || is_punctuation(before)),
            right && (!left || is_punctuation(after)),
        )
    }
}

fn breaks_rule_of_three(opener: &Delimiter, closer: &Delimiter) -> bool {
    (opener.can_close || closer.can_open)
        && (opener.length + closer.length).is_multiple_of(3)
        && !(opener.length.is_multiple_of(3) && closer.length.is_multiple_of(3))
}

fn max_elem_depth(nodes: &[InlineNode], from: usize, to: usize) -> usize {
    let mut max = 0;
    for node in &nodes[from..to] {
        if let InlineNode::Elem { depth, .. } = node
            && *depth > max
        {
            max = *depth;
        }
    }
    max
}

fn resolve_emphasis(nodes: &mut Vec<InlineNode>, scan: &mut Scan<'_>) {
    let mut bottoms: BTreeMap<(char, bool, usize), isize> = BTreeMap::new();
    let mut i = 0usize;
    while i < nodes.len() {
        let (closer_ch, closer_can_open, closer_len, closer_seq, closer_rem) = match &nodes[i] {
            InlineNode::Delim(d) if !d.inert && d.can_close => {
                (d.ch, d.can_open, d.length, d.seq, d.end - d.start)
            }
            _ => {
                i += 1;
                continue;
            }
        };

        let key = (closer_ch, closer_can_open, closer_len % 3);
        let floor = *bottoms.get(&key).unwrap_or(&-1);

        let mut found_o = None;
        for j in (0..i).rev() {
            if let InlineNode::Delim(d) = &nodes[j] {
                if d.inert {
                    continue;
                }
                if (d.seq as isize) <= floor {
                    break;
                }
                if d.ch == closer_ch && d.can_open {
                    let closer_ref = match &nodes[i] {
                        InlineNode::Delim(c) => c,
                        _ => unreachable!(),
                    };
                    if !breaks_rule_of_three(d, closer_ref) {
                        found_o = Some(j);
                        break;
                    }
                }
            }
        }

        let Some(o) = found_o else {
            bottoms.insert(key, closer_seq as isize - 1);
            if let InlineNode::Delim(c) = &mut nodes[i]
                && !c.can_open
            {
                c.inert = true;
            }
            i += 1;
            continue;
        };

        let opener_rem = match &nodes[o] {
            InlineNode::Delim(d) => d.end - d.start,
            _ => unreachable!(),
        };
        let use_count = if opener_rem >= 2 && closer_rem >= 2 {
            2
        } else {
            1
        };
        let depth = max_elem_depth(nodes, o + 1, i) + 1;
        if depth == MAX_INLINE_DEPTH + 1
            && let InlineNode::Delim(d) = &nodes[o]
        {
            reject(scan, d.u16_at[d.end - use_count], INLINE_DEPTH_MSG);
        }

        let opener_empty = match &mut nodes[o] {
            InlineNode::Delim(d) => {
                d.end -= use_count;
                d.start == d.end
            }
            _ => unreachable!(),
        };
        let closer_empty = match &mut nodes[i] {
            InlineNode::Delim(d) => {
                d.start += use_count;
                d.start == d.end
            }
            _ => unreachable!(),
        };

        let children: Vec<InlineNode> = nodes.drain((o + 1)..i).collect();
        let kind = if use_count == 2 {
            ElemKind::Strong
        } else {
            ElemKind::Emphasis
        };
        nodes.insert(
            o + 1,
            InlineNode::Elem {
                kind,
                children,
                depth,
            },
        );
        i = o + 2;
        if opener_empty {
            nodes.remove(o);
            i -= 1;
        }
        if closer_empty {
            nodes.remove(i);
        }
    }
}

fn to_text_inlines(nodes: &[InlineNode]) -> Vec<TextInline> {
    let mut out = Vec::new();
    let mut text = String::new();
    let flush = |out: &mut Vec<TextInline>, text: &mut String| {
        if !text.is_empty() {
            out.push(TextInline::Text {
                text: std::mem::take(text),
            });
        }
    };
    for node in nodes {
        match node {
            InlineNode::Text { chars, .. } => {
                for &c in chars {
                    text.push(c);
                }
            }
            InlineNode::Delim(d) => {
                for _ in d.start..d.end {
                    text.push(d.ch);
                }
            }
            InlineNode::Code { code } => {
                flush(&mut out, &mut text);
                out.push(TextInline::Code { code: code.clone() });
            }
            InlineNode::Elem { kind, children, .. } => {
                flush(&mut out, &mut text);
                let content = to_text_inlines(children);
                match kind {
                    ElemKind::Strong => out.push(TextInline::Strong { content }),
                    ElemKind::Emphasis => out.push(TextInline::Emphasis { content }),
                }
            }
        }
    }
    flush(&mut out, &mut text);
    out
}

// --- raw HTML check ------------------------------------------------------------------------

fn is_tag_open(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '/' || ch == '!' || ch == '?'
}

fn check_run(scan: &mut Scan<'_>, chars: &[char], u16_at: &[usize], byte_at: &[usize]) {
    for i in 0..chars.len() {
        if chars[i] != '<' {
            continue;
        }
        let u16_off = u16_at[i];
        let byte_off = byte_at[i];
        let next_in_run = chars.get(i + 1).copied();
        let next_in_source = scan.source.get(byte_off + 1..).and_then(|s| s.chars().next());
        if next_in_run.is_some_and(is_tag_open) || next_in_source.is_some_and(is_tag_open) {
            reject(scan, u16_off, RAW_HTML_MSG);
        }
    }
}

fn check_projection(scan: &mut Scan<'_>, nodes: &[InlineNode]) {
    let mut chars = Vec::new();
    let mut u16_at = Vec::new();
    let mut byte_at = Vec::new();
    let mut stack: Vec<std::slice::Iter<'_, InlineNode>> = vec![nodes.iter()];

    while let Some(top) = stack.last_mut() {
        match top.next() {
            None => {
                stack.pop();
            }
            Some(InlineNode::Elem { children, .. }) => {
                stack.push(children.iter());
            }
            Some(InlineNode::Code { .. }) => {
                check_run(scan, &chars, &u16_at, &byte_at);
                chars.clear();
                u16_at.clear();
                byte_at.clear();
            }
            Some(InlineNode::Text {
                chars: tc,
                u16_at: tu,
                byte_at: tb,
            }) => {
                chars.extend_from_slice(tc);
                u16_at.extend_from_slice(tu);
                byte_at.extend_from_slice(tb);
            }
            Some(InlineNode::Delim(d)) => {
                for _ in d.start..d.end {
                    chars.push(d.ch);
                }
                u16_at.extend_from_slice(&d.u16_at[d.start..d.end]);
                byte_at.extend_from_slice(&d.byte_at[d.start..d.end]);
            }
        }
    }
    check_run(scan, &chars, &u16_at, &byte_at);
}

// --- plain-text projection -----------------------------------------------------------------

fn inline_text(content: &[TextInline]) -> String {
    let mut out = String::new();
    for node in content {
        match node {
            TextInline::Text { text } => out.push_str(text),
            TextInline::Code { code } => out.push_str(code),
            TextInline::Strong { content } | TextInline::Emphasis { content } => {
                out.push_str(&inline_text(content));
            }
        }
    }
    out
}

fn block_text(block: &TextBlock, indent: &str) -> String {
    match block {
        TextBlock::Paragraph { content } | TextBlock::Heading { content, .. } => {
            format!("{indent}{}", inline_text(content))
        }
        TextBlock::List {
            ordered,
            start,
            items,
        } => {
            let base = start.unwrap_or(1);
            items
                .iter()
                .enumerate()
                .map(|(idx, item)| {
                    let marker = if *ordered {
                        format!("{}. ", base + idx as u64)
                    } else {
                        String::new()
                    };
                    let head_text = item
                        .children
                        .first()
                        .map_or_else(String::new, |head| block_text(head, ""));
                    let mut lines = vec![format!("{indent}{marker}{head_text}")];
                    let child_indent = format!("{indent}  ");
                    for child in item.children.iter().skip(1) {
                        lines.push(block_text(child, &child_indent));
                    }
                    lines.join("\n")
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
    }
}

// --- character classification --------------------------------------------------------------

fn is_js_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{FEFF}'
}

fn is_space(ch: Option<char>) -> bool {
    ch.is_none_or(is_js_whitespace)
}

/// Compact Unicode `\p{P}` (Punctuation) + `\p{S}` (Symbol) classifier for CommonMark flanking.
fn is_punctuation(ch: Option<char>) -> bool {
    let Some(c) = ch else {
        return false;
    };
    if c.is_ascii() {
        return c.is_ascii_punctuation();
    }
    let cp = c as u32;
    matches!(
        cp,
        0x00A1..=0x00BF
            | 0x00D7
            | 0x00F7
            | 0x02B9..=0x02BA
            | 0x02C2..=0x02CF
            | 0x02D2..=0x02DF
            | 0x02E5..=0x02EF
            | 0x037E
            | 0x0387
            | 0x055A..=0x055F
            | 0x0589..=0x058A
            | 0x05BE
            | 0x05C0
            | 0x05C3
            | 0x05C6
            | 0x05F3..=0x05F4
            | 0x0609..=0x060F
            | 0x061B
            | 0x061E..=0x061F
            | 0x066A..=0x066D
            | 0x06D4
            | 0x06DE
            | 0x06E9
            | 0x0964..=0x0965
            | 0x2010..=0x2027
            | 0x2030..=0x205E
            | 0x20A0..=0x20CF
            | 0x2100..=0x214F
            | 0x2190..=0x23FF
            | 0x2460..=0x27FF
            | 0x2900..=0x2BFF
            | 0x2E00..=0x2E7F
            | 0x3001..=0x3004
            | 0x3008..=0x3020
            | 0x3030
            | 0x3036..=0x3037
            | 0x303D..=0x303F
            | 0x309B..=0x309C
            | 0x30A0
            | 0x30FB
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6B
            | 0xFF01..=0xFF0F
            | 0xFF1A..=0xFF20
            | 0xFF3B..=0xFF40
            | 0xFF5B..=0xFF65
            | 0xFFE0..=0xFFEE
            | 0x1F000..=0x1FAFF
    )
}
