#![forbid(unsafe_code)]
//! Native Rust NSH 0.11 renderer, standard catalog (`aimpact-inc/gen-ui/standard/v1`),
//! external `ReaderStateStore`, synchronous `visibleWhen` (`GenUiSelect`), and hybrid
//! Rust + TSX leaf `CatalogRegistry` for A2UI v1.0 (`ADR-0001`).
//!
//! Dependency invariants:
//! - Depends on `gen-ui-core`, `nsh-core = "0.11"`, and `nsh-base = { version = "0.11", default-features = false }`.
//! - Zero QuickJS, zero heavy `nsh-base` optional features, and zero mandatory `nsh-design`
//!   or domain catalog dependencies.
//! - `#![forbid(unsafe_code)]`.
//! - Pure-Rust library crate: the NSH native UI module (`"nsh-gen-ui/native"`) is registered
//!   once in the root `nsh-gen-ui` package crate so hybrid apps depending on both `nsh-gen-ui`
//!   and `gen-ui-nsh` never collide on duplicate native-module specifiers.

pub mod model_text;
pub mod reader_state;
pub mod registry;
pub mod select;
pub mod standard_catalog;
pub mod surface;
pub mod types;

pub use model_text::{
    BlockNode, CITATION_NODE_NAME, CitationNode, InlineNode, ModelTextDocument, ParsedModelText,
    TextFormat, TextMarkupError, parse_model_text, parse_model_text_with_citations,
    project_plain_text, text_format_of, to_nsh_document, with_citations,
};
pub use reader_state::{ReaderStateHandle, ReaderStateStore};
pub use registry::{
    CatalogEntry, CatalogRegistryHandle, ComponentImplKind, NativeCatalogRegistry,
    NativeComponentRenderer, NativeRenderContext, RustCatalogRegistry, STANDARD_CATALOG_ID,
    STANDARD_CATALOG_JSON, standard_catalog_definition,
};
pub use select::{GenUiSelect, compute_filter_selection, compute_visible_ids};
pub use standard_catalog::{
    DataAsOf, DataAsOfElement, DataAsOfProps, UpgradeNotice, UpgradeNoticeElement,
    UpgradeNoticeProps, ValueText, ValueTextElement, ValueTextProps, apply_accessibility,
    data_as_of, resolve_data_as_of, upgrade_notice, upgrade_notice_view, value_text,
    value_text_view,
};
pub use surface::{
    GenUiBridge, GenUiSurface, GenUiSurfaceElement, GenUiSurfaceEvent, GenUiSurfaceProps,
    contains_dynamic_render_props, gen_ui_surface, make_test_id, resolve_accessibility,
    resolve_component_props,
};
pub use types::{
    AcceptedAction, BlockStatusInfo, ComponentFallbackProps, DesignRecipe, DiagnosticKind,
    LeafAccessibility, LeafRenderProps, NarrativeLabel, NarrativePreview, StandardStatusStrings,
    StandardStrings, SurfaceActionEvent, SurfaceDiagnosticEvent, SurfaceDismissEvent,
    SurfaceOpenLinkEvent, SurfaceProjection, SurfaceRetryEvent, UpgradeRequiredInfo,
};
