//! Thin adapter from single-authority `gen_ui_core::text` to `nsh_base::text_view::Document`.
//!
//! All `plain` and `markdown-subset` parsing, fail-closed raw HTML / list-item fence /
//! inline-depth validation, and `textFormat` declaration checks live once in
//! [`gen_ui_core::text`]. This module converts the parsed [`ModelTextDocument`] AST into
//! an [`nsh_base::text_view::Document`] and attaches citation markers as `genui-citation`
//! [`CustomNode`]s.

use std::collections::BTreeMap;

pub use gen_ui_core::text::{
    BlockNode, CITATION_NODE_NAME, CitationNode, InlineNode, ListItem as CoreListItem,
    ModelTextDocument, TextFormat, TextMarkupError,
};
use nsh_base::text_view::{Block, ColumnAlign, CustomNode, Document, Inline, ListItem};
use serde_json::Value;

/// Successful parse result: an NSH `TextView` [`Document`] plus its plain-text projection.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedModelText {
    pub document: Document,
    pub plain_text: String,
}

/// Reads `metadata.extensions.com_aimpact_genui.textFormat[prop]` from an optional component
/// definition JSON object via [`gen_ui_core::text::text_format_of`].
///
/// Fails closed if `textFormat` is present and not an object, or if `textFormat[prop]` is
/// present with any value other than `"markdown-subset"`.
pub fn text_format_of(component_schema: Option<&Value>, prop: &str) -> Result<TextFormat, String> {
    gen_ui_core::text::text_format_of(component_schema.unwrap_or(&Value::Null), prop)
}

/// Converts a [`ModelTextDocument`] AST produced by `gen_ui_core::text` into an NSH
/// `TextView` [`Document`].
#[must_use]
pub fn to_nsh_document(doc: &ModelTextDocument) -> Document {
    Document::new(doc.blocks.iter().map(convert_block).collect())
}

/// Parses model text in `format` via [`gen_ui_core::text::parse_model_text`] and converts
/// the resulting AST into an NSH `TextView` [`Document`].
pub fn parse_model_text(
    source: &str,
    format: TextFormat,
) -> Result<ParsedModelText, TextMarkupError> {
    parse_model_text_with_citations(source, format, &[])
}

/// Parses model text in `format`, appends `citations` via [`gen_ui_core::text::with_citations`],
/// and converts the resulting AST into an NSH `TextView` [`Document`].
pub fn parse_model_text_with_citations(
    source: &str,
    format: TextFormat,
    citations: &[String],
) -> Result<ParsedModelText, TextMarkupError> {
    let parsed = gen_ui_core::text::parse_model_text(source, format)?;
    let doc = gen_ui_core::text::with_citations(parsed.document, citations);
    Ok(ParsedModelText {
        document: to_nsh_document(&doc),
        plain_text: parsed.plain_text,
    })
}

/// Appends citation markers as `CustomNode` inline nodes (`genui-citation`) at the end of an
/// existing NSH `TextView` [`Document`].
#[must_use]
pub fn with_citations(mut document: Document, citations: &[String]) -> Document {
    if citations.is_empty() {
        return document;
    }
    let markers: Vec<Inline> = citations
        .iter()
        .enumerate()
        .map(|(i, component_id)| {
            citation_to_inline(&CitationNode {
                component_id: component_id.clone(),
                index: i + 1,
            })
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

/// Projects NSH `TextView` blocks to the checked plain text seen by the reader.
#[must_use]
pub fn project_plain_text(blocks: &[Block]) -> String {
    blocks
        .iter()
        .map(|b| block_text(b, ""))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn convert_block(block: &BlockNode) -> Block {
    match block {
        BlockNode::Paragraph { content } => {
            Block::paragraph(content.iter().map(convert_inline).collect())
        }
        BlockNode::Heading { level, content } => Block::Heading {
            level: *level,
            content: content.iter().map(convert_inline).collect(),
            anchor: None,
            align: ColumnAlign::None,
        },
        BlockNode::List {
            ordered,
            start,
            items,
        } => Block::List {
            ordered: *ordered,
            start: start.unwrap_or(1).min(u64::from(u32::MAX)) as u32,
            loose: false,
            items: items
                .iter()
                .map(|item| ListItem::new(item.children.iter().map(convert_block).collect()))
                .collect(),
        },
    }
}

fn convert_inline(node: &InlineNode) -> Inline {
    // Match `&InlineNode` so `InlineNode`'s iterative `Drop` stays intact.
    match node {
        InlineNode::Text { text } => Inline::text(text.clone()),
        InlineNode::Strong { content } => Inline::Strong {
            content: content.iter().map(convert_inline).collect(),
        },
        InlineNode::Emphasis { content } => Inline::Emphasis {
            content: content.iter().map(convert_inline).collect(),
        },
        InlineNode::Code { code } => Inline::Code { code: code.clone() },
        InlineNode::Citation(citation) => citation_to_inline(citation),
    }
}

fn citation_to_inline(citation: &CitationNode) -> Inline {
    let mut attributes = BTreeMap::new();
    attributes.insert("componentId".to_owned(), citation.component_id.clone());
    attributes.insert("index".to_owned(), citation.index.to_string());
    let mut custom = CustomNode::new(CITATION_NODE_NAME);
    custom.attributes = attributes;
    Inline::Custom(custom)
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn parses_headings_nested_lists_and_inline_emphasis_and_code() {
        let src = "## Summary\n\nAnnual revenue rose **12%** with `41.5%` margin and *9%* growth.\n\n- First\n  - Nested\n- Second\n\n3. Third\n4. Fourth";
        let parsed = parse_model_text(src, TextFormat::MarkdownSubset).expect("valid subset");
        assert_eq!(parsed.document.blocks.len(), 4);
        assert!(matches!(
            &parsed.document.blocks[0],
            Block::Heading { level: 2, .. }
        ));
        assert!(matches!(
            &parsed.document.blocks[1],
            Block::Paragraph { content, .. } if content.iter().any(|n| matches!(n, Inline::Strong { .. }))
                && content.iter().any(|n| matches!(n, Inline::Code { code } if code == "41.5%"))
                && content.iter().any(|n| matches!(n, Inline::Emphasis { .. }))
        ));
        assert!(matches!(
            &parsed.document.blocks[2],
            Block::List { ordered: false, items, .. } if items.len() == 2 && items[0].children.len() == 2
        ));
        assert!(matches!(
            &parsed.document.blocks[3],
            Block::List { ordered: true, start: 3, items, .. } if items.len() == 2
        ));
        assert_eq!(
            project_plain_text(&parsed.document.blocks),
            parsed.plain_text
        );
        assert!(
            parsed
                .plain_text
                .contains("Annual revenue rose 12% with 41.5% margin and 9% growth.")
        );
        assert!(parsed.plain_text.contains("First\n  Nested\nSecond"));
        assert!(parsed.plain_text.contains("3. Third\n4. Fourth"));
    }

    #[test]
    fn text_format_of_is_strict_and_fails_closed() {
        assert_eq!(text_format_of(None, "text"), Ok(TextFormat::Plain));
        assert_eq!(
            text_format_of(Some(&json!({})), "text"),
            Ok(TextFormat::Plain)
        );

        let valid = json!({
            "metadata": {
                "extensions": {
                    "com_aimpact_genui": {
                        "textFormat": { "text": "markdown-subset" }
                    }
                }
            }
        });
        assert_eq!(
            text_format_of(Some(&valid), "text"),
            Ok(TextFormat::MarkdownSubset)
        );
        assert_eq!(text_format_of(Some(&valid), "title"), Ok(TextFormat::Plain));

        let bad_val = json!({
            "metadata": {
                "extensions": {
                    "com_aimpact_genui": {
                        "textFormat": { "text": "html" }
                    }
                }
            }
        });
        assert!(text_format_of(Some(&bad_val), "text").is_err());

        let bad_shape = json!({
            "metadata": {
                "extensions": {
                    "com_aimpact_genui": {
                        "textFormat": "markdown-subset"
                    }
                }
            }
        });
        assert!(text_format_of(Some(&bad_shape), "text").is_err());
    }

    #[test]
    fn rejects_raw_html_item_fence_and_excessive_inline_depth_fail_closed() {
        let err = parse_model_text("hello <script>x</script>", TextFormat::MarkdownSubset)
            .expect_err("raw html must reject");
        assert_eq!(err.offset, 6);

        let err2 = parse_model_text("hello <**br**>", TextFormat::MarkdownSubset)
            .expect_err("projected raw html must reject");
        assert_eq!(err2.offset, 6);

        let err3 = parse_model_text("- item\n  ```\n  code\n  ```", TextFormat::MarkdownSubset)
            .expect_err("fence inside list item must reject");
        assert_eq!(err3.code, "text_markup");

        let err4 = parse_model_text(
            &format!("{}x{}", "*".repeat(34), "*".repeat(34)),
            TextFormat::MarkdownSubset,
        )
        .expect_err("inline depth > 16 must reject");
        assert_eq!(err4.offset, 0);

        // `<br>` inside inline code span is allowed.
        let ok = parse_model_text("use `<br>` tag", TextFormat::MarkdownSubset)
            .expect("code span exempts raw html");
        assert_eq!(ok.plain_text, "use <br> tag");
    }

    #[test]
    fn appends_citations_as_custom_nodes_via_core_and_adapter() {
        let parsed = parse_model_text_with_citations(
            "Revenue rose **12%**.",
            TextFormat::MarkdownSubset,
            &["kpi_blk".to_owned(), "tbl_1".to_owned()],
        )
        .expect("valid");
        let Block::Paragraph { content, .. } = &parsed.document.blocks[0] else {
            panic!("expected paragraph");
        };
        let len = content.len();
        assert!(matches!(
            &content[len - 2],
            Inline::Custom(node) if node.name == CITATION_NODE_NAME
                && node.attributes.get("componentId").map(String::as_str) == Some("kpi_blk")
                && node.attributes.get("index").map(String::as_str) == Some("1")
        ));
        assert!(matches!(
            &content[len - 1],
            Inline::Custom(node) if node.name == CITATION_NODE_NAME
                && node.attributes.get("componentId").map(String::as_str) == Some("tbl_1")
                && node.attributes.get("index").map(String::as_str) == Some("2")
        ));

        // Trailing list receives citations in a new trailing paragraph.
        let list_parsed = parse_model_text_with_citations(
            "- First",
            TextFormat::MarkdownSubset,
            &["src_a".to_owned()],
        )
        .expect("valid");
        assert_eq!(list_parsed.document.blocks.len(), 2);
        let Block::Paragraph { content, .. } = &list_parsed.document.blocks[1] else {
            panic!("expected trailing paragraph");
        };
        assert!(matches!(
            content.first(),
            Some(Inline::Custom(node)) if node.name == CITATION_NODE_NAME
                && node.attributes.get("componentId").map(String::as_str) == Some("src_a")
                && node.attributes.get("index").map(String::as_str) == Some("1")
        ));

        // Direct `with_citations` helper on `Document` agrees.
        let direct = parse_model_text("Plain body", TextFormat::Plain).expect("valid");
        let cited = with_citations(direct.document, &["ev_1".to_owned()]);
        let Block::Paragraph { content, .. } = &cited.blocks[0] else {
            panic!("expected paragraph");
        };
        assert!(matches!(
            content.last(),
            Some(Inline::Custom(node)) if node.name == CITATION_NODE_NAME
                && node.attributes.get("componentId").map(String::as_str) == Some("ev_1")
                && node.attributes.get("index").map(String::as_str) == Some("1")
        ));
    }

    #[test]
    fn stack_safe_on_20k_deep_inline_nesting_and_drop() {
        // Parser handles 24k nested delimiters without stack overflow.
        let deep_input = format!("{}Prose{}", "*".repeat(24_000), "*".repeat(24_000));
        let err = parse_model_text(&deep_input, TextFormat::MarkdownSubset)
            .expect_err("deep nesting must reject fail-closed");
        assert_eq!(err.offset, 23_966);

        // Manually constructed 20k-deep `InlineNode` tree drops iteratively without overflowing stack.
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
        assert_eq!(gen_ui_core::text::project_plain_text(&doc), "leaf");
        drop(doc);
    }
}
