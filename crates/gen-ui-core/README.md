# gen-ui-core

UI-free [A2UI v1.0](https://a2ui.org/) single-authority Rust core engine.

`gen-ui-core` implements the protocol, catalog registry, JSON Schema subset validation, topology & admission policies, Data Model, expressions, `visibleWhen` filter visibility, `ReaderStateStore`, and strict `plain` / `markdown-subset` model-text parsing shared across native Rust consumers (`gen-ui-host`, `gen-ui-nsh`, and downstream hosts) and `wasm32-unknown-unknown` (`gen-ui-wasm`).

## Invariants

- `#![forbid(unsafe_code)]`
- Zero UI, DOM, JS, `nsh-*`, full `regex`, or `wasm-bindgen` dependencies (`regex-lite`, `serde`, `serde_json`, `unicode-ident` only)
- Compiles cleanly on both native targets and `wasm32-unknown-unknown`

## Modules

- `protocol` — A2UI v1.0 wire message parsing (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`, `callRendererFunction`)
- `catalog` & `schema` — Catalog registration and Draft 2020-12 schema-subset validation
- `topology`, `validation`, & `policy` — Two-stage / single-message surface validation and `AdmissionPolicy` enforcement
- `data_model`, `binding`, `pointer`, & `identifier` — RFC 6901 JSON Pointer data model, `@path` bindings, and UAX #31 identifiers
- `expressions` — Dynamic value evaluation, `${...}` string interpolation, and built-in functions
- `visibility` — Synchronous `visibleWhen` filter collection, visibility evaluation, and selection enumeration
- `reader_state` — External reader UI state store (`ReaderStateStore`) with revision-safe revalidation
- `text` — Strict `plain` and `markdown-subset` model-text parser (`parse_model_text`, `project_plain_text`, `text_format_of`, `with_citations`) with fail-closed raw HTML / item-fence / depth-16 checks and iterative `Drop` for WASM stack safety
- `error` — Structured `CoreError`, `ErrorCategory`, and `ErrorCode`

## Example

```rust
use gen_ui_core::text::{TextFormat, parse_model_text};

let parsed = parse_model_text("## Summary\n\nRevenue grew **12%**.", TextFormat::MarkdownSubset)
    .expect("valid markdown-subset");
assert_eq!(parsed.plain_text, "Summary\n\nRevenue grew 12%.");
```

## License

Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)). See [NOTICE](NOTICE) for attribution notices.
