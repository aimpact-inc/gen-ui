# gen-ui-nsh

Native Rust [NSH 0.12](https://github.com/longbridge/nsh) renderer, standard catalog (`aimpact-inc/gen-ui/standard/v1`), external `ReaderStateStore`, synchronous `visibleWhen` (`GenUiSelect`), and hybrid Rust + TSX leaf `CatalogRegistry` for [A2UI v1.0](https://a2ui.org/).

## Invariants

- `#![forbid(unsafe_code)]`
- Built on `gen-ui-core`, `nsh-core = "0.12"`, and `nsh-base = { version = "0.12", default-features = false }`
- Zero QuickJS, zero heavy `nsh-base` optional features (`editor`, `rich-editor`, `term`, `plot`, `highlight`, `math`, `shader`), and zero mandatory `nsh-design` or domain-catalog dependencies
- Compiles cleanly on both native targets and `wasm32-unknown-unknown`
- Pure-Rust library crate (the `"nsh-gen-ui/native"` NSH native module is registered once in the root `nsh-gen-ui` package crate so hybrid apps depending on both `nsh-gen-ui` and `gen-ui-nsh` never hit duplicate native-module specifier errors)

## Key Exports

- **`GenUiSurface` / `gen_ui_surface()`** — Pure data-in / events-out A2UI v1.0 surface component with reactive `projection`, `card_class`, `card_style`, and `design_recipe` props (live theme/recipe updates never remount the surface or drop `TextField` focus; a newer snapshot of the same surface and revision updates the mounted components in place)
- **Standard Catalog & Primitives** — Built-in native implementation of all 24 `aimpact-inc/gen-ui/standard/v1` components plus exported `DataAsOf`, `ValueText` (and pure-Rust `value_text_view`), and `UpgradeNotice` (and pure-Rust `upgrade_notice_view`)
- **`ReaderStateHandle` / `ReaderStateStore`** — External reader UI state store surviving unmount/remount within a revision and revalidating across revisions
- **`RustCatalogRegistry` / `CatalogRegistryHandle` / `NativeCatalogRegistry`** — Hybrid catalog registry supporting native Rust domain catalogs and leaf-only TSX catalogs
- **`GenUiSelect` / `compute_filter_selection` / `compute_visible_ids`** — Synchronous `visibleWhen` selection and visibility evaluation backed by `gen-ui-core::visibility`
- **`model_text`** — Thin adapter from `gen_ui_core::text` (`plain` and `markdown-subset`) to `nsh_base::text_view::Document` with `genui-citation` custom inline nodes

## License

Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)). See [NOTICE](NOTICE) for attribution notices.
