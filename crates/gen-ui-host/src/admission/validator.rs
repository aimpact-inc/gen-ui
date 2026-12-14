//! Thin Host validation facade wrapping `gen_ui_core::SurfaceValidator`,
//! `gen_ui_core::validate_v1_component_with_options`, and `gen_ui_core::validate_v1_function_call`.

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::policy::{AdmissionPolicy, ValidationConfig};
use gen_ui_core::protocol::{
    COMPONENT_BASE_ENVELOPE_KEYS, COMPONENT_CHECKABLE_ENVELOPE_KEYS, ParseMessageOptions,
};
use gen_ui_core::schema::SchemaEvalStringMatch;
use gen_ui_core::validation::{PreparedBatch, SurfaceValidator, ValidationMode};
use serde_json::{Map, Value};

use crate::admission::catalog::build_core_catalog_registry;
use crate::admission::{ComponentInstance, RegisteredCatalog, RegisteredComponent};
use crate::error::A2uiMessageValidationError;

pub use gen_ui_core::protocol::BARE_MIXIN_KEYS;
pub use gen_ui_core::validation::CallerRole;

#[must_use]
pub fn component_base_envelope_keys() -> BTreeSet<String> {
    COMPONENT_BASE_ENVELOPE_KEYS
        .iter()
        .map(|&s| s.to_owned())
        .collect()
}

#[must_use]
pub fn component_checkable_envelope_keys() -> BTreeSet<String> {
    COMPONENT_CHECKABLE_ENVELOPE_KEYS
        .iter()
        .map(|&s| s.to_owned())
        .collect()
}

pub struct ValidateFunctionCallOptions<'a> {
    pub catalogs: &'a BTreeMap<String, RegisteredCatalog>,
    pub surface_default_catalog_id: Option<&'a str>,
    pub allow_unknown_elements: bool,
    pub caller_role: CallerRole,
    pub surface_id: Option<&'a str>,
}

/// Validates a v1.0 `FunctionCall` object (`{"@call": ..., catalogId?, args?}`) and nested
/// calls/`@path` bindings by delegating directly to `gen_ui_core::validate_v1_function_call`.
pub fn validate_v1_function_call(
    call: &Map<String, Value>,
    pointer: &str,
    options: &ValidateFunctionCallOptions<'_>,
    errors: &mut Vec<A2uiMessageValidationError>,
) {
    let registry = build_core_catalog_registry(options.catalogs);
    let core_opts = gen_ui_core::validation::ValidateFunctionCallOptions {
        catalogs: &registry,
        surface_default_catalog_id: options.surface_default_catalog_id,
        allow_unknown_elements: options.allow_unknown_elements,
        caller_role: options.caller_role,
        surface_id: options.surface_id,
    };
    let mut core_errors = Vec::new();
    gen_ui_core::validation::validate_v1_function_call(call, pointer, &core_opts, &mut core_errors);
    errors.extend(
        core_errors
            .into_iter()
            .map(A2uiMessageValidationError::from_core),
    );
}

pub struct ValidateComponentOptions<'a> {
    pub catalogs: &'a BTreeMap<String, RegisteredCatalog>,
    pub surface_default_catalog_id: Option<&'a str>,
    pub config: ValidationConfig,
    pub surface_id: Option<&'a str>,
    pub pointer: &'a str,
    pub collect_text: bool,
}

#[derive(Debug, Clone)]
pub struct ValidatedComponentOutcome {
    pub component: ComponentInstance,
    pub catalog_id: String,
    pub def: Option<RegisteredComponent>,
    pub text_matches: Option<Vec<SchemaEvalStringMatch>>,
}

#[derive(Debug, Clone)]
pub struct ComponentValidationFailure {
    pub errors: Vec<A2uiMessageValidationError>,
    pub text_matches: Option<Vec<SchemaEvalStringMatch>>,
}

pub type ValidateComponentResult = Result<ValidatedComponentOutcome, ComponentValidationFailure>;

pub(crate) fn validate_v1_component_with_registry(
    raw_comp: &Value,
    options: &ValidateComponentOptions<'_>,
    registry: &gen_ui_core::CatalogRegistry,
) -> ValidateComponentResult {
    let policy = AdmissionPolicy::a2ui_default();
    let core_opts = gen_ui_core::validation::ValidateComponentOptions {
        catalogs: registry,
        surface_default_catalog_id: options.surface_default_catalog_id,
        config: options.config,
        policy: &policy,
        surface_id: options.surface_id,
        pointer: options.pointer,
        collect_text: options.collect_text,
    };
    match gen_ui_core::validation::validate_v1_component_with_options(raw_comp, &core_opts) {
        Ok(ok) => {
            // Preserve Host-profile fields (`host_bound`, `text_format`) from `options.catalogs`.
            let def = ok.def.and_then(|core_def| {
                options
                    .catalogs
                    .get(&ok.catalog_id)
                    .and_then(|cat| cat.components.get(&core_def.name))
                    .cloned()
                    .or_else(|| Some(RegisteredComponent::from_core(core_def)))
            });
            Ok(ValidatedComponentOutcome {
                component: ok.component.raw,
                catalog_id: ok.catalog_id,
                def,
                text_matches: ok.text_matches,
            })
        }
        Err(fail) => Err(ComponentValidationFailure {
            errors: fail
                .errors
                .into_iter()
                .map(A2uiMessageValidationError::from_core)
                .collect(),
            text_matches: fail.text_matches,
        }),
    }
}

/// Validates one A2UI v1.0 component instance strictly against its target catalog definition
/// via `gen_ui_core::validate_v1_component_with_options`.
pub fn validate_v1_component(
    raw_comp: &Value,
    options: &ValidateComponentOptions<'_>,
) -> ValidateComponentResult {
    let registry = build_core_catalog_registry(options.catalogs);
    validate_v1_component_with_registry(raw_comp, options, &registry)
}

/// Prepared atomic batch state returned by [`A2uiV1MessageValidator::prepare_messages`].
#[derive(Debug, Clone)]
pub struct PreparedSurfaces(PreparedBatch);

pub type PrepareResult = Result<PreparedSurfaces, Vec<A2uiMessageValidationError>>;

/// Stateful strict A2UI v1.0 agent-to-renderer message validator delegating to
/// `gen_ui_core::SurfaceValidator` in `ValidationMode::TwoStage` with `integrity_boundary: true`.
#[derive(Debug, Clone)]
pub struct A2uiV1MessageValidator {
    inner: SurfaceValidator,
}

impl A2uiV1MessageValidator {
    #[must_use]
    pub fn new(
        catalogs: BTreeMap<String, RegisteredCatalog>,
        default_config: ValidationConfig,
    ) -> Self {
        let registry = build_core_catalog_registry(&catalogs);
        let inner = SurfaceValidator::new(
            registry,
            default_config,
            AdmissionPolicy::a2ui_default(),
        )
        .with_parse_options(ParseMessageOptions::strict());
        Self { inner }
    }

    #[must_use]
    pub fn has_surface(&self, surface_id: &str) -> bool {
        self.inner.has_surface(surface_id)
    }

    #[must_use]
    pub fn get_surface_component_ids(&self, surface_id: &str) -> Vec<String> {
        self.inner.surface_component_ids(surface_id)
    }

    /// Commits a previously prepared batch produced by [`Self::prepare_messages`].
    ///
    /// Fails without changing state when another batch was committed after the prepare.
    pub fn commit(&mut self, prepared: PreparedSurfaces) -> Result<(), A2uiMessageValidationError> {
        self.inner
            .commit_prepared(prepared.0)
            .map(|_| ())
            .map_err(A2uiMessageValidationError::from_core)
    }

    /// Validates `messages` against a cloned surface snapshot without mutating `self`.
    pub fn prepare_messages(
        &self,
        messages: &Value,
        call_config: Option<ValidationConfig>,
    ) -> PrepareResult {
        self.inner
            .prepare_batch_value(messages, ValidationMode::TwoStage, true, call_config)
            .map(PreparedSurfaces)
            .map_err(|errs| {
                errs.into_iter()
                    .map(A2uiMessageValidationError::from_core)
                    .collect()
            })
    }

    /// Validates and atomically commits `messages`.
    pub fn validate_messages(
        &mut self,
        messages: &Value,
        call_config: Option<ValidationConfig>,
    ) -> Result<(), Vec<A2uiMessageValidationError>> {
        let prepared = self.prepare_messages(messages, call_config)?;
        self.commit(prepared).map_err(|e| vec![e])
    }
}

/// Convenience one-shot wrapper around [`A2uiV1MessageValidator::validate_messages`].
pub fn validate_a2ui_messages(
    messages: &Value,
    catalogs: BTreeMap<String, RegisteredCatalog>,
    config: ValidationConfig,
) -> Result<(), Vec<A2uiMessageValidationError>> {
    A2uiV1MessageValidator::new(catalogs, config).validate_messages(messages, None)
}
