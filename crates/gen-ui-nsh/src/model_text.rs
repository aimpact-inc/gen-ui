//! Strict A2UI model-text parser (`plain` and `markdown-subset`) producing `nsh_base::text_view::Document`.
//!
//! Matches `src/core/text/index.ts` rules so checked plain text and rendered `TextView` documents come
//! from one deterministic parse:
//! - Headings `##`, `###`, `####` (levels 2..=4)
//! - Bullet (`-`, `*`, `+`) and ordered (`1.`, `1)`) lists up to depth 2
//! - Inline code spans and CommonMark `*`/`_` flanking delimiter runs (strong/emphasis, max depth 16)
//! - Fences and thematic/setext break lines stay literal paragraphs (fences inside list items reject)
//! - Raw HTML (`<` followed by `[A-Za-z/!?]` in source or projected text outside code spans) rejects
//! - Citation markers appended as `CustomNode` (`genui-citation`) so model text cannot forge them.

use std::collections::BTreeMap;

use nsh_base::text_view::{Block, ColumnAlign, CustomNode, Document, Inline, ListItem};
use serde_json::Value;

/// Text format declared by a catalog component's `com_aimpact_genui.textFormat` extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextFormat {
    Plain,
    MarkdownSubset,
}

/// Successful parse result: an NSH `TextView` document plus its plain-text projection.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedModelText {
    pub document: Document,
    pub plain_text: String,
}

/// Rejection when model text uses markup outside the allowed subset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextMarkupError {
    pub offset: usize,
    pub message: String,
}

/// Custom inline node name used for citation markers.
pub const CITATION_NODE_NAME: &str = "genui-citation";

const MAX_LIST_DEPTH: usize = 2;
const MAX_INLINE_DEPTH: usize = 16;

const RAW_HTML_MSG: &str =
    "Raw HTML is outside the markdown subset and cannot be shown as literal text";
const ITEM_FENCE_MSG: &str =
    "A code fence inside a list item is outside the markdown subset and cannot be shown as literal text";
const INLINE_DEPTH_MSG: &str =
    "Inline strong and emphasis nesting deeper than 16 is outside the markdown subset and cannot be shown as literal text";

/// Reads the declared text format for `prop` from a component definition JSON object.
#[must_use]
pub fn text_format_of(component_schema: Option<&Value>, prop: &str) -> TextFormat {
    let Some(val) = component_schema
        .and_then(|s| s.get("metadata"))
        .and_then(|m| m.get("extensions"))
        .and_then(|e| e.get("com_aimpact_genui"))
        .and_then(|g| g.get("textFormat"))
        .and_then(|t| t.as_object())
        .and_then(|t| t.get(prop))
        .and_then(Value::as_str)
    else {
        return TextFormat::Plain;
    };
    if val == "markdown-subset" {
        TextFormat::MarkdownSubset
    } else {
        TextFormat::Plain
    }
}

/// Parses model text in `format`. Plain text becomes a single literal paragraph.
pub fn parse_model_text(source: &str, format: TextFormat) -> Result<ParsedModelText, TextMarkupError> {
    if format == TextFormat::Plain {
        let content = if source.is_empty() {
            Vec::new()
        } else {
            vec![Inline::text(source)]
        };
        let document = Document::new(vec![Block::paragraph(content)]);
        return Ok(ParsedModelText {
            document,
            plain_text: source.to_owned(),
        });
    }

    let lines = split_lines(source);
    let mut scan = Scan::new(source);
    let blocks = parse_blocks(&lines, &mut scan);
    if let Some(err) = scan.rejected {
        return Err(err);
    }
    let plain_text = project_plain_text(&blocks);
    Ok(ParsedModelText {
        document: Document::new(blocks),
        plain_text,
    })
}

/// Appends citation markers as `CustomNode` inline nodes at the end of `document`.
#[must_use]
pub fn with_citations(mut document: Document, citations: &[String]) -> Document {
    if citations.is_empty() {
        return document;
    }
    let markers: Vec<Inline> = citations
        .iter()
        .enumerate()
        .map(|(i, component_id)| {
            let mut attributes = BTreeMap::new();
            attributes.insert("componentId".to_owned(), component_id.clone());
            attributes.insert("index".to_owned(), (i + 1).to_string());
            let mut node = CustomNode::new(CITATION_NODE_NAME);
            node.attributes = attributes;
            Inline::Custom(node)
        })
        .collect();

    if let Some(Block::Paragraph { content, .. } | Block::Heading { content, .. }) =
        document.blocks.last_mut()
    {
        content.extend(markers);
        return document;
    }
    document.blocks.push(Block::paragraph(markers));
    document
}

/// Projects blocks to the checked plain text seen by the reader.
#[must_use]
pub fn project_plain_text(blocks: &[Block]) -> String {
    blocks
        .iter()
        .map(|b| block_text(b, ""))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn inline_text(inlines: &[Inline]) -> String {
    let mut out = String::new();
    for node in inlines {
        match node {
            Inline::Text { text } => out.push_str(text),
            Inline::Code { code } => out.push_str(code),
            Inline::Strong { content } | Inline::Emphasis { content } => {
                out.push_str(&inline_text(content));
            }
            _ => {}
        }
    }
    out
}

fn block_text(block: &Block, indent: &str) -> String {
    match block {
        Block::Paragraph { content, .. } | Block::Heading { content, .. } => {
            format!("{indent}{}", inline_text(content))
        }
        Block::List {
            ordered,
            start,
            items,
            ..
        } => items
            .iter()
            .enumerate()
            .map(|(index, item)| {
                let marker = if *ordered {
                    format!("{}. ", *start + index as u32)
                } else {
                    String::new()
                };
                let mut iter = item.children.iter();
                let head_text = iter.next().map(|h| block_text(h, "")).unwrap_or_default();
                let mut lines = vec![format!("{indent}{marker}{head_text}")];
                let child_indent = format!("{indent}  ");
                for child in iter {
                    lines.push(block_text(child, &child_indent));
                }
                lines.join("\n")
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

// --- Source lines & spans (UTF-16 offsets matching JS string offsets) ---------

struct Line<'a> {
    text: &'a str,
    start_u16: usize,
}

#[derive(Clone)]
struct Span {
    chars: Vec<char>,
    at: Vec<usize>,
}

impl Span {
    fn from_slice(text: &str, base_u16: usize) -> Self {
        let mut chars = Vec::new();
        let mut at = Vec::new();
        let mut pos = base_u16;
        for ch in text.chars() {
            chars.push(ch);
            at.push(pos);
            pos += ch.len_utf16();
        }
        Self { chars, at }
    }

    fn as_string(&self) -> String {
        self.chars.iter().collect()
    }
}

struct LineSpan {
    span: Span,
    eol_u16: usize,
}

struct Scan {
    source_chars: Vec<(usize, char)>,
    rejected: Option<TextMarkupError>,
}

impl Scan {
    fn new(source: &str) -> Self {
        let mut source_chars = Vec::new();
        let mut pos = 0usize;
        for ch in source.chars() {
            source_chars.push((pos, ch));
            pos += ch.len_utf16();
        }
        Self {
            source_chars,
            rejected: None,
        }
    }

    fn char_after_u16(&self, offset: usize) -> Option<char> {
        let idx = self
            .source_chars
            .binary_search_by_key(&offset, |(o, _)| *o)
            .ok()?;
        self.source_chars.get(idx + 1).map(|(_, c)| *c)
    }

    fn reject(&mut self, offset: usize, message: &str) {
        if self.rejected.as_ref().is_none_or(|e| offset < e.offset) {
            self.rejected = Some(TextMarkupError {
                offset,
                message: message.to_owned(),
            });
        }
    }
}

fn split_lines(source: &str) -> Vec<Line<'_>> {
    let mut lines = Vec::new();
    let bytes = source.as_bytes();
    let mut start = 0usize;
    let mut start_u16 = 0usize;
    let mut cur_u16 = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\r' || b == b'\n' {
            lines.push(Line {
                text: &source[start..i],
                start_u16,
            });
            if b == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
                cur_u16 += 2;
            } else {
                i += 1;
                cur_u16 += 1;
            }
            start = i;
            start_u16 = cur_u16;
        } else {
            let ch = source[i..].chars().next().expect("valid utf-8 char");
            i += ch.len_utf8();
            cur_u16 += ch.len_utf16();
        }
    }
    lines.push(Line {
        text: &source[start..],
        start_u16,
    });
    lines
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn line_span(line: &Line<'_>, from_byte: usize, to_byte: usize) -> LineSpan {
    let prefix_u16: usize = line.text[..from_byte].chars().map(char::len_utf16).sum();
    let total_u16: usize = line.text.chars().map(char::len_utf16).sum();
    LineSpan {
        span: Span::from_slice(&line.text[from_byte..to_byte], line.start_u16 + prefix_u16),
        eol_u16: line.start_u16 + total_u16,
    }
}

fn trimmed_line(line: &Line<'_>) -> LineSpan {
    let from = indent_of(line.text);
    let to = line.text.trim_end().len();
    if from > to {
        line_span(line, 0, 0)
    } else {
        line_span(line, from, to)
    }
}

fn join_lines(parts: &[LineSpan]) -> Span {
    let mut chars = Vec::new();
    let mut at = Vec::new();
    for (k, part) in parts.iter().enumerate() {
        if k > 0 {
            chars.push('\n');
            at.push(parts[k - 1].eol_u16);
        }
        chars.extend_from_slice(&part.span.chars);
        at.extend_from_slice(&part.span.at);
    }
    Span { chars, at }
}

// --- Block parsing ----------------------------------------------------------

fn parse_fence_open(line: &str) -> Option<(char, usize)> {
    let trimmed = line.trim_start_matches(' ');
    if trimmed.starts_with("```") {
        let count = trimmed.bytes().take_while(|&b| b == b'`').count();
        let rest = &trimmed[count..];
        if !rest.contains('`') {
            return Some(('`', count));
        }
    } else if trimmed.starts_with("~~~") {
        let count = trimmed.bytes().take_while(|&b| b == b'~').count();
        return Some(('~', count));
    }
    None
}

fn is_closing_fence(line: &str, ch: char, min_len: usize) -> bool {
    let trimmed = line.trim_start_matches(' ');
    let run = trimmed.chars().take_while(|&c| c == ch).count();
    if run < min_len {
        return false;
    }
    trimmed[run * ch.len_utf8()..]
        .chars()
        .all(|c| c == ' ' || c == '\t')
}

fn is_break_line(line: &str) -> bool {
    let s = line.trim_matches([' ', '\t']);
    if s.is_empty() {
        return false;
    }
    if s.bytes().all(|b| b == b'=') || s.bytes().all(|b| b == b'-') {
        return true;
    }
    let first = s.as_bytes()[0];
    if matches!(first, b'-' | b'*' | b'_') {
        let mut count = 0usize;
        for b in s.bytes() {
            if b == first {
                count += 1;
            } else if b != b' ' && b != b'\t' {
                return false;
            }
        }
        return count >= 3;
    }
    false
}

fn is_literal_line(line: &str) -> bool {
    parse_fence_open(line).is_some() || is_break_line(line)
}

fn parse_heading(line: &str) -> Option<(u8, usize, usize)> {
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    if !(2..=4).contains(&hashes) {
        return None;
    }
    let rest = &line[hashes..];
    let spaces = rest.bytes().take_while(|&b| b == b' ').count();
    if spaces == 0 {
        return None;
    }
    let content_start = hashes + spaces;
    let raw_content = &line[content_start..];
    // Optional closing ` ### ` suffix.
    let trimmed_right_spaces = raw_content.trim_end_matches(' ');
    let without_hashes = trimmed_right_spaces.trim_end_matches('#');
    let content_end = if without_hashes.len() < trimmed_right_spaces.len()
        && without_hashes.ends_with(' ')
    {
        content_start + without_hashes.len() - 1
    } else {
        line.len()
    };
    Some((hashes as u8, content_start, content_end))
}

#[derive(Clone)]
struct ListMarker {
    indent: usize,
    ordered: bool,
    start: u32,
    delimiter: char,
    content_indent: usize,
}

fn parse_list_marker(line: &str) -> Option<ListMarker> {
    let spaces = line.bytes().take_while(|&b| b == b' ').count();
    if spaces > 3 {
        return None;
    }
    let rest = &line[spaces..];
    let first = rest.as_bytes().first().copied()?;
    if matches!(first, b'-' | b'*' | b'+') && rest.as_bytes().get(1) == Some(&b' ') {
        return Some(ListMarker {
            indent: spaces,
            ordered: false,
            start: 1,
            delimiter: first as char,
            content_indent: spaces + 2,
        });
    }
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if (1..=9).contains(&digits) {
        let delim = rest.as_bytes().get(digits).copied()?;
        if (delim == b'.' || delim == b')') && rest.as_bytes().get(digits + 1) == Some(&b' ') {
            let start = rest[..digits].parse::<u32>().ok()?;
            return Some(ListMarker {
                indent: spaces,
                ordered: true,
                start,
                delimiter: delim as char,
                content_indent: spaces + digits + 2,
            });
        }
    }
    None
}

fn is_top_level_marker(line: &str) -> bool {
    parse_list_marker(line).is_some_and(|m| m.indent == 0)
}

fn fence_end(lines: &[Line<'_>], from: usize) -> usize {
    let Some((ch, min_len)) = parse_fence_open(lines[from].text) else {
        return from + 1;
    };
    for (idx, line) in lines.iter().enumerate().skip(from + 1) {
        if is_closing_fence(line.text, ch, min_len) {
            return idx + 1;
        }
    }
    lines.len()
}

fn literal_block(parts: &[LineSpan], scan: &mut Scan) -> Block {
    let span = join_lines(parts);
    check_run(scan, &span.chars, &span.at);
    let text = span.as_string();
    Block::paragraph(if text.is_empty() {
        Vec::new()
    } else {
        vec![Inline::text(text)]
    })
}

fn parse_blocks(lines: &[Line<'_>], scan: &mut Scan) -> Vec<Block> {
    let mut blocks = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        let line = &lines[i];
        if line.text.trim().is_empty() {
            i += 1;
            continue;
        }
        if parse_fence_open(line.text).is_some() {
            let end = fence_end(lines, i);
            let parts: Vec<LineSpan> = lines[i..end]
                .iter()
                .map(|l| line_span(l, 0, l.text.len()))
                .collect();
            blocks.push(literal_block(&parts, scan));
            i = end;
            continue;
        }
        if is_break_line(line.text) {
            blocks.push(literal_block(&[trimmed_line(line)], scan));
            i += 1;
            continue;
        }
        if let Some((level, start, end)) = parse_heading(line.text) {
            let span = line_span(line, start, end).span;
            let content = parse_inline(&span, scan);
            blocks.push(Block::Heading {
                level,
                content,
                anchor: None,
                align: ColumnAlign::None,
            });
            i += 1;
            continue;
        }
        if is_top_level_marker(line.text) {
            let (block, next) = parse_list(lines, i, 0, 1, scan);
            blocks.push(block);
            i = next;
            continue;
        }
        let start = i;
        while i < lines.len()
            && !lines[i].text.trim().is_empty()
            && (i == start
                || (parse_heading(lines[i].text).is_none()
                    && !is_top_level_marker(lines[i].text)
                    && !is_literal_line(lines[i].text)))
        {
            i += 1;
        }
        let parts: Vec<LineSpan> = lines[start..i].iter().map(trimmed_line).collect();
        blocks.push(paragraph_of(&parts, scan));
    }
    blocks
}

fn parse_list(
    lines: &[Line<'_>],
    from: usize,
    base_indent: usize,
    depth: usize,
    scan: &mut Scan,
) -> (Block, usize) {
    let first = parse_list_marker(&lines[from].text[base_indent..]).expect("list marker");
    let mut items = Vec::new();
    let mut i = from;

    while i < lines.len() {
        let line = &lines[i];
        if line.text.trim().is_empty() || is_literal_line(line.text) {
            break;
        }
        let marker = if indent_of(line.text) == base_indent && line.text.len() >= base_indent {
            parse_list_marker(&line.text[base_indent..])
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
        let mut children: Vec<Block> = Vec::new();
        let mut text_lines = vec![line_span(line, content_indent, line.text.len())];
        reject_item_fence(scan, &text_lines[0].span);
        i += 1;

        while i < lines.len()
            && !lines[i].text.trim().is_empty()
            && indent_of(lines[i].text) >= content_indent
        {
            if parse_fence_open(lines[i].text).is_some() {
                reject_item_fence(scan, &trimmed_line(&lines[i]).span);
            } else if is_break_line(lines[i].text) {
                break;
            }
            let nested = if depth < MAX_LIST_DEPTH && lines[i].text.len() >= content_indent {
                parse_list_marker(&lines[i].text[content_indent..])
            } else {
                None
            };
            if nested.as_ref().is_some_and(|m| m.indent == 0) {
                if !text_lines.is_empty() {
                    children.push(paragraph_of(&text_lines, scan));
                    text_lines.clear();
                }
                let (nested_block, next_i) =
                    parse_list(lines, i, content_indent, depth + 1, scan);
                children.push(nested_block);
                i = next_i;
                continue;
            }
            text_lines.push(trimmed_line(&lines[i]));
            i += 1;
        }
        if !text_lines.is_empty() {
            children.push(paragraph_of(&text_lines, scan));
        }
        items.push(ListItem::new(children));
    }

    let block = Block::List {
        ordered: first.ordered,
        start: if first.ordered { first.start } else { 1 },
        loose: false,
        items,
    };
    (block, i)
}

fn reject_item_fence(scan: &mut Scan, content: &Span) {
    let text = content.as_string();
    if parse_fence_open(&text).is_some() {
        let lead = content.chars.iter().take_while(|c| c.is_whitespace()).count();
        if let Some(&offset) = content.at.get(lead) {
            scan.reject(offset, ITEM_FENCE_MSG);
        }
    }
}

fn paragraph_of(parts: &[LineSpan], scan: &mut Scan) -> Block {
    let span = join_lines(parts);
    Block::paragraph(parse_inline(&span, scan))
}

// --- Inline parsing ---------------------------------------------------------

enum InlineNode {
    Text {
        chars: Vec<char>,
        at: Vec<usize>,
    },
    Code(String),
    Elem {
        strong: bool,
        children: Vec<InlineNode>,
        depth: usize,
    },
    Delim(Delimiter),
}

struct Delimiter {
    ch: char,
    at: Vec<usize>,
    start: usize,
    end: usize,
    length: usize,
    can_open: bool,
    can_close: bool,
    seq: usize,
    inert: bool,
}

fn parse_inline(span: &Span, scan: &mut Scan) -> Vec<Inline> {
    let mut nodes = tokenize(span);
    resolve_emphasis(&mut nodes, scan);
    check_projection(scan, &nodes);
    if scan.rejected.is_some() {
        Vec::new()
    } else {
        to_inlines(&nodes)
    }
}

fn run_length(chars: &[char], from: usize, ch: char) -> usize {
    chars[from..].iter().take_while(|&&c| c == ch).count()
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

fn trim_code_span(code: &[char]) -> String {
    let s: String = code.iter().collect();
    if s.len() >= 2 && s.starts_with(' ') && s.ends_with(' ') && !s.trim().is_empty() {
        s[1..s.len() - 1].to_owned()
    } else {
        s
    }
}

fn is_space(ch: Option<char>) -> bool {
    ch.is_none_or(char::is_whitespace)
}

fn is_punct(ch: Option<char>) -> bool {
    let Some(c) = ch else { return false };
    c.is_ascii_punctuation() || (!c.is_alphanumeric() && !c.is_whitespace())
}

fn flanking(chars: &[char], at: usize, run: usize, ch: char) -> (bool, bool) {
    let before = at.checked_sub(1).and_then(|i| chars.get(i).copied());
    let after = chars.get(at + run).copied();
    let left = !is_space(after) && (!is_punct(after) || is_space(before) || is_punct(before));
    let right = !is_space(before) && (!is_punct(before) || is_space(after) || is_punct(after));
    if ch == '*' {
        (left, right)
    } else {
        (
            left && (!right || is_punct(before)),
            right && (!left || is_punct(after)),
        )
    }
}

fn tokenize(span: &Span) -> Vec<InlineNode> {
    let chars = &span.chars;
    let mut nodes = Vec::new();
    let mut text_chars = Vec::new();
    let mut text_at = Vec::new();
    let mut seq = 0usize;

    let flush = |nodes: &mut Vec<InlineNode>, text_chars: &mut Vec<char>, text_at: &mut Vec<usize>| {
        if !text_chars.is_empty() {
            nodes.push(InlineNode::Text {
                chars: std::mem::take(text_chars),
                at: std::mem::take(text_at),
            });
        }
    };

    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '`' {
            let run = run_length(chars, i, '`');
            if let Some(close) = find_code_close(chars, i + run, run) {
                flush(&mut nodes, &mut text_chars, &mut text_at);
                nodes.push(InlineNode::Code(trim_code_span(&chars[i + run..close])));
                i = close + run;
                continue;
            }
            text_chars.extend_from_slice(&chars[i..i + run]);
            text_at.extend_from_slice(&span.at[i..i + run]);
            i += run;
            continue;
        }
        if ch == '*' || ch == '_' {
            let run = run_length(chars, i, ch);
            flush(&mut nodes, &mut text_chars, &mut text_at);
            let (can_open, can_close) = flanking(chars, i, run, ch);
            nodes.push(InlineNode::Delim(Delimiter {
                ch,
                at: span.at[i..i + run].to_vec(),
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
        text_at.push(span.at[i]);
        i += 1;
    }
    flush(&mut nodes, &mut text_chars, &mut text_at);
    nodes
}

fn breaks_rule_of_three(opener: &Delimiter, closer: &Delimiter) -> bool {
    (opener.can_close || closer.can_open)
        && (opener.length + closer.length).is_multiple_of(3)
        && !(opener.length.is_multiple_of(3) && closer.length.is_multiple_of(3))
}

fn max_elem_depth(nodes: &[InlineNode]) -> usize {
    nodes
        .iter()
        .filter_map(|n| match n {
            InlineNode::Elem { depth, .. } => Some(*depth),
            _ => None,
        })
        .max()
        .unwrap_or(0)
}

fn resolve_emphasis(nodes: &mut Vec<InlineNode>, scan: &mut Scan) {
    let mut bottoms: BTreeMap<(char, bool, usize), isize> = BTreeMap::new();
    let mut i = 0usize;
    while i < nodes.len() {
        let (closer_ch, closer_can_open, closer_len, closer_seq) = match &nodes[i] {
            InlineNode::Delim(d) if !d.inert && d.can_close => {
                (d.ch, d.can_open, d.length, d.seq)
            }
            _ => {
                i += 1;
                continue;
            }
        };
        let key = (closer_ch, closer_can_open, closer_len % 3);
        let floor = bottoms.get(&key).copied().unwrap_or(-1);
        let mut opener_idx: Option<usize> = None;
        for j in (0..i).rev() {
            if let InlineNode::Delim(d) = &nodes[j] {
                if d.inert {
                    continue;
                }
                if (d.seq as isize) <= floor {
                    break;
                }
                if let InlineNode::Delim(closer) = &nodes[i]
                    && d.ch == closer.ch
                    && d.can_open
                    && !breaks_rule_of_three(d, closer)
                {
                    opener_idx = Some(j);
                    break;
                }
            }
        }
        let Some(o) = opener_idx else {
            bottoms.insert(key, closer_seq as isize - 1);
            if let InlineNode::Delim(d) = &mut nodes[i]
                && !d.can_open
            {
                d.inert = true;
            }
            i += 1;
            continue;
        };

        let (opener_avail, closer_avail) = match (&nodes[o], &nodes[i]) {
            (InlineNode::Delim(op), InlineNode::Delim(cl)) => {
                (op.end - op.start, cl.end - cl.start)
            }
            _ => unreachable!(),
        };
        let used = if opener_avail >= 2 && closer_avail >= 2 {
            2
        } else {
            1
        };
        let depth = max_elem_depth(&nodes[o + 1..i]) + 1;
        if depth == MAX_INLINE_DEPTH + 1
            && let InlineNode::Delim(op) = &nodes[o]
            && let Some(&offset) = op.at.get(op.end - used)
        {
            scan.reject(offset, INLINE_DEPTH_MSG);
        }

        let opener_empty = if let InlineNode::Delim(op) = &mut nodes[o] {
            op.end -= used;
            op.start == op.end
        } else {
            false
        };
        let closer_empty = if let InlineNode::Delim(cl) = &mut nodes[i] {
            cl.start += used;
            cl.start == cl.end
        } else {
            false
        };

        let inner: Vec<InlineNode> = nodes.drain(o + 1..i).collect();
        nodes.insert(
            o + 1,
            InlineNode::Elem {
                strong: used == 2,
                children: inner,
                depth,
            },
        );
        // Closer is now at o + 2.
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

fn to_inlines(nodes: &[InlineNode]) -> Vec<Inline> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let flush = |out: &mut Vec<Inline>, buf: &mut String| {
        if !buf.is_empty() {
            out.push(Inline::text(std::mem::take(buf)));
        }
    };
    for node in nodes {
        match node {
            InlineNode::Text { chars, .. } => buf.extend(chars),
            InlineNode::Delim(d) => {
                for _ in d.start..d.end {
                    buf.push(d.ch);
                }
            }
            InlineNode::Code(code) => {
                flush(&mut out, &mut buf);
                out.push(Inline::Code { code: code.clone() });
            }
            InlineNode::Elem {
                strong, children, ..
            } => {
                flush(&mut out, &mut buf);
                let content = to_inlines(children);
                if *strong {
                    out.push(Inline::Strong { content });
                } else {
                    out.push(Inline::Emphasis { content });
                }
            }
        }
    }
    flush(&mut out, &mut buf);
    out
}

// --- Raw HTML rejection -----------------------------------------------------

fn is_tag_open(ch: char) -> bool {
    ch.is_ascii_alphabetic() || matches!(ch, '/' | '!' | '?')
}

fn check_run(scan: &mut Scan, chars: &[char], at: &[usize]) {
    for i in 0..chars.len() {
        if chars[i] != '<' {
            continue;
        }
        let offset = at[i];
        let next_projected = chars.get(i + 1).copied();
        let next_source = scan.char_after_u16(offset);
        if next_projected.is_some_and(is_tag_open) || next_source.is_some_and(is_tag_open) {
            scan.reject(offset, RAW_HTML_MSG);
        }
    }
}

fn check_projection(scan: &mut Scan, nodes: &[InlineNode]) {
    let mut chars = Vec::new();
    let mut at = Vec::new();
    collect_projection(scan, nodes, &mut chars, &mut at);
    check_run(scan, &chars, &at);
}

fn collect_projection(
    scan: &mut Scan,
    nodes: &[InlineNode],
    chars: &mut Vec<char>,
    at: &mut Vec<usize>,
) {
    for node in nodes {
        match node {
            InlineNode::Elem { children, .. } => {
                collect_projection(scan, children, chars, at);
            }
            InlineNode::Code(_) => {
                check_run(scan, chars, at);
                chars.clear();
                at.clear();
            }
            InlineNode::Text {
                chars: c,
                at: offsets,
            } => {
                chars.extend_from_slice(c);
                at.extend_from_slice(offsets);
            }
            InlineNode::Delim(d) => {
                for idx in d.start..d.end {
                    chars.push(d.ch);
                    at.push(d.at[idx]);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_headings_lists_and_inline_emphasis() {
        let src = "## Summary\n\nAnnual revenue rose **12%** with `41.5%` margin and *9%* growth.\n\n- First\n  - Nested\n- Second";
        let parsed = parse_model_text(src, TextFormat::MarkdownSubset).expect("valid subset");
        assert_eq!(parsed.document.blocks.len(), 3);
        assert!(parsed.plain_text.contains("Annual revenue rose 12% with 41.5% margin and 9% growth."));
        assert!(parsed.plain_text.contains("First\n  Nested\nSecond"));
    }

    #[test]
    fn rejects_raw_html_in_source_and_projected_emphasis() {
        let err = parse_model_text("hello <script>x</script>", TextFormat::MarkdownSubset)
            .expect_err("raw html must reject");
        assert_eq!(err.offset, 6);

        let err2 = parse_model_text("hello <**br**>", TextFormat::MarkdownSubset)
            .expect_err("projected raw html must reject");
        assert_eq!(err2.offset, 6);

        // `<br>` inside inline code span is allowed.
        let ok = parse_model_text("use `<br>` tag", TextFormat::MarkdownSubset)
            .expect("code span exempts raw html");
        assert_eq!(ok.plain_text, "use <br> tag");
    }

    #[test]
    fn appends_citations_as_custom_nodes() {
        let parsed = parse_model_text("Revenue rose **12%**.", TextFormat::MarkdownSubset)
            .expect("valid");
        let doc = with_citations(parsed.document, &["kpi_blk".to_owned()]);
        let Block::Paragraph { content, .. } = &doc.blocks[0] else {
            panic!("expected paragraph");
        };
        assert!(matches!(
            content.last(),
            Some(Inline::Custom(node)) if node.name == CITATION_NODE_NAME
                && node.attributes.get("componentId").map(String::as_str) == Some("kpi_blk")
                && node.attributes.get("index").map(String::as_str) == Some("1")
        ));
    }
}
