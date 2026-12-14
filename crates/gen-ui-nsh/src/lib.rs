#![forbid(unsafe_code)]
//! Native Rust NSH 0.9 renderer, standard catalog (`aimpact-inc/gen-ui/standard/v1`),
//! external `ReaderStateStore`, synchronous `visibleWhen` (`GenUiSelect`), and hybrid
//! Rust + TSX leaf `CatalogRegistry` for A2UI v1.0 (`ADR-0001`).
//!
//! Dependency invariants:
//! - Depends on `gen-ui-core`, `nsh-core = "0.9"`, and `nsh-base = { version = "0.9", default-features = false }`.
//! - Zero QuickJS, zero heavy `nsh-base` optional features, and zero mandatory `nsh-design`
//!   or domain catalog dependencies.
//! - `#![forbid(unsafe_code)]`.

pub mod model_text;
pub mod reader_state;
pub mod registry;
pub mod select;
pub mod standard_catalog;
pub mod surface;
pub mod types;

use nsh_core::prelude::*;

pub use model_text::{
    CITATION_NODE_NAME, ParsedModelText, TextFormat, TextMarkupError, parse_model_text,
    project_plain_text, text_format_of, with_citations,
};
pub use reader_state::{ReaderStateHandle, ReaderStateStore};
pub use registry::{
    CatalogEntry, CatalogRegistryHandle, ComponentImplKind, NativeCatalogRegistry,
    NativeComponentRenderer, NativeRenderContext, RustCatalogRegistry, STANDARD_CATALOG_ID,
    STANDARD_CATALOG_JSON, standard_catalog_definition,
};
pub use select::{GenUiSelect, compute_filter_selection, compute_visible_ids};
pub use standard_catalog::{
    DataAsOf, DataAsOfElement, DataAsOfProps, data_as_of, resolve_data_as_of, upgrade_notice,
};
pub use surface::{
    GenUiBridge, GenUiSurface, GenUiSurfaceElement, GenUiSurfaceEvent, GenUiSurfaceProps,
    gen_ui_surface,
};
pub use types::{
    AcceptedAction, BlockStatusInfo, ComponentFallbackProps, DesignRecipe, DiagnosticKind,
    LeafAccessibility, LeafRenderProps, StandardStatusStrings, StandardStrings,
    SurfaceActionEvent, SurfaceDiagnosticEvent, SurfaceOpenLinkEvent, SurfaceProjection,
    SurfaceRetryEvent, UpgradeRequiredInfo,
};

/// Native NSH 0.9 UI set exported to TSX as `"nsh-gen-ui/native"`.
///
/// Flat top-level registrations keep per-component web tree-shaking intact.
#[native_module("nsh-gen-ui/native")]
fn native(registry: &mut Registry) {
    registry.register::<GenUiSurface>();
    registry.register::<DataAsOf>();
    registry.class::<ReaderStateStore>();
    registry.class::<NativeCatalogRegistry>();
    registry.module::<GenUiSelect>();
    registry.module::<GenUiBridge>();
}
