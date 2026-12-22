//! Model-text parser: the single Rust authority for `plain` and `markdown-subset` markup.
//!
//! Used by both `gen-ui-host` (for plain-text projection before Host text/number checks) and
//! `gen-ui-nsh` (for converting the structured AST into NSH `TextView` documents) so the text
//! checked by the Host and the document rendered to the reader always come from one deterministic
//! parse.
//!
//! Supported `markdown-subset` features:
//! - Headings `##`, `###`, `####` (levels 2..=4, with optional closing ` ### ` suffix)
//! - Bullet (`-`, `*`, `+`) and ordered (`1.`, `1)`) lists up to depth 2
//! - Inline code spans and CommonMark `*`/`_` flanking delimiter runs (strong/emphasis, rule of
//!   three, openers bottoms, max nesting depth 16)
//! - Code fences, thematic breaks, and setext underlines stay literal paragraphs (fences inside
//!   list items reject fail-closed)
//! - Raw HTML (`<` followed by `[A-Za-z/!?]` in either source or rendered projection outside code
//!   spans) rejects fail-closed at the lowest UTF-16 code unit offset for JS/WASM parity
//! - Citation nodes ([`CitationNode`]) are attached explicitly via [`with_citations`] after
//!   parsing and are never parsed from model text so untrusted text cannot forge them.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::OnceLock;

use regex_lite::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Key of the gen-ui extension in `ComponentDefinition.metadata.extensions` (ADR-068 D1).
pub const GENUI_EXTENSION_KEY: &str = "com_aimpact_genui";

/// Custom inline node name used by renderers (e.g. NSH `TextView`) for citation markers.
pub const CITATION_NODE_NAME: &str = "genui-citation";

/// Machine-readable error code emitted in [`TextMarkupError::code`].
pub const TEXT_MARKUP_ERROR_CODE: &str = "text_markup";

/// Maximum supported list nesting depth in `markdown-subset`.
pub const MAX_LIST_DEPTH: usize = 2;

/// Maximum supported inline strong/emphasis nesting depth in `markdown-subset`.
pub const MAX_INLINE_DEPTH: usize = 16;

const RAW_HTML_MSG: &str =
    "Raw HTML is outside the markdown subset and cannot be shown as literal text";
const ITEM_FENCE_MSG: &str =
    "A code fence inside a list item is outside the markdown subset and cannot be shown as literal text";
const INLINE_DEPTH_MSG: &str =
    "Inline strong and emphasis nesting deeper than 16 is outside the markdown subset and cannot be shown as literal text";

/// Text format declared by a catalog component's `com_aimpact_genui.textFormat` extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum TextFormat {
    #[default]
    #[serde(rename = "plain")]
    Plain,
    #[serde(rename = "markdown-subset")]
    MarkdownSubset,
}

impl TextFormat {
    /// Returns the canonical wire representation (`"plain"` or `"markdown-subset"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Plain => "plain",
            Self::MarkdownSubset => "markdown-subset",
        }
    }
}

impl fmt::Display for TextFormat {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Citation marker attached after parsing (never parsed from untrusted model text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitationNode {
    /// ID of the cited evidence component.
    pub component_id: String,
    /// 1-based display index of this citation.
    pub index: usize,
}

/// Inline node within a [`ModelTextDocument`] paragraph or heading.
///
/// Implements iterative [`Drop`] so deeply nested trees cannot overflow smaller stacks
/// (such as `wasm32-unknown-unknown`). Because `InlineNode` implements `Drop`, callers
/// should inspect variants by reference (`&InlineNode`) or drain them via `&mut InlineNode`
/// and `std::mem::take` rather than moving fields out by value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InlineNode {
    Text { text: String },
    Strong { content: Vec<InlineNode> },
    Emphasis { content: Vec<InlineNode> },
    Code { code: String },
    Citation(CitationNode),
}

impl Drop for InlineNode {
    fn drop(&mut self) {
        // Avoid recursive Drop overflowing the smaller WASM stack on deeply nested trees.
        let children = match self {
            Self::Strong { content } | Self::Emphasis { content } => content,
            Self::Text { .. } | Self::Code { .. } | Self::Citation(_) => return,
        };
        if children.is_empty() {
            return;
        }
        let mut stack = std::mem::take(children);
        while let Some(mut node) = stack.pop() {
            match &mut node {
                Self::Strong { content } | Self::Emphasis { content } => {
                    stack.append(content);
                }
                Self::Text { .. } | Self::Code { .. } | Self::Citation(_) => {}
            }
        }
    }
}

/// A single item inside a [`BlockNode::List`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListItem {
    pub children: Vec<BlockNode>,
}

/// Block node inside a [`ModelTextDocument`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BlockNode {
    Paragraph {
        content: Vec<InlineNode>,
    },
    Heading {
        level: u8,
        content: Vec<InlineNode>,
    },
    List {
        ordered: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start: Option<u64>,
        items: Vec<ListItem>,
    },
}

/// Parsed model-text document AST.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelTextDocument {
    pub blocks: Vec<BlockNode>,
}

impl ModelTextDocument {
    /// Appends citation markers at the end of this document. See [`with_citations`].
    #[must_use]
    pub fn with_citations(self, citations: &[String]) -> Self {
        with_citations(self, citations)
    }
}

/// Successful parse result: structured [`ModelTextDocument`] plus its plain-text projection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedModelText {
    pub document: ModelTextDocument,
    pub plain_text: String,
}

/// Rejection when model text uses markup outside the allowed `markdown-subset`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextMarkupError {
    /// Machine-readable error code (`"text_markup"`).
    pub code: String,
    /// UTF-16 code unit offset of the rejected construct's first character in the source.
    pub offset: usize,
    /// Human-readable rejection reason.
    pub message: String,
}

impl fmt::Display for TextMarkupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} (offset {})", self.message, self.offset)
    }
}

impl std::error::Error for TextMarkupError {}

/// Reads `metadata.extensions.com_aimpact_genui.textFormat[prop]` from a component definition.
///
/// Fails closed if `textFormat` is present and not an object, or if `textFormat[prop]` is
/// present with any value other than `"markdown-subset"`. Undeclared props default to
/// [`TextFormat::Plain`].
pub fn text_format_of(component_definition: &Value, prop: &str) -> Result<TextFormat, String> {
    let decl = component_definition
        .as_object()
        .and_then(|m| m.get("metadata"))
        .and_then(Value::as_object)
        .and_then(|m| m.get("extensions"))
        .and_then(Value::as_object)
        .and_then(|m| m.get(GENUI_EXTENSION_KEY))
        .and_then(Value::as_object);
    let Some(formats_val) = decl.and_then(|d| d.get("textFormat")) else {
        return Ok(TextFormat::Plain);
    };
    let Some(table) = formats_val.as_object() else {
        return Err(format!(
            "{GENUI_EXTENSION_KEY}.textFormat must be an object keyed by prop name"
        ));
    };
    let Some(val) = table.get(prop) else {
        return Ok(TextFormat::Plain);
    };
    if val.as_str() == Some("markdown-subset") {
        Ok(TextFormat::MarkdownSubset)
    } else {
        Err(format!(
            "{GENUI_EXTENSION_KEY}.textFormat.{prop} must be \"markdown-subset\", got {val}"
        ))
    }
}

/// Parses model text in `format`. Plain text becomes a single literal paragraph unchanged.
pub fn parse_model_text(
    text: &str,
    format: TextFormat,
) -> Result<ParsedModelText, TextMarkupError> {
    parse_text(text, format, false)
}

/// Parses an unfinished prefix for display. Pending emphasis is withheld only
/// in the open block. Validate the complete source with [`parse_model_text`].
pub fn parse_model_text_preview(
    text: &str,
    format: TextFormat,
) -> Result<ParsedModelText, TextMarkupError> {
    parse_text(text, format, true)
}

/// Drops a last line that is still blank, with the one line break before it. The next character
/// can continue the block above, so that block stays open. A blank line still ends it.
fn without_pending_line(text: &str) -> &str {
    let body = text.trim_end_matches([' ', '\t']);
    body.strip_suffix("\r\n")
        .or_else(|| body.strip_suffix(['\n', '\r']))
        .unwrap_or(text)
}

fn parse_text(
    text: &str,
    format: TextFormat,
    preview: bool,
) -> Result<ParsedModelText, TextMarkupError> {
    if format == TextFormat::Plain {
        let content = if text.is_empty() {
            Vec::new()
        } else {
            vec![InlineNode::Text {
                text: text.to_owned(),
            }]
        };
        return Ok(ParsedModelText {
            document: ModelTextDocument {
                blocks: vec![BlockNode::Paragraph { content }],
            },
            plain_text: text.to_owned(),
        });
    }

    let text = if preview {
        without_pending_line(text)
    } else {
        text
    };
    let mut scan = Scan {
        source: text,
        preview,
        rejected: None,
    };
    let lines = split_lines(text);
    let blocks = parse_blocks(&lines, &mut scan);
    if let Some((offset, message)) = scan.rejected {
        return Err(TextMarkupError {
            code: TEXT_MARKUP_ERROR_CODE.to_owned(),
            offset,
            message,
        });
    }
    let document = ModelTextDocument { blocks };
    let plain_text = project_plain_text(&document);
    Ok(ParsedModelText {
        document,
        plain_text,
    })
}

/// Projects a parsed [`ModelTextDocument`] into the plain text shown to the reader.
///
/// Blocks are separated by blank lines (`"\n\n"`), list items appear on their own lines with
/// ordered markers (`"1. "`) included, and [`InlineNode::Citation`] markers emit no text.
#[must_use]
pub fn project_plain_text(doc: &ModelTextDocument) -> String {
    doc.blocks
        .iter()
        .map(|b| block_text(b, ""))
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Appends citation markers as [`InlineNode::Citation`] nodes at the end of `document`.
///
/// Citations are attached outside model-text parsing so untrusted text cannot forge them.
/// If the final block is a [`BlockNode::Paragraph`] or [`BlockNode::Heading`], citation nodes
/// are appended to its inline content; otherwise a trailing paragraph is added.
#[must_use]
pub fn with_citations(mut document: ModelTextDocument, citations: &[String]) -> ModelTextDocument {
    if citations.is_empty() {
        return document;
    }
    let markers: Vec<InlineNode> = citations
        .iter()
        .enumerate()
        .map(|(i, component_id)| {
            InlineNode::Citation(CitationNode {
                component_id: component_id.clone(),
                index: i + 1,
            })
        })
        .collect();

    if let Some(BlockNode::Paragraph { content } | BlockNode::Heading { content, .. }) =
        document.blocks.last_mut()
    {
        content.extend(markers);
        return document;
    }
    document
        .blocks
        .push(BlockNode::Paragraph { content: markers });
    document
}

/// Collects all [`CitationNode`] references present in `doc` in document order.
#[must_use]
pub fn collect_citations(doc: &ModelTextDocument) -> Vec<&CitationNode> {
    let mut out = Vec::new();
    let mut block_stack: Vec<std::slice::Iter<'_, BlockNode>> = vec![doc.blocks.iter()];
    while let Some(top) = block_stack.last_mut() {
        match top.next() {
            None => {
                block_stack.pop();
            }
            Some(BlockNode::Paragraph { content } | BlockNode::Heading { content, .. }) => {
                let mut inline_stack: Vec<std::slice::Iter<'_, InlineNode>> = vec![content.iter()];
                while let Some(itop) = inline_stack.last_mut() {
                    match itop.next() {
                        None => {
                            inline_stack.pop();
                        }
                        Some(InlineNode::Citation(c)) => out.push(c),
                        Some(InlineNode::Strong { content } | InlineNode::Emphasis { content }) => {
                            inline_stack.push(content.iter());
                        }
                        Some(InlineNode::Text { .. } | InlineNode::Code { .. }) => {}
                    }
                }
            }
            Some(BlockNode::List { items, .. }) => {
                for item in items.iter().rev() {
                    block_stack.push(item.children.iter());
                }
            }
        }
    }
    out
}

// --- source spans --------------------------------------------------------------------------

struct Line {
    text: String,
    chars: Vec<char>,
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
    preview: bool,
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

    let mut chars = Vec::new();
    let mut char_u16 = Vec::new();
    let mut char_byte = Vec::new();

    while byte_idx < bytes.len() {
        let ch = source[byte_idx..].chars().next().expect("valid UTF-8 char");
        if ch == '\r' || ch == '\n' {
            lines.push(Line {
                text: source[line_start_byte..byte_idx].to_owned(),
                chars: std::mem::take(&mut chars),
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
            chars.push(ch);
            char_u16.push(u16_idx);
            char_byte.push(byte_idx);
            byte_idx += ch.len_utf8();
            u16_idx += ch.len_utf16();
        }
    }

    lines.push(Line {
        text: source[line_start_byte..].to_owned(),
        chars,
        char_u16,
        char_byte,
        eol_u16: u16_idx,
        eol_byte: bytes.len(),
    });
    lines
}

fn line_span_chars(line: &Line, from_char: usize, to_char: usize) -> Span {
    let to = to_char.min(line.chars.len());
    let from = from_char.min(to);
    Span {
        chars: line.chars[from..to].to_vec(),
        u16_at: line.char_u16[from..to].to_vec(),
        byte_at: line.char_byte[from..to].to_vec(),
        eol_u16: line.eol_u16,
        eol_byte: line.eol_byte,
    }
}

fn trimmed_line_span(line: &Line) -> Span {
    let start = line
        .chars
        .iter()
        .take_while(|&&c| is_js_whitespace(c))
        .count();
    let end = line.chars.len()
        - line
            .chars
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

fn indent_chars_line(line: &Line) -> usize {
    line.chars
        .iter()
        .take_while(|&&c| is_js_whitespace(c))
        .count()
}

fn slice_from_char(text: &str, skip_chars: usize) -> &str {
    match text.char_indices().nth(skip_chars) {
        Some((idx, _)) => &text[idx..],
        None => "",
    }
}

fn is_blank(line: &Line) -> bool {
    line.chars.iter().all(|&c| is_js_whitespace(c))
}

// --- block patterns ------------------------------------------------------------------------

fn heading_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(#{2,4})( +)(.*?)(?: +#+ *)?$").expect("valid heading regex"))
}

fn bullet_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^( {0,3})([-*+]) (.*)$").expect("valid bullet regex"))
}

fn ordered_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^( {0,3})(\d{1,9})([.)]) (.*)$").expect("valid ordered regex"))
}

fn fence_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^ *(?:(`{3,})[^`]*|(~{3,}).*)$").expect("valid fence regex"))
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
    let Some(first) = trimmed.chars().next() else {
        return false;
    };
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
        let delimiter = caps[2].chars().next()?;
        return Some(ListMarker {
            indent,
            ordered: false,
            start: 1,
            delimiter,
            content_indent: indent + 2,
        });
    }
    if let Some(caps) = ordered_re().captures(line) {
        let indent = caps[1].len();
        let digits_len = caps[2].len();
        let start = caps[2].parse::<u64>().ok()?;
        let delimiter = caps[3].chars().next()?;
        return Some(ListMarker {
            indent,
            ordered: true,
            start,
            delimiter,
            content_indent: indent + digits_len + 2,
        });
    }
    None
}

fn is_top_level_marker(line: &Line) -> bool {
    list_marker(&line.text).is_some_and(|m| m.indent == 0)
}

fn fence_end(lines: &[Line], from: usize, open_caps: &Captures<'_>) -> usize {
    let marker = open_caps
        .get(1)
        .or_else(|| open_caps.get(2))
        .expect("fence capture group")
        .as_str();
    let ch = marker.chars().next().expect("non-empty fence marker");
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

fn parse_blocks(lines: &[Line], scan: &mut Scan<'_>) -> Vec<BlockNode> {
    let mut blocks = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = &lines[i];
        if is_blank(line) {
            i += 1;
            continue;
        }
        if let Some(caps) = fence_re().captures(&line.text) {
            let end = fence_end(lines, i, &caps);
            let spans: Vec<Span> = lines[i..end]
                .iter()
                .map(|l| line_span_chars(l, 0, l.chars.len()))
                .collect();
            blocks.push(literal_block(&spans, scan));
            i = end;
            continue;
        }
        // A bullet by itself can still become a list. With a star bullet,
        // even the next strong opener can temporarily look like a thematic break.
        if scan.preview && line.eol_byte == scan.source.len() {
            let tail = line.text.trim_matches(' ');
            if matches!(tail, "-" | "+" | "*")
                || tail
                    .strip_prefix("* ")
                    .is_some_and(|body| matches!(body, "*" | "**"))
            {
                break;
            }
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
            blocks.push(BlockNode::Heading { level, content });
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

fn literal_block(spans: &[Span], scan: &mut Scan<'_>) -> BlockNode {
    let joined = join_spans(spans);
    check_run(scan, &joined.chars, &joined.u16_at, &joined.byte_at);
    let text = joined.as_string();
    let content = if text.is_empty() {
        Vec::new()
    } else {
        vec![InlineNode::Text { text }]
    };
    BlockNode::Paragraph { content }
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
) -> (BlockNode, usize) {
    let first = list_marker(slice_from_char(&lines[from].text, base_indent))
        .expect("parse_list called on valid list marker");
    let mut items = Vec::new();
    let mut i = from;
    while i < lines.len() {
        let line = &lines[i];
        if is_blank(line) || is_literal_line(line) {
            break;
        }
        let marker = if indent_chars_line(line) == base_indent {
            list_marker(slice_from_char(&line.text, base_indent))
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
        let mut text_lines = vec![line_span_chars(line, content_indent, line.chars.len())];
        reject_item_fence(scan, &text_lines[0]);
        i += 1;
        while i < lines.len()
            && !is_blank(&lines[i])
            && indent_chars_line(&lines[i]) >= content_indent
        {
            if fence_re().is_match(&lines[i].text) {
                reject_item_fence(scan, &trimmed_line_span(&lines[i]));
            } else if is_break_line(&lines[i].text) {
                break;
            }
            let nested = if depth < MAX_LIST_DEPTH {
                list_marker(slice_from_char(&lines[i].text, content_indent))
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
        items.push(ListItem { children });
    }
    let block = if first.ordered {
        BlockNode::List {
            ordered: true,
            start: Some(first.start),
            items,
        }
    } else {
        BlockNode::List {
            ordered: false,
            start: None,
            items,
        }
    };
    (block, i)
}

fn paragraph_of(lines: &[Span], scan: &mut Scan<'_>) -> BlockNode {
    let joined = join_spans(lines);
    BlockNode::Paragraph {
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

enum ParseInlineNode {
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
        children: Vec<ParseInlineNode>,
        depth: usize,
    },
    Delim(Delimiter),
}

impl Drop for ParseInlineNode {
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

fn parse_inline(span: &Span, scan: &mut Scan<'_>) -> Vec<InlineNode> {
    let open = scan.preview && span.eol_byte == scan.source.len();
    let mut nodes = tokenize(span, open);
    resolve_emphasis(&mut nodes, scan);
    if open {
        // Resolved spans and code already own their children. Only top-level
        // delimiter runs can still match a future closer. Keep intraword
        // single stars (multiplication) and underscore identifiers literal.
        nodes.retain(|node| match node {
            ParseInlineNode::Delim(d) => {
                let frontier = d.start == 0 && d.byte_at[d.end - 1] + 1 == scan.source.len();
                let opener = d.can_open && (!d.can_close || d.length > 1);
                !(frontier || opener)
            }
            _ => true,
        });
    }
    check_projection(scan, &nodes);
    if scan.rejected.is_some() {
        Vec::new()
    } else {
        to_inline_nodes(&nodes)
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

fn tokenize(span: &Span, open: bool) -> Vec<ParseInlineNode> {
    let input = &span.chars;
    let mut nodes = Vec::new();
    let mut text_chars = Vec::new();
    let mut text_u16 = Vec::new();
    let mut text_byte = Vec::new();
    let mut seq = 0usize;

    let flush = |nodes: &mut Vec<ParseInlineNode>,
                 tc: &mut Vec<char>,
                 tu: &mut Vec<usize>,
                 tb: &mut Vec<usize>| {
        if !tc.is_empty() {
            nodes.push(ParseInlineNode::Text {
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
                nodes.push(ParseInlineNode::Code {
                    code: trim_code_span(code),
                });
                i = close + run;
                continue;
            }
            // Keep a pending code span literal, including its stars and raw
            // HTML checks, until a matching backtick run actually arrives.
            let run = if open { input.len() - i } else { run };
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
            nodes.push(ParseInlineNode::Delim(Delimiter {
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

fn max_elem_depth(nodes: &[ParseInlineNode], from: usize, to: usize) -> usize {
    let mut max = 0;
    for node in &nodes[from..to] {
        if let ParseInlineNode::Elem { depth, .. } = node
            && *depth > max
        {
            max = *depth;
        }
    }
    max
}

fn resolve_emphasis(nodes: &mut Vec<ParseInlineNode>, scan: &mut Scan<'_>) {
    let mut bottoms: BTreeMap<(char, bool, usize), isize> = BTreeMap::new();
    let mut i = 0usize;
    while i < nodes.len() {
        let (closer_ch, closer_can_open, closer_len, closer_seq, closer_rem) = match &nodes[i] {
            ParseInlineNode::Delim(d) if !d.inert && d.can_close => {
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
            if let ParseInlineNode::Delim(d) = &nodes[j] {
                if d.inert {
                    continue;
                }
                if (d.seq as isize) <= floor {
                    break;
                }
                if d.ch == closer_ch && d.can_open {
                    let closer_ref = match &nodes[i] {
                        ParseInlineNode::Delim(c) => c,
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
            if let ParseInlineNode::Delim(c) = &mut nodes[i]
                && !c.can_open
            {
                c.inert = true;
            }
            i += 1;
            continue;
        };

        let opener_rem = match &nodes[o] {
            ParseInlineNode::Delim(d) => d.end - d.start,
            _ => unreachable!(),
        };
        // The first byte of a possible strong closer must not briefly turn
        // its body into italic text or leave half of the opener visible.
        if scan.preview
            && opener_rem == 2
            && closer_rem == 1
            && let ParseInlineNode::Delim(d) = &nodes[i]
            && d.byte_at[d.end - 1] + 1 == scan.source.len()
        {
            break;
        }
        let use_count = if opener_rem >= 2 && closer_rem >= 2 {
            2
        } else {
            1
        };
        let depth = max_elem_depth(nodes, o + 1, i) + 1;
        if depth == MAX_INLINE_DEPTH + 1
            && let ParseInlineNode::Delim(d) = &nodes[o]
        {
            reject(scan, d.u16_at[d.end - use_count], INLINE_DEPTH_MSG);
        }

        let opener_empty = match &mut nodes[o] {
            ParseInlineNode::Delim(d) => {
                d.end -= use_count;
                d.start == d.end
            }
            _ => unreachable!(),
        };
        let closer_empty = match &mut nodes[i] {
            ParseInlineNode::Delim(d) => {
                d.start += use_count;
                d.start == d.end
            }
            _ => unreachable!(),
        };

        let children: Vec<ParseInlineNode> = nodes.drain((o + 1)..i).collect();
        let kind = if use_count == 2 {
            ElemKind::Strong
        } else {
            ElemKind::Emphasis
        };
        nodes.insert(
            o + 1,
            ParseInlineNode::Elem {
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

fn to_inline_nodes(nodes: &[ParseInlineNode]) -> Vec<InlineNode> {
    let mut out = Vec::new();
    let mut text = String::new();
    let flush = |out: &mut Vec<InlineNode>, text: &mut String| {
        if !text.is_empty() {
            out.push(InlineNode::Text {
                text: std::mem::take(text),
            });
        }
    };
    for node in nodes {
        match node {
            ParseInlineNode::Text { chars, .. } => {
                for &c in chars {
                    text.push(c);
                }
            }
            ParseInlineNode::Delim(d) => {
                for _ in d.start..d.end {
                    text.push(d.ch);
                }
            }
            ParseInlineNode::Code { code } => {
                flush(&mut out, &mut text);
                out.push(InlineNode::Code { code: code.clone() });
            }
            ParseInlineNode::Elem { kind, children, .. } => {
                flush(&mut out, &mut text);
                let content = to_inline_nodes(children);
                match kind {
                    ElemKind::Strong => out.push(InlineNode::Strong { content }),
                    ElemKind::Emphasis => out.push(InlineNode::Emphasis { content }),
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

fn check_projection(scan: &mut Scan<'_>, nodes: &[ParseInlineNode]) {
    let mut chars = Vec::new();
    let mut u16_at = Vec::new();
    let mut byte_at = Vec::new();
    let mut stack: Vec<std::slice::Iter<'_, ParseInlineNode>> = vec![nodes.iter()];

    while let Some(top) = stack.last_mut() {
        match top.next() {
            None => {
                stack.pop();
            }
            Some(ParseInlineNode::Elem { children, .. }) => {
                stack.push(children.iter());
            }
            Some(ParseInlineNode::Code { .. }) => {
                check_run(scan, &chars, &u16_at, &byte_at);
                chars.clear();
                u16_at.clear();
                byte_at.clear();
            }
            Some(ParseInlineNode::Text {
                chars: tc,
                u16_at: tu,
                byte_at: tb,
            }) => {
                chars.extend_from_slice(tc);
                u16_at.extend_from_slice(tu);
                byte_at.extend_from_slice(tb);
            }
            Some(ParseInlineNode::Delim(d)) => {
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

fn inline_text(content: &[InlineNode]) -> String {
    let mut out = String::new();
    let mut stack: Vec<std::slice::Iter<'_, InlineNode>> = vec![content.iter()];
    while let Some(top) = stack.last_mut() {
        match top.next() {
            None => {
                stack.pop();
            }
            Some(InlineNode::Text { text }) => out.push_str(text),
            Some(InlineNode::Code { code }) => out.push_str(code),
            Some(InlineNode::Strong { content } | InlineNode::Emphasis { content }) => {
                stack.push(content.iter());
            }
            Some(InlineNode::Citation(_)) => {}
        }
    }
    out
}

fn block_text(block: &BlockNode, indent: &str) -> String {
    match block {
        BlockNode::Paragraph { content } | BlockNode::Heading { content, .. } => {
            format!("{indent}{}", inline_text(content))
        }
        BlockNode::List {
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
        0x00A1..=0x00A9
            | 0x00AB..=0x00AC
            | 0x00AE..=0x00B1
            | 0x00B4
            | 0x00B6..=0x00B8
            | 0x00BB
            | 0x00BF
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn accepted(text: &str, format: TextFormat) -> ParsedModelText {
        let parsed = parse_model_text(text, format)
            .unwrap_or_else(|e| panic!("unexpected rejection at {}: {text:?} ({e})", e.offset));
        assert_eq!(project_plain_text(&parsed.document), parsed.plain_text);
        parsed
    }

    fn md(text: &str) -> Result<ParsedModelText, TextMarkupError> {
        parse_model_text(text, TextFormat::MarkdownSubset)
    }

    fn raw_html_at(offset: usize) -> TextMarkupError {
        TextMarkupError {
            code: TEXT_MARKUP_ERROR_CODE.to_owned(),
            offset,
            message: RAW_HTML_MSG.to_owned(),
        }
    }

    fn item_fence_at(offset: usize) -> TextMarkupError {
        TextMarkupError {
            code: TEXT_MARKUP_ERROR_CODE.to_owned(),
            offset,
            message: ITEM_FENCE_MSG.to_owned(),
        }
    }

    fn too_deep_at(offset: usize) -> TextMarkupError {
        TextMarkupError {
            code: TEXT_MARKUP_ERROR_CODE.to_owned(),
            offset,
            message: INLINE_DEPTH_MSG.to_owned(),
        }
    }

    #[test]
    fn plain_text_is_one_paragraph_unchanged() {
        let parsed = accepted("Net **profit** <b>9</b>", TextFormat::Plain);
        assert_eq!(
            parsed.document,
            ModelTextDocument {
                blocks: vec![BlockNode::Paragraph {
                    content: vec![InlineNode::Text {
                        text: "Net **profit** <b>9</b>".to_owned()
                    }]
                }]
            }
        );
        assert_eq!(parsed.plain_text, "Net **profit** <b>9</b>");

        let empty = accepted("", TextFormat::Plain);
        assert_eq!(
            empty.document,
            ModelTextDocument {
                blocks: vec![BlockNode::Paragraph {
                    content: Vec::new()
                }]
            }
        );
        assert_eq!(empty.plain_text, "");
    }

    #[test]
    fn subset_headings_strong_emphasis_and_code() {
        let parsed = accepted(
            "## Outlook\n\nRevenue **grew 12%** in *Q3*, see `HK.0700`.",
            TextFormat::MarkdownSubset,
        );
        assert_eq!(
            serde_json::to_value(&parsed.document).unwrap(),
            json!({
                "blocks": [
                    { "type": "heading", "level": 2, "content": [{ "type": "text", "text": "Outlook" }] },
                    {
                        "type": "paragraph",
                        "content": [
                            { "type": "text", "text": "Revenue " },
                            { "type": "strong", "content": [{ "type": "text", "text": "grew 12%" }] },
                            { "type": "text", "text": " in " },
                            { "type": "emphasis", "content": [{ "type": "text", "text": "Q3" }] },
                            { "type": "text", "text": ", see " },
                            { "type": "code", "code": "HK.0700" },
                            { "type": "text", "text": "." }
                        ]
                    }
                ]
            })
        );
        assert_eq!(
            parsed.plain_text,
            "Outlook\n\nRevenue grew 12% in Q3, see HK.0700."
        );

        let closing_hashes = accepted("### Section ###  ", TextFormat::MarkdownSubset);
        assert_eq!(
            closing_hashes.document.blocks,
            vec![BlockNode::Heading {
                level: 3,
                content: vec![InlineNode::Text {
                    text: "Section".to_owned()
                }]
            }]
        );
    }

    #[test]
    fn commonmark_delimiter_runs_rule_of_three_and_astral_flanking() {
        let parsed = accepted("*italic **bold** italic*", TextFormat::MarkdownSubset);
        assert_eq!(
            parsed.document.blocks,
            vec![BlockNode::Paragraph {
                content: vec![InlineNode::Emphasis {
                    content: vec![
                        InlineNode::Text {
                            text: "italic ".to_owned()
                        },
                        InlineNode::Strong {
                            content: vec![InlineNode::Text {
                                text: "bold".to_owned()
                            }]
                        },
                        InlineNode::Text {
                            text: " italic".to_owned()
                        },
                    ]
                }]
            }]
        );
        assert_eq!(parsed.plain_text, "italic bold italic");

        // Rule of three: a closer that can also open does not match here.
        assert_eq!(
            accepted("foo*bar**", TextFormat::MarkdownSubset).plain_text,
            "foo*bar**"
        );

        // Astral symbol flanking: emoji is a symbol, not two surrogate halves.
        let emoji = accepted("💡_word_💡", TextFormat::MarkdownSubset);
        assert_eq!(
            emoji.document.blocks,
            vec![BlockNode::Paragraph {
                content: vec![
                    InlineNode::Text {
                        text: "💡".to_owned()
                    },
                    InlineNode::Emphasis {
                        content: vec![InlineNode::Text {
                            text: "word".to_owned()
                        }]
                    },
                    InlineNode::Text {
                        text: "💡".to_owned()
                    },
                ]
            }]
        );
    }

    #[test]
    fn every_markdown_preview_prefix_keeps_words_without_pending_markers() {
        let mut source = String::new();
        let mut expected = String::new();
        for (fragment, visible) in [
            ("**", false),
            ("季度要点", true),
            ("**\n\n- **", false),
            ("营收增速", true),
            ("**", false),
            ("：提升", true),
            ("\n- __", false),
            ("利润结构", true),
            ("__", false),
            ("：稳定", true),
            ("\n\n* **", false),
            ("信息边界", true),
            ("\r\n  ", false),
            ("缩进续行", true),
            ("**\n\n**", false),
            ("跨行", true),
            ("\n", false),
            ("强调", true),
            ("**", false),
        ] {
            for ch in fragment.chars() {
                source.push(ch);
                if visible {
                    expected.push(ch);
                }
                let parsed = parse_model_text_preview(&source, TextFormat::MarkdownSubset).unwrap();
                assert_eq!(parsed.plain_text.replace('\n', ""), expected, "{source:?}");
            }
        }
        assert_eq!(
            parse_model_text_preview(&source, TextFormat::MarkdownSubset),
            md(&source)
        );
    }

    #[test]
    fn preview_keeps_literal_punctuation_code_and_final_validation_separate() {
        let preview = |s| parse_model_text_preview(s, TextFormat::MarkdownSubset);
        for literal in ["2 * 3 = 6", "2*3", "snake_case", "`**stars", "***"] {
            assert_eq!(preview(literal).unwrap().plain_text, literal);
        }
        let mixed = "**完成** 和 `**`，**信息*";
        assert_eq!(
            preview(mixed).unwrap().document,
            md("**完成** 和 `**`，信息").unwrap().document
        );
        assert_eq!(md(mixed).unwrap().plain_text, "完成 和 **，*信息");
        assert_eq!(preview("**完成\n\n").unwrap().plain_text, "**完成");
        assert_eq!(md("```\n").unwrap().plain_text, "```\n");
        assert_eq!(preview("<**script"), Err(raw_html_at(0)));
        assert_eq!(preview("**<br>"), Err(raw_html_at(2)));
        assert_eq!(
            parse_model_text_preview("**信", TextFormat::Plain)
                .unwrap()
                .plain_text,
            "**信"
        );
    }

    #[test]
    fn out_of_subset_markup_stays_literal() {
        let source = "# H1 [x](http://9.9) ![i](y) ~~s~~ $9$ [^1] snake_case_name";
        let parsed = accepted(source, TextFormat::MarkdownSubset);
        assert_eq!(parsed.plain_text, source);
        assert_eq!(
            parsed.document.blocks,
            vec![BlockNode::Paragraph {
                content: vec![InlineNode::Text {
                    text: source.to_owned()
                }]
            }]
        );
    }

    #[test]
    fn fences_thematic_breaks_and_setext_underlines_stay_literal() {
        let fence = "```js\nconst x = 1;\n```";
        assert_eq!(
            accepted(fence, TextFormat::MarkdownSubset).document.blocks,
            vec![BlockNode::Paragraph {
                content: vec![InlineNode::Text {
                    text: fence.to_owned()
                }]
            }]
        );
        assert_eq!(
            accepted("- - -", TextFormat::MarkdownSubset).document.blocks,
            vec![BlockNode::Paragraph {
                content: vec![InlineNode::Text {
                    text: "- - -".to_owned()
                }]
            }]
        );
        assert_eq!(
            accepted("Title\n---", TextFormat::MarkdownSubset).plain_text,
            "Title\n\n---"
        );
        assert_eq!(
            accepted("Title\n===", TextFormat::MarkdownSubset).plain_text,
            "Title\n\n==="
        );
        // Raw HTML inside a literal fence has no code exemption, backticks included.
        assert_eq!(md("```html\n<br>\n```"), Err(raw_html_at(8)));
        assert_eq!(md("~~~\n`<b>`\n~~~"), Err(raw_html_at(5)));
    }

    #[test]
    fn fence_opening_inside_list_item_is_rejected() {
        assert_eq!(md("- ```\n sample\n ```\n- next"), Err(item_fence_at(2)));
        assert_eq!(
            md("3. ```\n sample\n ```\n continued\n1. next"),
            Err(item_fence_at(3))
        );
        assert_eq!(md("- a\n  ~~~\n  code\n  ~~~"), Err(item_fence_at(6)));
        // Lowest source offset wins across rejection kinds.
        assert_eq!(md("<b> x\n\n- ```"), Err(raw_html_at(0)));
    }

    #[test]
    fn thematic_break_ends_list_and_stays_literal() {
        let after = accepted("- a\n- - -", TextFormat::MarkdownSubset);
        assert_eq!(
            after.document.blocks,
            vec![
                BlockNode::List {
                    ordered: false,
                    start: None,
                    items: vec![ListItem {
                        children: vec![BlockNode::Paragraph {
                            content: vec![InlineNode::Text {
                                text: "a".to_owned()
                            }]
                        }]
                    }]
                },
                BlockNode::Paragraph {
                    content: vec![InlineNode::Text {
                        text: "- - -".to_owned()
                    }]
                }
            ]
        );
        assert_eq!(after.plain_text, "a\n\n- - -");
        assert_eq!(
            accepted("- a\n  - b\n  - - -", TextFormat::MarkdownSubset).plain_text,
            "a\n  b\n\n- - -"
        );
    }

    #[test]
    fn raw_html_rejected_in_source_and_projection_with_utf16_offsets() {
        assert_eq!(md("ok <span>9</span>"), Err(raw_html_at(3)));
        assert_eq!(md("Start `\n\n<b>9</b>\n\nend `"), Err(raw_html_at(9)));
        assert_eq!(md(r#"See <img alt="<3" src="x">"#), Err(raw_html_at(4)));
        assert_eq!(md(r#"*<img alt="x* y" src="x">"#), Err(raw_html_at(1)));
        assert_eq!(md("a <img\n\nsrc=\"x\">"), Err(raw_html_at(2)));
        assert_eq!(md("code `<b>` then <b>"), Err(raw_html_at(16)));

        assert_eq!(md("See <br **hidden**>"), Err(raw_html_at(4)));
        assert_eq!(md("See <br **hidden**> then <hr>"), Err(raw_html_at(4)));
        assert_eq!(md("See <br\n- x>"), Err(raw_html_at(4)));
        assert_eq!(md("See <**br**>"), Err(raw_html_at(4)));
        assert_eq!(md("<https://a.b>"), Err(raw_html_at(0)));
        assert_eq!(md("x </p> <!-- c --> <?php"), Err(raw_html_at(2)));

        // Headings, CRLF, indentation, nested list markers, and astral UTF-16 code units.
        assert_eq!(md("## <b>9</b>"), Err(raw_html_at(3)));
        assert_eq!(md("x\r\n  <b>9</b>"), Err(raw_html_at(5)));
        assert_eq!(md("- a\n  <b>9</b>"), Err(raw_html_at(6)));
        assert_eq!(md("- a\n  - **<i>9</i>**"), Err(raw_html_at(10)));
        assert_eq!(md("💡<b>"), Err(raw_html_at(2)));
        assert_eq!(md("a\r\n💡<b>"), Err(raw_html_at(5)));

        // Non-tag `<` and code-span tags stay literal.
        assert_eq!(
            accepted("a < b and 3 > 2", TextFormat::MarkdownSubset).plain_text,
            "a < b and 3 > 2"
        );
        assert_eq!(
            accepted("code `<b>` stays", TextFormat::MarkdownSubset).plain_text,
            "code <b> stays"
        );
        assert_eq!(
            accepted("x <3 y", TextFormat::MarkdownSubset).plain_text,
            "x <3 y"
        );
    }

    #[test]
    fn lists_nest_two_deep_and_preserve_item_leading_spaces() {
        let parsed = accepted(
            "- a\n  - b\n    - c\n\n7. seven\n8. eight",
            TextFormat::MarkdownSubset,
        );
        assert_eq!(
            serde_json::to_value(&parsed.document.blocks[0]).unwrap(),
            json!({
                "type": "list",
                "ordered": false,
                "items": [{
                    "children": [
                        { "type": "paragraph", "content": [{ "type": "text", "text": "a" }] },
                        {
                            "type": "list",
                            "ordered": false,
                            "items": [{
                                "children": [
                                    { "type": "paragraph", "content": [{ "type": "text", "text": "b\n- c" }] }
                                ]
                            }]
                        }
                    ]
                }]
            })
        );
        assert_eq!(parsed.plain_text, "a\n  b\n- c\n\n7. seven\n8. eight");

        let spaces = accepted("- ` 42`\n-  b", TextFormat::MarkdownSubset);
        assert_eq!(
            serde_json::to_value(&spaces.document.blocks).unwrap(),
            json!([{
                "type": "list",
                "ordered": false,
                "items": [
                    { "children": [{ "type": "paragraph", "content": [{ "type": "code", "code": " 42" }] }] },
                    { "children": [{ "type": "paragraph", "content": [{ "type": "text", "text": " b" }] }] }
                ]
            }])
        );
        assert_eq!(spaces.plain_text, " 42\n b");
    }

    #[test]
    fn text_format_of_validates_strictly() {
        let def = |tf: Value| {
            json!({
                "metadata": {
                    "extensions": {
                        "com_aimpact_genui": { "textFormat": tf }
                    }
                }
            })
        };
        assert_eq!(text_format_of(&json!({}), "text"), Ok(TextFormat::Plain));
        assert_eq!(text_format_of(&Value::Null, "text"), Ok(TextFormat::Plain));
        assert_eq!(
            text_format_of(&def(json!({ "text": "markdown-subset" })), "text"),
            Ok(TextFormat::MarkdownSubset)
        );
        assert_eq!(
            text_format_of(&def(json!({ "text": "markdown-subset" })), "title"),
            Ok(TextFormat::Plain)
        );
        assert!(text_format_of(&def(json!({ "text": "html" })), "text").is_err());
        assert!(text_format_of(&def(json!({ "text": "plain" })), "text").is_err());
        assert!(text_format_of(&def(json!("markdown-subset")), "text").is_err());
        assert!(text_format_of(&def(Value::Null), "text").is_err());
    }

    #[test]
    fn long_unmatched_backticks_preserve_later_offsets() {
        let trigger = format!("Prose {}", "`".repeat(50_000));
        let parsed = accepted(&trigger, TextFormat::MarkdownSubset);
        assert_eq!(parsed.plain_text, trigger);
        assert_eq!(md(&format!("{trigger} <b>")), Err(raw_html_at(trigger.len() + 1)));
    }

    #[test]
    fn inline_nesting_depth_16_limit_and_wasm_stack_safety() {
        // Depth 16, wide siblings, and unmatched outer delimiters parse cleanly.
        assert_eq!(
            accepted(
                &format!("{}Prose{}", "*".repeat(32), "*".repeat(32)),
                TextFormat::MarkdownSubset
            )
            .plain_text,
            "Prose"
        );
        assert_eq!(
            accepted(
                &format!("{}x{}", "*a ".repeat(16), " a*".repeat(16)),
                TextFormat::MarkdownSubset
            )
            .plain_text,
            format!("{}x{}", "a ".repeat(16), " a".repeat(16))
        );
        assert_eq!(
            accepted(
                &format!("{}x{}", "*a _b ".repeat(8), " b_ a*".repeat(8)),
                TextFormat::MarkdownSubset
            )
            .plain_text,
            format!("{}x{}", "a b ".repeat(8), " b a".repeat(8))
        );
        assert_eq!(
            accepted(
                &format!("*x {}x*", "**a** ".repeat(40)),
                TextFormat::MarkdownSubset
            )
            .plain_text,
            format!("x {}x", "a ".repeat(40))
        );
        assert_eq!(
            accepted(
                &format!("{}a{}", "*".repeat(100), "*".repeat(32)),
                TextFormat::MarkdownSubset
            )
            .plain_text,
            format!("{}a", "*".repeat(68))
        );

        // Depth 17 and deeply nested triggers reject at the opener's UTF-16 offset without stack overflow.
        assert_eq!(
            md(&format!("{}Prose{}", "*".repeat(33), "*".repeat(33))),
            Err(too_deep_at(0))
        );
        assert_eq!(
            md(&format!("{}Prose{}", "*".repeat(34), "*".repeat(34))),
            Err(too_deep_at(0))
        );
        assert_eq!(
            md(&format!("{}x{}", "*a ".repeat(17), " a*".repeat(17))),
            Err(too_deep_at(0))
        );
        assert_eq!(
            md(&format!(
                "_z {}x{} z_",
                "*a _b ".repeat(8),
                " b_ a*".repeat(8)
            )),
            Err(too_deep_at(0))
        );
        assert_eq!(
            md(&format!("## {}a{}", "*".repeat(34), "*".repeat(34))),
            Err(too_deep_at(3))
        );
        assert_eq!(
            md(&format!("- a\n  - {}a{}", "*".repeat(34), "*".repeat(34))),
            Err(too_deep_at(8))
        );
        assert_eq!(
            md(&format!("{}a{}", "*".repeat(100), "*".repeat(33))),
            Err(too_deep_at(67))
        );
        assert_eq!(
            md(&format!("{}Prose{}", "*".repeat(24_000), "*".repeat(24_000))),
            Err(too_deep_at(23_966))
        );

        // Lowest source offset wins across rejection kinds.
        assert_eq!(
            md(&format!(
                "<b> {}Prose{}",
                "*".repeat(24_000),
                "*".repeat(24_000)
            )),
            Err(raw_html_at(0))
        );
        assert_eq!(
            md(&format!("{}a{} <b>", "*".repeat(34), "*".repeat(34))),
            Err(too_deep_at(0))
        );
        assert_eq!(
            md(&format!("<{}x{}>", "*a ".repeat(17), " a*".repeat(17))),
            Err(raw_html_at(0))
        );
    }

    #[test]
    fn public_inline_node_iterative_drop_and_projection_are_stack_safe() {
        let mut node = InlineNode::Text {
            text: "leaf".to_owned(),
        };
        for _ in 0..20_000 {
            node = InlineNode::Strong {
                content: vec![node],
            };
        }
        let doc = ModelTextDocument {
            blocks: vec![BlockNode::Paragraph {
                content: vec![node],
            }],
        };
        assert_eq!(project_plain_text(&doc), "leaf");
        drop(doc);
    }

    #[test]
    fn with_citations_appends_to_trailing_paragraph_heading_or_new_paragraph() {
        let parsed = accepted("Revenue rose **12%**.", TextFormat::MarkdownSubset);
        let doc = with_citations(parsed.document, &["kpi_blk".to_owned(), "tbl_1".to_owned()]);
        assert_eq!(project_plain_text(&doc), "Revenue rose 12%.");
        let cites = collect_citations(&doc);
        assert_eq!(
            cites,
            vec![
                &CitationNode {
                    component_id: "kpi_blk".to_owned(),
                    index: 1,
                },
                &CitationNode {
                    component_id: "tbl_1".to_owned(),
                    index: 2,
                },
            ]
        );
        assert_eq!(
            serde_json::to_value(cites[0]).unwrap(),
            json!({ "componentId": "kpi_blk", "index": 1 })
        );

        // Trailing list -> appends a new paragraph holding the citations.
        let list_doc = accepted("- item one", TextFormat::MarkdownSubset)
            .document
            .with_citations(&["src_a".to_owned()]);
        assert_eq!(list_doc.blocks.len(), 2);
        assert_eq!(
            list_doc.blocks[1],
            BlockNode::Paragraph {
                content: vec![InlineNode::Citation(CitationNode {
                    component_id: "src_a".to_owned(),
                    index: 1,
                })]
            }
        );

        // Empty citations is a no-op.
        let unchanged = accepted("## Heading", TextFormat::MarkdownSubset)
            .document
            .with_citations(&[]);
        assert_eq!(unchanged.blocks.len(), 1);
        assert!(collect_citations(&unchanged).is_empty());
    }
}
