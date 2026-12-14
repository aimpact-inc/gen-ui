//! Thin Host adapter over `gen_ui_core::text` — the single Rust authority for `plain` and
//! `markdown-subset` model-text parsing, plain-text projection, strict `textFormat` validation,
//! and citation attachment.

pub use gen_ui_core::text::{
    BlockNode, CITATION_NODE_NAME, CitationNode, GENUI_EXTENSION_KEY, InlineNode, ListItem,
    MAX_INLINE_DEPTH, MAX_LIST_DEPTH, ModelTextDocument, ParsedModelText, TEXT_MARKUP_ERROR_CODE,
    TextFormat, TextMarkupError, collect_citations, project_plain_text, text_format_of,
    with_citations,
};

/// Text format declared by a catalog component's `com_aimpact_genui.textFormat` extension.
pub type ModelTextFormat = TextFormat;

/// Inline node within a [`TextDocument`] paragraph or heading (inherits iterative `Drop` from
/// [`gen_ui_core::text::InlineNode`] for WASM stack safety).
pub type TextInline = InlineNode;

/// Single item inside a [`TextBlock::List`].
pub type TextListItem = ListItem;

/// Block node inside a [`TextDocument`].
pub type TextBlock = BlockNode;

/// Parsed model-text document AST.
pub type TextDocument = ModelTextDocument;

/// Host-compatible parse outcome enum wrapping [`ParsedModelText`] and [`TextMarkupError`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedText {
    Ok {
        document: TextDocument,
        plain_text: String,
    },
    Err(TextMarkupError),
}

/// Parses model text in `format`. Plain text is one paragraph holding the string unchanged.
#[must_use]
pub fn parse_model_text(text: &str, format: ModelTextFormat) -> ParsedText {
    match gen_ui_core::text::parse_model_text(text, format) {
        Ok(ParsedModelText {
            document,
            plain_text,
        }) => ParsedText::Ok {
            document,
            plain_text,
        },
        Err(err) => ParsedText::Err(err),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn adapter_preserves_wire_json_strict_text_format_and_citations() {
        let parsed = parse_model_text(
            "## Summary\n\nRevenue **12%** and `code <tag>`",
            ModelTextFormat::MarkdownSubset,
        );
        let ParsedText::Ok {
            document,
            plain_text,
        } = parsed
        else {
            panic!("expected valid markdown-subset parse");
        };
        assert_eq!(plain_text, "Summary\n\nRevenue 12% and code <tag>");
        assert_eq!(project_plain_text(&document), plain_text);

        let wire = serde_json::to_value(&document).expect("serialize TextDocument");
        assert_eq!(
            wire,
            json!({
                "blocks": [
                    { "type": "heading", "level": 2, "content": [{ "type": "text", "text": "Summary" }] },
                    {
                        "type": "paragraph",
                        "content": [
                            { "type": "text", "text": "Revenue " },
                            { "type": "strong", "content": [{ "type": "text", "text": "12%" }] },
                            { "type": "text", "text": " and " },
                            { "type": "code", "code": "code <tag>" }
                        ]
                    }
                ]
            })
        );

        let cited = document.with_citations(&["kpi1".to_owned()]);
        assert_eq!(project_plain_text(&cited), plain_text);
        assert_eq!(collect_citations(&cited).len(), 1);

        let bad_def = json!({
            "metadata": { "extensions": { "com_aimpact_genui": { "textFormat": { "text": "html" } } } }
        });
        assert!(text_format_of(&bad_def, "text").is_err());
        let ok_def = json!({
            "metadata": { "extensions": { "com_aimpact_genui": { "textFormat": { "text": "markdown-subset" } } } }
        });
        assert_eq!(
            text_format_of(&ok_def, "text"),
            Ok(ModelTextFormat::MarkdownSubset)
        );
        assert_eq!(text_format_of(&ok_def, "title"), Ok(ModelTextFormat::Plain));
    }

    #[test]
    fn adapter_rejects_deep_nesting_without_stack_overflow() {
        let deep = format!("{}Prose{}", "*".repeat(24_000), "*".repeat(24_000));
        match parse_model_text(&deep, ModelTextFormat::MarkdownSubset) {
            ParsedText::Err(err) => {
                assert_eq!(err.code, "text_markup");
                assert_eq!(err.offset, 23_966);
            }
            ParsedText::Ok { .. } => panic!("expected depth-16 rejection"),
        }
    }
}
