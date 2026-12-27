//! Shared data types for `gen-ui-nsh`: surface projections, events, diagnostics,
//! localized standard strings, optional design-recipe style overrides, and hybrid TSX
//! leaf / fallback render payloads.

use nsh_core::{JsonValue, element::Style, prelude::*};

/// In-progress text for one standard Narrative, rendered in its declared format
/// without citations. Clear it to restore the admitted text and citations.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct NarrativePreview {
    pub surface_id: SharedString,
    pub component_id: SharedString,
    pub text: SharedString,
}

/// The header of one standard `Narrative` or `Callout`, in place of the shared
/// [`StandardStrings::ai_interpretation`]. An empty label keeps the shared one.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct NarrativeLabel {
    pub component_id: SharedString,
    pub label: SharedString,
}

/// An action the Host has accepted for an item; may update while `rev` stays unchanged.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct AcceptedAction {
    /// Component ID that dispatched the action (for example a `Form` or `Confirm`).
    pub source_component_id: SharedString,
    /// Event name accepted by the Host.
    pub name: SharedString,
}

/// Independent item projection passed to `<GenUiSurface>`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct SurfaceProjection {
    /// Committed revision number (`0` when unspecified).
    #[prop(default)]
    pub rev: u64,
    /// Actions accepted by the Host at this revision.
    #[prop(default)]
    pub accepted_actions: Vec<AcceptedAction>,
}

/// User action emitted by `<GenUiSurface>` (`onAction`).
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct SurfaceActionEvent {
    pub bot_id: SharedString,
    pub item_key: SharedString,
    pub rev: u64,
    pub surface_id: SharedString,
    pub name: SharedString,
    pub source_component_id: SharedString,
    pub context: JsonValue,
}

/// Reader cancel of a `Confirm`, emitted by `<GenUiSurface>` (`onDismiss`).
///
/// Cancel is local: nothing reaches the Host as an action.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct SurfaceDismissEvent {
    pub bot_id: SharedString,
    pub item_key: SharedString,
    pub rev: u64,
    pub surface_id: SharedString,
    pub source_component_id: SharedString,
}

/// Block retry request emitted by `<GenUiSurface>` (`onRetry`).
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct SurfaceRetryEvent {
    pub bot_id: SharedString,
    pub item_key: SharedString,
    pub surface_id: SharedString,
    pub component_id: SharedString,
}

/// External link press emitted by `<GenUiSurface>` (`onOpenLink`).
///
/// The renderer never opens external URLs itself; the host enforces its URL allow-list.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct SurfaceOpenLinkEvent {
    pub surface_id: SharedString,
    pub component_id: SharedString,
    pub url: SharedString,
}

/// Kind of renderer diagnostic (`onDiagnostic`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum DiagnosticKind {
    #[default]
    #[prop(rename = "a2ui_error")]
    A2uiError,
    #[prop(rename = "unknown_component")]
    UnknownComponent,
    #[prop(rename = "cyclic_reference")]
    CyclicReference,
    #[prop(rename = "write_blocked")]
    WriteBlocked,
    #[prop(rename = "text_markup")]
    TextMarkup,
}

/// Diagnostic emitted by `<GenUiSurface>` (`onDiagnostic`). Diagnostics never reach the model.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct SurfaceDiagnosticEvent {
    pub kind: DiagnosticKind,
    #[prop(skip_none)]
    pub surface_id: Option<SharedString>,
    #[prop(skip_none)]
    pub component_id: Option<SharedString>,
    #[prop(skip_none)]
    pub code: Option<SharedString>,
    #[prop(skip_none)]
    pub message: Option<SharedString>,
    #[prop(skip_none)]
    pub path: Option<SharedString>,
    #[prop(skip_none)]
    pub prop: Option<SharedString>,
    #[prop(skip_none)]
    pub offset: Option<usize>,
    #[prop(skip_none)]
    pub component_type: Option<SharedString>,
}

/// Localized labels for Host block statuses (`Status` component when no explicit label is given).
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct StandardStatusStrings {
    #[prop(default = SharedString::new_static("Ready"))]
    pub ready: SharedString,
    #[prop(default = SharedString::new_static("Partial"))]
    pub partial: SharedString,
    #[prop(default = SharedString::new_static("No data"))]
    pub empty: SharedString,
    #[prop(default = SharedString::new_static("Degraded"))]
    pub degraded: SharedString,
    #[prop(default = SharedString::new_static("Failed"))]
    pub failed: SharedString,
}

impl Default for StandardStatusStrings {
    fn default() -> Self {
        Self {
            ready: SharedString::new_static("Ready"),
            partial: SharedString::new_static("Partial"),
            empty: SharedString::new_static("No data"),
            degraded: SharedString::new_static("Degraded"),
            failed: SharedString::new_static("Failed"),
        }
    }
}

impl StandardStatusStrings {
    #[must_use]
    pub fn label_for(&self, state: &str) -> &str {
        match state {
            "ready" => &self.ready,
            "partial" => &self.partial,
            "degraded" => &self.degraded,
            "failed" => &self.failed,
            _ => &self.empty,
        }
    }
}

/// Localized text gen-ui renders on its own behalf (app-overrideable, clean defaults for Rust apps).
#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct StandardStrings {
    /// Accessibility readout for a missing value.
    #[prop(default = SharedString::new_static("no value"))]
    pub no_value: SharedString,
    /// Label above model-written narrative/callout prose.
    #[prop(default = SharedString::new_static("AI interpretation"))]
    pub ai_interpretation: SharedString,
    /// Template for `DataAsOf`, substituting `{asOf}` (default `"Data as of {asOf}"`).
    #[prop(default = SharedString::new_static("Data as of {asOf}"))]
    pub data_as_of_template: SharedString,
    /// Status words for `Status`.
    #[prop(default)]
    pub status: StandardStatusStrings,
    #[prop(default = SharedString::new_static("This block could not be loaded"))]
    pub block_failed: SharedString,
    #[prop(default = SharedString::new_static("Part of this data is missing"))]
    pub block_degraded: SharedString,
    #[prop(default = SharedString::new_static("Retry"))]
    pub retry: SharedString,
    #[prop(default = SharedString::new_static("Cancel"))]
    pub cancel: SharedString,
    #[prop(default = SharedString::new_static("Update the app to view this content"))]
    pub upgrade_required: SharedString,
}

impl Default for StandardStrings {
    fn default() -> Self {
        Self {
            no_value: SharedString::new_static("no value"),
            ai_interpretation: SharedString::new_static("AI interpretation"),
            data_as_of_template: SharedString::new_static("Data as of {asOf}"),
            status: StandardStatusStrings::default(),
            block_failed: SharedString::new_static("This block could not be loaded"),
            block_degraded: SharedString::new_static("Part of this data is missing"),
            retry: SharedString::new_static("Retry"),
            cancel: SharedString::new_static("Cancel"),
            upgrade_required: SharedString::new_static("Update the app to view this content"),
        }
    }
}

impl StandardStrings {
    /// Formats a `DataAsOf` caption for `as_of`.
    #[must_use]
    pub fn format_data_as_of(&self, as_of: &str) -> String {
        if self.data_as_of_template.contains("{asOf}") {
            self.data_as_of_template.replace("{asOf}", as_of)
        } else {
            format!("{} {as_of}", self.data_as_of_template)
        }
    }
}

/// Optional design-system recipe / style override hook.
///
/// Preserves standalone installability (`gen-ui#58`) with zero mandatory `nsh-design`
/// dependency while letting hosts inject `nsh-design` TSX Tailwind class recipes
/// (`cardVariants(...)`) or typed Rust `Style` overrides (converging with `nsh-design#11` D0–D2).
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct DesignRecipe {
    /// Optional Tailwind class override for `Card` surfaces (for example `cardVariants(...)`).
    #[prop(skip_none)]
    pub card_class: Option<SharedString>,
    /// Optional typed `Style` override for `Card` surfaces.
    #[prop(skip_none)]
    pub card_style: Option<Style>,
    /// Optional Tailwind class override for `Badge`.
    #[prop(skip_none)]
    pub badge_class: Option<SharedString>,
    /// Optional typed `Style` override for `Badge`.
    #[prop(skip_none)]
    pub badge_style: Option<Style>,
    /// Optional Tailwind class override for primary buttons (`Form` submit, `Confirm` confirm).
    #[prop(skip_none)]
    pub button_primary_class: Option<SharedString>,
    /// Optional typed `Style` override for primary buttons.
    #[prop(skip_none)]
    pub button_primary_style: Option<Style>,
    /// Optional Tailwind class override for secondary buttons (`Confirm` cancel, unselected options).
    #[prop(skip_none)]
    pub button_secondary_class: Option<SharedString>,
    /// Optional typed `Style` override for secondary buttons.
    #[prop(skip_none)]
    pub button_secondary_style: Option<Style>,
    /// Optional Tailwind class override for `TextField` input frames.
    #[prop(skip_none)]
    pub input_class: Option<SharedString>,
    /// Optional typed `Style` override for `TextField` input frames.
    #[prop(skip_none)]
    pub input_style: Option<Style>,
    /// Optional Tailwind class override for `Callout` / `Narrative` containers.
    #[prop(skip_none)]
    pub callout_class: Option<SharedString>,
    /// Optional typed `Style` override for `Callout` / `Narrative` containers.
    #[prop(skip_none)]
    pub callout_style: Option<Style>,
    /// Optional Tailwind class override for `Progress` track.
    #[prop(skip_none)]
    pub progress_track_class: Option<SharedString>,
    /// Optional Tailwind class override for `Progress` indicator.
    #[prop(skip_none)]
    pub progress_indicator_class: Option<SharedString>,
    /// Optional Tailwind class override for `Form` container.
    #[prop(skip_none)]
    pub form_class: Option<SharedString>,
    /// Optional typed `Style` override for `Form` container.
    #[prop(skip_none)]
    pub form_style: Option<Style>,
    /// Optional corner radius override (in points) for card/input/button controls.
    #[prop(skip_none)]
    pub radius: Option<f32>,
}

/// Resolved A2UI `@accessibility` attributes forwarded to native views and TSX leaf components.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct LeafAccessibility {
    #[prop(skip_none)]
    pub label: Option<SharedString>,
    #[prop(skip_none)]
    pub description: Option<SharedString>,
    #[prop(skip_none)]
    pub live_region: Option<SharedString>,
    #[prop(default)]
    pub hidden: bool,
}

/// Resolved props snapshot passed across NSH `Renderer<LeafRenderProps>` to a TSX leaf component.
///
/// Version 1 hybrid boundary: strictly leaf components only (no container child lists or JS
/// expression functions). Actions and `/ui` writes route back through `GenUiBridge` using
/// `surface_handle_id`.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct LeafRenderProps {
    /// Opaque handle identifying the mounted `<GenUiSurface>` instance for `GenUiBridge` writes/actions.
    pub surface_handle_id: SharedString,
    /// Resolved catalog ID of this component.
    pub catalog_id: SharedString,
    /// Component type name (for example `"CodeSample"`).
    pub component_type: SharedString,
    /// Component ID within the surface.
    pub component_id: SharedString,
    /// Deterministic test ID (`a2ui-<itemKey>-<componentId>`).
    pub test_id: SharedString,
    /// Surface ID of the mounted revision.
    pub surface_id: SharedString,
    /// Item key of the surface.
    pub item_key: SharedString,
    /// Scoped data path (`"/"` or template item path like `"/items/0"`).
    pub data_path: SharedString,
    /// Resolved JSON object of component props (all `@path` and `@call` evaluated in Rust).
    pub props: JsonValue,
    /// Resolved A2UI `@accessibility` attributes.
    pub accessibility: LeafAccessibility,
}

/// Context passed to a component-level error fallback slot (`renderFallback` via `Renderer<T>`).
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ComponentFallbackProps {
    pub catalog_id: SharedString,
    pub component_type: SharedString,
    pub component_id: SharedString,
    pub test_id: SharedString,
    pub surface_id: SharedString,
    pub error: SharedString,
    /// Resolved props snapshot so fallback views (such as a `DataView` fallback) can render data.
    pub props: JsonValue,
}

/// Payload passed to an optional `renderUpgradeRequired` slot.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct UpgradeRequiredInfo {
    #[prop(skip_none)]
    pub missing_catalog_id: Option<SharedString>,
    #[prop(skip_none)]
    pub missing_component: Option<SharedString>,
    #[prop(skip_none)]
    pub reason: Option<SharedString>,
}

/// Payload passed to an optional `renderBlockStatus` slot for Host-bound blocks.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject)]
pub struct BlockStatusInfo {
    pub surface_handle_id: SharedString,
    pub component_id: SharedString,
    pub status: SharedString,
}
