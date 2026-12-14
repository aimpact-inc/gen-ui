# gen-ui-host

UI-free [A2UI v1.0](https://a2ui.org/) Host engine built on top of [`gen-ui-core`](https://crates.io/crates/gen-ui-core). Strict A2UI v1.0 catalog compilation, Draft 2020-12 schema evaluation, topology checks, and two-stage message validation delegate directly to `gen-ui-core` as the single validation authority.

`gen-ui-host` layers the Host-binding profile (`com_aimpact_genui`), presentation policies and turn quotas, renderer upgrade projection, model-text adaptation over `gen_ui_core::text`, and optional report semantics (citations, evidence number comparison, filter invariants, and `HostSurfaceItem` lifecycle) on top of `gen-ui-core`.

## Invariants

- `#![forbid(unsafe_code)]`
- Zero UI, DOM, JS, `nsh-*`, full `regex`, `regex-lite`, or `wasm-bindgen` direct dependencies (`gen-ui-core`, `serde`, `serde_json` only)
- Compiles cleanly on both native targets and `wasm32-unknown-unknown`
- Modular feature flags: `default = ["report"]`; build with `--no-default-features` to omit the `report` module while keeping `admission`, `host_binding`, `presentation`, `upgrade`, and `text`

## Modules

- `admission` — Thin Host admission facade delegating strict A2UI v1.0 catalog compilation, schema evaluation with prose collection, topology checks, and stateful `A2uiV1MessageValidator` to `gen-ui-core`
- `host_binding` — `com_aimpact_genui` Host-binding profile validation, snapshot binding admission, and text-check orchestration
- `presentation` — `card` / `report` presentation policies, structural limits, and `TurnQuotaTracker`
- `upgrade` — Renderer capability projection and `UpgradeRequired` substitution (`project_surface_for_renderer`)
- `text` — Thin adapter over `gen_ui_core::text` (`parse_model_text`, `project_plain_text`, `text_format_of`, `GENUI_EXTENSION_KEY`)
- `report` *(feature `report`, enabled by default)* — Number comparator, citation and evidence-number grounding, filter-empty-container checks, and `HostSurfaceItem` create/edit/retry/restore lifecycle

## License

Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)). See [NOTICE](NOTICE) for attribution notices.
