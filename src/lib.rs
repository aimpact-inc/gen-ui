#![forbid(unsafe_code)]
#![doc = include_str!("../README.md")]

use nsh_core::prelude::*;

pub use gen_ui_nsh::*;

/// Native NSH 0.10 UI set exported to TSX as `"nsh-gen-ui/native"`.
///
/// Flat top-level registrations keep per-component web tree-shaking intact.
#[native_module("nsh-gen-ui/native")]
fn native(registry: &mut Registry) {
    registry.register::<GenUiSurface>();
    registry.register::<DataAsOf>();
    registry.register::<ValueText>();
    registry.register::<UpgradeNotice>();
    registry.class::<ReaderStateStore>();
    registry.class::<NativeCatalogRegistry>();
    registry.module::<GenUiSelect>();
    registry.module::<GenUiBridge>();
}
