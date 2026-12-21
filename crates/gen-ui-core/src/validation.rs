//! Two-stage A2UI v1.0 message validator, surface state manager, and policy submit session.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

mod streaming;
pub use streaming::StreamingSurfaceSession;

use serde_json::{Map, Value};

use crate::binding::{
    SubmitLockTable, SubmitOutcome, is_legacy_bare_path_binding, parse_data_binding,
};
use crate::catalog::{AllowedCallers, CatalogRegistry, RegisteredCatalog, RegisteredComponent};
use crate::data_model::DataModel;
use crate::error::{CoreError, ErrorCode};
use crate::identifier::{is_single_at_key, is_valid_uax31_identifier};
use crate::pointer::{
    find_forbidden_data_path_segment, is_relaxed_data_path, join_index, join_pointer,
};
use crate::policy::{AdmissionPolicy, ValidationConfig};
use crate::protocol::{
    A2uiMessage, BARE_MIXIN_KEYS, COMPONENT_BASE_ENVELOPE_KEYS, COMPONENT_CHECKABLE_ENVELOPE_KEYS,
    ComponentInstance, CreateSurfacePayload, ParseMessageOptions, UpdateComponentsPayload,
    UpdateDataModelPayload, parse_message_batch, parse_message_with_options,
    validate_envelope_metadata,
};
use crate::schema::{
    SchemaEvalStringMatch, builtin_common_defs, describe_untrusted_value,
    validate_closed_object_schema, validate_value_against_schema,
};
use crate::topology::{
    INPUT_COMPONENT_TYPES, TopologyEntry, extract_component_children, validate_surface_topology,
};

const MAX_FUNCTION_CALL_ARGS: usize = 256;
const FUNCTION_CALL_EXTRA_KEYS: &[&str] = &["catalogId"];

/// Caller role used when validating `allowedCallers` on a `FunctionCall`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallerRole {
    Renderer,
    Agent,
}

/// Validation mode for message batches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValidationMode {
    /// Phase 1 allows deferred component references until an explicit integrity boundary.
    TwoStage,
    /// Enforces the full integrity boundary after every single message.
    SingleMessageStrict,
}

/// Stored state of a single active surface inside [`SurfaceValidator`].
#[derive(Debug, Clone)]
pub struct SurfaceState {
    pub surface_id: String,
    pub rev: u64,
    pub default_catalog_id: Option<String>,
    pub components: BTreeMap<String, StoredComponentEntry>,
    pub data_model: DataModel,
    pub submit_locks: SubmitLockTable,
}

#[derive(Debug, Clone)]
pub struct StoredComponentEntry {
    pub component: ComponentInstance,
    pub catalog_id: String,
    pub pointer: String,
}

/// Staged, validated batch state produced by [`SurfaceValidator::prepare_batch`] or
/// [`SurfaceValidator::prepare_batch_value`].
///
/// Commit via [`SurfaceValidator::commit_prepared`], or drop to roll back all staged mutations.
#[derive(Debug, Clone)]
pub struct PreparedBatch {
    surfaces: BTreeMap<String, SurfaceState>,
    next_rev: u64,
    base_generation: Arc<()>,
}

impl PreparedBatch {
    /// Returns the monotonic revision number that will be assigned if this batch is committed.
    #[must_use]
    pub const fn next_rev(&self) -> u64 {
        self.next_rev
    }

    /// Returns whether `surface_id` exists in the staged batch state.
    #[must_use]
    pub fn has_surface(&self, surface_id: &str) -> bool {
        self.surfaces.contains_key(surface_id)
    }

    /// Returns the staged [`SurfaceState`] for `surface_id`, if active.
    #[must_use]
    pub fn surface(&self, surface_id: &str) -> Option<&SurfaceState> {
        self.surfaces.get(surface_id)
    }
}

/// Stateful A2UI v1.0 validator + surface store supporting two-stage validation,
/// single-message strict validation, two-phase prepare/commit rollback, `AdmissionPolicy`,
/// and submit sessions.
#[derive(Debug, Clone)]
pub struct SurfaceValidator {
    catalogs: CatalogRegistry,
    default_config: ValidationConfig,
    policy: AdmissionPolicy,
    parse_options: ParseMessageOptions,
    surfaces: BTreeMap<String, SurfaceState>,
    last_rev: u64,
    /// Snapshot identity also distinguishes independent stores or diverged clones at equal rev.
    generation: Arc<()>,
}

impl SurfaceValidator {
    #[must_use]
    pub fn new(
        catalogs: CatalogRegistry,
        default_config: ValidationConfig,
        policy: AdmissionPolicy,
    ) -> Self {
        Self {
            catalogs,
            default_config,
            policy,
            parse_options: ParseMessageOptions::strict(),
            surfaces: BTreeMap::new(),
            last_rev: 0,
            generation: Arc::new(()),
        }
    }

    /// Configures wire-level [`ParseMessageOptions`] (defaults to [`ParseMessageOptions::strict`]).
    #[must_use]
    pub const fn with_parse_options(mut self, options: ParseMessageOptions) -> Self {
        self.parse_options = options;
        self
    }

    /// Toggles strict vs permissive wire parsing (`strict_mode: false` drops `createSurface.theme`).
    #[must_use]
    pub const fn with_strict_mode(mut self, strict_mode: bool) -> Self {
        self.parse_options.strict_mode = strict_mode;
        self
    }

    #[must_use]
    pub const fn parse_options(&self) -> ParseMessageOptions {
        self.parse_options
    }

    #[must_use]
    pub const fn default_config(&self) -> ValidationConfig {
        self.default_config
    }

    #[must_use]
    pub fn catalogs(&self) -> &CatalogRegistry {
        &self.catalogs
    }

    #[must_use]
    pub fn policy(&self) -> &AdmissionPolicy {
        &self.policy
    }

    #[must_use]
    pub fn surface(&self, surface_id: &str) -> Option<&SurfaceState> {
        self.surfaces.get(surface_id)
    }

    #[must_use]
    pub fn has_surface(&self, surface_id: &str) -> bool {
        self.surfaces.contains_key(surface_id)
    }

    /// Returns the sorted component IDs currently committed on `surface_id` (empty if absent).
    #[must_use]
    pub fn surface_component_ids(&self, surface_id: &str) -> Vec<String> {
        self.surfaces
            .get(surface_id)
            .map(|s| s.components.keys().cloned().collect())
            .unwrap_or_default()
    }

    #[must_use]
    pub fn last_rev(&self) -> u64 {
        self.last_rev
    }

    /// Validates a batch of A2UI v1.0 wire messages against a cloned surface snapshot without
    /// mutating `self`.
    ///
    /// Pass `call_config: Some(cfg)` to override this validator's default [`ValidationConfig`]
    /// for this batch only. Commit the returned [`PreparedBatch`] via [`Self::commit_prepared`],
    /// or drop it to discard all staged mutations cleanly.
    pub fn prepare_batch(
        &self,
        messages: &[Value],
        mode: ValidationMode,
        integrity_boundary: bool,
        call_config: Option<ValidationConfig>,
    ) -> Result<PreparedBatch, Vec<CoreError>> {
        if let Some(max_msgs) = self.policy.max_messages
            && messages.len() > max_msgs
        {
            return Err(vec![CoreError::policy(
                ErrorCode::MaxMessagesExceeded,
                "",
                format!(
                    "Batch has {} messages; AdmissionPolicy limit is {max_msgs}",
                    messages.len()
                ),
            )]);
        }

        let effective_cfg = call_config.unwrap_or(self.default_config);
        let mut working = self.surfaces.clone();
        let mut errors = Vec::new();
        let mut touched_surfaces: BTreeSet<String> = BTreeSet::new();
        let next_rev = self.last_rev + 1;

        for (idx, raw_msg) in messages.iter().enumerate() {
            let msg_ptr = format!("/{idx}");
            let parsed = match parse_message_with_options(raw_msg, &msg_ptr, self.parse_options) {
                Ok(m) => m,
                Err(errs) => {
                    errors.extend(errs);
                    continue;
                }
            };

            let op_surface = parsed.surface_id().map(str::to_owned);
            let check_per_msg = mode == ValidationMode::SingleMessageStrict;

            match parsed {
                A2uiMessage::CreateSurface(payload) => {
                    self.apply_create_surface(
                        payload,
                        &format!("{msg_ptr}/createSurface"),
                        next_rev,
                        effective_cfg,
                        check_per_msg,
                        &mut working,
                        &mut errors,
                    );
                }
                A2uiMessage::UpdateComponents(payload) => {
                    self.apply_update_components(
                        payload,
                        &format!("{msg_ptr}/updateComponents"),
                        next_rev,
                        effective_cfg,
                        check_per_msg,
                        &mut working,
                        &mut errors,
                    );
                }
                A2uiMessage::UpdateDataModel(payload) => {
                    self.apply_update_data_model(
                        payload,
                        &format!("{msg_ptr}/updateDataModel"),
                        next_rev,
                        &mut working,
                        &mut errors,
                    );
                }
                A2uiMessage::DeleteSurface(payload) => {
                    let _ = working.remove(&payload.surface_id);
                }
                A2uiMessage::CallRendererFunction(payload) => {
                    self.validate_call_renderer_function(
                        &payload.call_function,
                        &format!("{msg_ptr}/callRendererFunction/callFunction"),
                        payload.surface_id.as_deref(),
                        effective_cfg,
                        &mut errors,
                    );
                }
                A2uiMessage::AgentFunctionResponse(body) => {
                    let schema = &builtin_common_defs()["FunctionResponse"];
                    let errs = validate_value_against_schema(
                        &body,
                        schema,
                        None,
                        &format!("{msg_ptr}/agentFunctionResponse"),
                        None,
                    );
                    errors.extend(errs);
                }
            }

            if let Some(sid) = op_surface {
                touched_surfaces.insert(sid);
            }
        }

        if !errors.is_empty() {
            return Err(errors);
        }

        if mode == ValidationMode::TwoStage && integrity_boundary {
            for sid in &touched_surfaces {
                if let Some(surface) = working.get(sid) {
                    let topo_errs = self.run_surface_topology(surface, effective_cfg, true);
                    errors.extend(topo_errs);
                }
            }
            if !errors.is_empty() {
                return Err(errors);
            }
        }

        Ok(PreparedBatch {
            surfaces: working,
            next_rev,
            base_generation: Arc::clone(&self.generation),
        })
    }

    /// Parses a raw JSON batch payload (explicitly rejecting `{ "messages": [...] }` wrappers and
    /// non-arrays) and validates it via [`Self::prepare_batch`] without mutating `self`.
    pub fn prepare_batch_value(
        &self,
        raw: &Value,
        mode: ValidationMode,
        integrity_boundary: bool,
        call_config: Option<ValidationConfig>,
    ) -> Result<PreparedBatch, Vec<CoreError>> {
        let messages = parse_message_batch(raw).map_err(|e| vec![e])?;
        self.prepare_batch(messages, mode, integrity_boundary, call_config)
    }

    /// Atomically commits a [`PreparedBatch`] produced by [`Self::prepare_batch`] or
    /// [`Self::prepare_batch_value`] on this validator, returning the new monotonic revision number.
    ///
    /// A prepared batch holds a full state snapshot, so it fails with
    /// [`ErrorCode::StaleRevision`] when this validator committed, submitted or dismissed
    /// anything after the prepare. The committed state then stays as it is.
    pub fn commit_prepared(&mut self, prepared: PreparedBatch) -> Result<u64, CoreError> {
        if !Arc::ptr_eq(&prepared.base_generation, &self.generation) {
            return Err(CoreError::policy(
                ErrorCode::StaleRevision,
                "",
                "Prepared batch is stale: the validator state changed after it was prepared",
            ));
        }
        self.surfaces = prepared.surfaces;
        self.last_rev = prepared.next_rev;
        self.generation = Arc::new(());
        Ok(self.last_rev)
    }

    /// Validates and atomically applies a batch of A2UI v1.0 wire messages.
    ///
    /// - In [`ValidationMode::TwoStage`]: Phase 1 validates every message in `messages`
    ///   (allowing deferred refs / missing `root`). If `integrity_boundary` is `true`,
    ///   Phase 2 runs full topology & `AdmissionPolicy` integrity checks on all touched active surfaces.
    /// - In [`ValidationMode::SingleMessageStrict`]: Phase 2 runs after every single message.
    ///
    /// On any error, no committed state is modified (atomic rollback).
    /// Returns the new monotonic revision number on success.
    pub fn process_batch(
        &mut self,
        messages: &[Value],
        mode: ValidationMode,
        integrity_boundary: bool,
    ) -> Result<u64, Vec<CoreError>> {
        let prepared = self.prepare_batch(messages, mode, integrity_boundary, None)?;
        self.commit_prepared(prepared).map_err(|e| vec![e])
    }

    /// Runs an explicit Stage-2 integrity boundary check over all currently active surfaces.
    pub fn check_integrity(&self) -> Result<(), Vec<CoreError>> {
        let mut errors = Vec::new();
        for surface in self.surfaces.values() {
            errors.extend(self.run_surface_topology(surface, self.default_config, true));
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors)
        }
    }

    /// Submits a `Form` or `Confirm` component on a surface revision, enforcing stale-revision
    /// rejection, one-shot submit lock, and form input value checks.
    pub fn submit(
        &mut self,
        surface_id: &str,
        rev: u64,
        component_id: &str,
        values: &Map<String, Value>,
    ) -> Result<(), Vec<CoreError>> {
        let Some(surface) = self.surfaces.get_mut(surface_id) else {
            return Err(vec![
                CoreError::integrity(
                    ErrorCode::SurfaceNotFound,
                    "/surfaceId",
                    format!("Surface '{surface_id}' does not exist"),
                )
                .with_surface_id(surface_id),
            ]);
        };

        if surface.rev != rev {
            return Err(vec![
                CoreError::policy(
                    ErrorCode::StaleRevision,
                    "/rev",
                    format!(
                        "Stale surface revision {rev} (current revision is {})",
                        surface.rev
                    ),
                )
                .with_surface_id(surface_id),
            ]);
        }

        let Some(entry) = surface.components.get(component_id) else {
            return Err(vec![
                CoreError::validation(
                    ErrorCode::DanglingReference,
                    format!("/components/{component_id}"),
                    format!("Component '{component_id}' not found on surface '{surface_id}'"),
                )
                .with_surface_id(surface_id),
            ]);
        };

        let comp_type = entry.component.component.as_str();
        if comp_type != "Form" && comp_type != "Confirm" {
            return Err(vec![
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    format!("/components/{component_id}"),
                    format!("Component '{component_id}' ({comp_type}) is not submittable"),
                )
                .with_surface_id(surface_id),
            ]);
        }

        if comp_type == "Confirm" && !values.is_empty() {
            return Err(vec![
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    format!("/components/{component_id}"),
                    "Confirm component accepts no form values",
                )
                .with_surface_id(surface_id),
            ]);
        }

        // Check one-shot lock without mutating, stage all writes against a candidate DataModel,
        // and commit both DataModel and lock atomically only after every write succeeds.
        surface
            .submit_locks
            .check_unlocked(component_id, &self.policy, Some(surface_id))
            .map_err(|e| vec![e])?;

        let mut candidate_model = surface.data_model.clone();
        for (path, val) in values {
            if !self.policy.is_write_path_allowed(path) {
                return Err(vec![
                    CoreError::policy(
                        ErrorCode::WritePathForbidden,
                        path,
                        format!("Write path '{path}' is forbidden by AdmissionPolicy"),
                    )
                    .with_surface_id(surface_id),
                ]);
            }
            candidate_model
                .set(path, val.clone(), false)
                .map_err(|e| vec![e.with_surface_id(surface_id)])?;
        }

        self.generation = Arc::new(());
        surface.data_model = candidate_model;
        surface
            .submit_locks
            .record_submit(
                component_id,
                SubmitOutcome::Sent,
                &self.policy,
                Some(surface_id),
            )
            .map_err(|e| vec![e])?;

        Ok(())
    }

    /// Dismisses a `Confirm` component on a surface revision, enforcing stale-revision & one-shot lock.
    pub fn dismiss(
        &mut self,
        surface_id: &str,
        rev: u64,
        component_id: &str,
    ) -> Result<(), Vec<CoreError>> {
        let Some(surface) = self.surfaces.get_mut(surface_id) else {
            return Err(vec![
                CoreError::integrity(
                    ErrorCode::SurfaceNotFound,
                    "/surfaceId",
                    format!("Surface '{surface_id}' does not exist"),
                )
                .with_surface_id(surface_id),
            ]);
        };

        if surface.rev != rev {
            return Err(vec![
                CoreError::policy(
                    ErrorCode::StaleRevision,
                    "/rev",
                    format!(
                        "Stale surface revision {rev} (current revision is {})",
                        surface.rev
                    ),
                )
                .with_surface_id(surface_id),
            ]);
        }

        let Some(entry) = surface.components.get(component_id) else {
            return Err(vec![
                CoreError::validation(
                    ErrorCode::DanglingReference,
                    format!("/components/{component_id}"),
                    format!("Component '{component_id}' not found on surface '{surface_id}'"),
                )
                .with_surface_id(surface_id),
            ]);
        };

        if entry.component.component != "Confirm" {
            return Err(vec![
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    format!("/components/{component_id}"),
                    "Only Confirm components can be dismissed",
                )
                .with_surface_id(surface_id),
            ]);
        }

        surface
            .submit_locks
            .record_submit(
                component_id,
                SubmitOutcome::Dismissed,
                &self.policy,
                Some(surface_id),
            )
            .map_err(|e| vec![e])?;
        self.generation = Arc::new(());

        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_create_surface(
        &self,
        payload: CreateSurfacePayload,
        op_ptr: &str,
        rev: u64,
        cfg: ValidationConfig,
        check_strict_now: bool,
        working: &mut BTreeMap<String, SurfaceState>,
        errors: &mut Vec<CoreError>,
    ) {
        let surface_id = payload.surface_id;
        if working.contains_key(&surface_id) {
            errors.push(
                CoreError::integrity(
                    ErrorCode::SurfaceAlreadyExists,
                    join_pointer(op_ptr, "surfaceId"),
                    format!("Surface '{surface_id}' already exists"),
                )
                .with_surface_id(&surface_id),
            );
            return;
        }

        if let Some(cat_id) = &payload.catalog_id
            && !self.catalogs.contains(cat_id)
        {
            errors.push(
                CoreError::catalog(
                    join_pointer(op_ptr, "catalogId"),
                    format!("Catalog not found: {cat_id}"),
                )
                .with_surface_id(&surface_id),
            );
            return;
        }

        let mut data_model = DataModel::new();
        if let Some(dm) = payload.data_model {
            if !self.policy.allow_data_model_prefill {
                errors.push(
                    CoreError::policy(
                        ErrorCode::PrefillForbidden,
                        join_pointer(op_ptr, "dataModel"),
                        "Model-supplied createSurface.dataModel prefill is disallowed by AdmissionPolicy",
                    )
                    .with_surface_id(&surface_id),
                );
                return;
            }
            data_model = DataModel::from_object(dm);
        }

        let mut surface = SurfaceState {
            surface_id: surface_id.clone(),
            rev,
            default_catalog_id: payload.catalog_id,
            components: BTreeMap::new(),
            data_model,
            submit_locks: SubmitLockTable::new(),
        };

        if let Some(raw_components) = payload.components {
            let pre_errs = errors.len();
            self.stage_components(&raw_components, cfg, &mut surface, errors);
            if errors.len() > pre_errs {
                return;
            }
            let topo_cfg = if check_strict_now {
                cfg
            } else {
                ValidationConfig {
                    allow_unknown_elements: cfg.allow_unknown_elements,
                    ..ValidationConfig::deferred()
                }
            };
            let topo_errs = self.run_surface_topology(&surface, topo_cfg, check_strict_now);
            if !topo_errs.is_empty() {
                errors.extend(topo_errs);
                return;
            }
        }

        working.insert(surface_id, surface);
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_update_components(
        &self,
        payload: UpdateComponentsPayload,
        op_ptr: &str,
        rev: u64,
        cfg: ValidationConfig,
        check_strict_now: bool,
        working: &mut BTreeMap<String, SurfaceState>,
        errors: &mut Vec<CoreError>,
    ) {
        let surface_id = payload.surface_id;
        let Some(existing) = working.get(&surface_id) else {
            errors.push(
                CoreError::integrity(
                    ErrorCode::SurfaceNotFound,
                    join_pointer(op_ptr, "surfaceId"),
                    format!("Cannot update components on non-existent surface '{surface_id}'"),
                )
                .with_surface_id(&surface_id),
            );
            return;
        };

        let mut candidate = existing.clone();
        candidate.rev = rev;
        let pre_errs = errors.len();
        let replaced_ids = self.stage_components(&payload.components, cfg, &mut candidate, errors);
        if errors.len() > pre_errs {
            return;
        }
        candidate
            .submit_locks
            .reopen_replaced(replaced_ids.iter().map(String::as_str));

        let topo_cfg = if check_strict_now {
            cfg
        } else {
            ValidationConfig {
                allow_unknown_elements: cfg.allow_unknown_elements,
                ..ValidationConfig::deferred()
            }
        };
        let topo_errs = self.run_surface_topology(&candidate, topo_cfg, check_strict_now);
        if !topo_errs.is_empty() {
            errors.extend(topo_errs);
            return;
        }

        working.insert(surface_id, candidate);
    }

    fn apply_update_data_model(
        &self,
        payload: UpdateDataModelPayload,
        op_ptr: &str,
        rev: u64,
        working: &mut BTreeMap<String, SurfaceState>,
        errors: &mut Vec<CoreError>,
    ) {
        let surface_id = payload.surface_id;
        if !self.policy.allow_update_data_model {
            errors.push(
                CoreError::policy(
                    ErrorCode::PrefillForbidden,
                    op_ptr,
                    "updateDataModel is disallowed by AdmissionPolicy",
                )
                .with_surface_id(&surface_id),
            );
            return;
        }

        let Some(surface) = working.get_mut(&surface_id) else {
            errors.push(
                CoreError::integrity(
                    ErrorCode::SurfaceNotFound,
                    join_pointer(op_ptr, "surfaceId"),
                    format!("Cannot update data model on non-existent surface '{surface_id}'"),
                )
                .with_surface_id(&surface_id),
            );
            return;
        };

        let path = payload.path.as_deref().unwrap_or("/");
        if let Err(err) = surface.data_model.set(path, payload.value, false) {
            errors.push(err.with_surface_id(&surface_id));
            return;
        }
        surface.rev = rev;
    }

    fn stage_components(
        &self,
        raw_components: &[Value],
        cfg: ValidationConfig,
        surface: &mut SurfaceState,
        errors: &mut Vec<CoreError>,
    ) -> Vec<String> {
        let mut seen_in_batch: BTreeSet<String> = BTreeSet::new();
        let mut staged_ids = Vec::with_capacity(raw_components.len());

        for (idx, raw_comp) in raw_components.iter().enumerate() {
            let comp_ptr = format!("/components/{idx}");

            if let Some(id_str) = raw_comp
                .as_object()
                .and_then(|o| o.get("id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                && !seen_in_batch.insert(id_str.to_owned())
            {
                errors.push(
                    CoreError::integrity(
                        ErrorCode::DuplicateComponentId,
                        format!("{comp_ptr}/id"),
                        format!("Duplicate component ID '{id_str}' in the same message"),
                    )
                    .with_surface_id(&surface.surface_id),
                );
                continue;
            }

            match validate_v1_component(
                raw_comp,
                &self.catalogs,
                surface.default_catalog_id.as_deref(),
                cfg,
                &self.policy,
                Some(&surface.surface_id),
                &comp_ptr,
            ) {
                Ok((comp, catalog_id)) => {
                    staged_ids.push(comp.id.clone());
                    surface.components.insert(
                        comp.id.clone(),
                        StoredComponentEntry {
                            component: comp,
                            catalog_id,
                            pointer: comp_ptr,
                        },
                    );
                }
                Err(errs) => {
                    errors.extend(errs);
                }
            }
        }

        staged_ids
    }

    fn run_surface_topology(
        &self,
        surface: &SurfaceState,
        config: ValidationConfig,
        enforce_policy_bounds: bool,
    ) -> Vec<CoreError> {
        let mut map: BTreeMap<String, TopologyEntry<'_>> = BTreeMap::new();
        for (id, entry) in &surface.components {
            let catalog = self.catalogs.get(&entry.catalog_id);
            let def = catalog.and_then(|c| c.components.get(&entry.component.component));
            map.insert(
                id.clone(),
                TopologyEntry {
                    comp: &entry.component,
                    pointer: entry.pointer.clone(),
                    def,
                    catalog_doc: catalog.map(|c| &c.definition),
                },
            );
        }

        validate_surface_topology(
            &map,
            config,
            &self.policy,
            Some(&surface.surface_id),
            "/components",
            enforce_policy_bounds,
        )
    }

    fn validate_call_renderer_function(
        &self,
        call: &Map<String, Value>,
        pointer: &str,
        surface_id: Option<&str>,
        cfg: ValidationConfig,
        errors: &mut Vec<CoreError>,
    ) {
        if !call
            .get("catalogId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "catalogId"),
                    "callRendererFunction.callFunction requires a non-empty string catalogId",
                )
                .with_opt_surface_id(surface_id),
            );
            return;
        }
        let opts = ValidateFunctionCallOptions {
            catalogs: &self.catalogs,
            surface_default_catalog_id: None,
            allow_unknown_elements: cfg.allow_unknown_elements,
            caller_role: CallerRole::Agent,
            surface_id,
        };
        validate_v1_function_call(call, pointer, &opts, errors);
    }
}

/// Options for [`validate_v1_component_with_options`].
#[derive(Debug, Clone, Copy)]
pub struct ValidateComponentOptions<'a> {
    pub catalogs: &'a CatalogRegistry,
    pub surface_default_catalog_id: Option<&'a str>,
    pub config: ValidationConfig,
    pub policy: &'a AdmissionPolicy,
    pub surface_id: Option<&'a str>,
    pub pointer: &'a str,
    pub collect_text: bool,
}

/// Successful outcome returned by [`validate_v1_component_with_options`].
#[derive(Debug, Clone)]
pub struct ValidatedComponentOutcome {
    pub component: ComponentInstance,
    pub catalog_id: String,
    pub def: Option<RegisteredComponent>,
    pub text_matches: Option<Vec<SchemaEvalStringMatch>>,
}

/// Failure outcome returned by [`validate_v1_component_with_options`], preserving captured
/// `text_matches` when `collect_text` was enabled so Host `checkText` / `text_not_string`
/// diagnostics can run alongside schema errors.
#[derive(Debug, Clone)]
pub struct ComponentValidationFailure {
    pub errors: Vec<CoreError>,
    pub text_matches: Option<Vec<SchemaEvalStringMatch>>,
}

/// Validates one A2UI v1.0 component instance strictly against its catalog and `AdmissionPolicy`,
/// optionally collecting single-pass text matches via [`ValidateComponentOptions::collect_text`].
pub fn validate_v1_component_with_options(
    raw: &Value,
    options: &ValidateComponentOptions<'_>,
) -> Result<ValidatedComponentOutcome, ComponentValidationFailure> {
    let pointer = options.pointer;
    let surface_id = options.surface_id;
    let config = options.config;
    let policy = options.policy;
    let catalogs = options.catalogs;

    let Some(map) = raw.as_object() else {
        return Err(ComponentValidationFailure {
            errors: vec![
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    pointer,
                    "Component must be an object",
                )
                .with_opt_surface_id(surface_id),
            ],
            text_matches: None,
        });
    };

    let mut errors = Vec::new();

    match map.get("id").and_then(Value::as_str) {
        None | Some("") => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "id"),
                    "Component is missing a valid string 'id'",
                )
                .with_opt_surface_id(surface_id),
            );
        }
        Some(id) if !is_valid_uax31_identifier(id) => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "id"),
                    format!("Component id '{id}' must be a valid UAX #31 identifier"),
                )
                .with_opt_surface_id(surface_id),
            );
        }
        Some(_) => {}
    }

    let comp_type = match map.get("component").and_then(Value::as_str) {
        None | Some("") => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "component"),
                    "Component is missing a valid string 'component' type",
                )
                .with_opt_surface_id(surface_id),
            );
            None
        }
        Some("Surface") => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "component"),
                    "Component type \"Surface\" is reserved and cannot be instantiated directly",
                )
                .with_opt_surface_id(surface_id),
            );
            None
        }
        Some(ty) if !is_valid_uax31_identifier(ty) => {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "component"),
                    format!("Component type '{ty}' must be a valid UAX #31 identifier"),
                )
                .with_opt_surface_id(surface_id),
            );
            None
        }
        Some(ty) => Some(ty),
    };

    let target_catalog_id = if let Some(override_val) = map.get("@catalogId") {
        match override_val.as_str() {
            Some(s) if !s.is_empty() => Some(s),
            _ => {
                let id_desc = map
                    .get("id")
                    .map_or_else(|| "undefined".to_owned(), describe_untrusted_value);
                errors.push(
                    CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        join_pointer(pointer, "@catalogId"),
                        format!(
                            "Component {id_desc} has an invalid '@catalogId' (must be a non-empty string)"
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
                return Err(ComponentValidationFailure {
                    errors,
                    text_matches: None,
                });
            }
        }
    } else {
        options.surface_default_catalog_id
    };

    let Some(cat_id) = target_catalog_id else {
        errors.push(
            CoreError::catalog(
                join_pointer(pointer, "@catalogId"),
                "Component omits '@catalogId' and surface has no default catalogId",
            )
            .with_opt_surface_id(surface_id),
        );
        return Err(ComponentValidationFailure {
            errors,
            text_matches: None,
        });
    };

    let Some(target_catalog) = catalogs.get(cat_id) else {
        errors.push(
            CoreError::catalog(
                join_pointer(pointer, "@catalogId"),
                format!("Catalog not found: {cat_id}"),
            )
            .with_opt_surface_id(surface_id),
        );
        return Err(ComponentValidationFailure {
            errors,
            text_matches: None,
        });
    };

    if !errors.is_empty() {
        return Err(ComponentValidationFailure {
            errors,
            text_matches: None,
        });
    }

    let comp = ComponentInstance::from_object(map, pointer).map_err(|e| {
        ComponentValidationFailure {
            errors: vec![e.with_opt_surface_id(surface_id)],
            text_matches: None,
        }
    })?;
    let comp_type = comp_type.expect("validated above");

    let def = target_catalog.components.get(comp_type);

    if let Some(meta) = map.get("@metadata") {
        validate_envelope_metadata(
            meta,
            &join_pointer(pointer, "@metadata"),
            surface_id,
            &mut errors,
        );
    }

    let fn_call_opts = ValidateFunctionCallOptions {
        catalogs,
        surface_default_catalog_id: options.surface_default_catalog_id,
        allow_unknown_elements: config.allow_unknown_elements,
        caller_role: CallerRole::Renderer,
        surface_id,
    };

    if let Some(a11y) = map.get("@accessibility") {
        let a11y_schema = &builtin_common_defs()["AccessibilityAttributes"];
        let a11y_ptr = join_pointer(pointer, "@accessibility");
        for e in validate_value_against_schema(
            a11y,
            a11y_schema,
            Some(&target_catalog.definition),
            &a11y_ptr,
            None,
        ) {
            errors.push(e.with_opt_surface_id(surface_id));
        }
        validate_nested_calls_and_paths(a11y, &a11y_ptr, &fn_call_opts, &mut errors);
    }

    if let Some(checks) = map.get("@checks") {
        let checks_ptr = join_pointer(pointer, "@checks");
        if def.is_some_and(|d| !d.checkable) {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    &checks_ptr,
                    format!(
                        "Component '{comp_type}' ({}) is not checkable and does not accept '@checks'",
                        comp.id
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        } else {
            let checks_schema = &builtin_common_defs()["Checkable"]["properties"]["@checks"];
            for e in validate_value_against_schema(
                checks,
                checks_schema,
                Some(&target_catalog.definition),
                &checks_ptr,
                None,
            ) {
                errors.push(e.with_opt_surface_id(surface_id));
            }
            validate_nested_calls_and_paths(checks, &checks_ptr, &fn_call_opts, &mut errors);
        }
    }

    for &bare_key in BARE_MIXIN_KEYS {
        if map.contains_key(bare_key) {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, bare_key),
                    format!(
                        "Legacy bare \"{bare_key}\" is rejected in strict A2UI v1.0; use \"@{bare_key}\""
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        }
    }

    let Some(def) = def else {
        if !config.allow_unknown_elements {
            errors.push(
                CoreError::validation(
                    ErrorCode::UnknownComponent,
                    join_pointer(pointer, "component"),
                    format!(
                        "Unknown component type '{comp_type}' not found in catalog '{}'",
                        target_catalog.catalog_id
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        } else {
            for (k, v) in map {
                if COMPONENT_CHECKABLE_ENVELOPE_KEYS.contains(&k.as_str()) || k == "component" {
                    continue;
                }
                validate_nested_calls_and_paths(
                    v,
                    &join_pointer(pointer, k),
                    &fn_call_opts,
                    &mut errors,
                );
            }
        }
        return if errors.is_empty() {
            Ok(ValidatedComponentOutcome {
                component: comp,
                catalog_id: target_catalog.catalog_id.clone(),
                def: None,
                text_matches: None,
            })
        } else {
            Err(ComponentValidationFailure {
                errors,
                text_matches: None,
            })
        };
    };

    // Enforce AdmissionPolicy component allow/deny & media/URL ban on known components.
    if let Err(policy_code) = policy.check_component_allowed(comp_type) {
        errors.push(
            CoreError::policy(
                policy_code,
                join_pointer(pointer, "component"),
                format!("Component type '{comp_type}' is disallowed by AdmissionPolicy"),
            )
            .with_opt_surface_id(surface_id),
        );
    }

    // Check strict DataBinding props before generic schema so invalid pointer / legacy `{path}`
    // surface clean codes.
    check_component_data_bindings(&comp, def, policy, pointer, surface_id, &mut errors);

    // Enforce AdmissionPolicy media/URL bans on component properties & markdown body text.
    if policy.disallow_media_and_urls {
        check_media_and_urls(&comp, def, pointer, surface_id, &mut errors);
    }

    // Enforce optional policy caps on action name & choice options.
    if let Some(max_name) = policy.max_action_name_bytes
        && let Some(action_name) = map
            .get("action")
            .and_then(|a| a.get("event"))
            .and_then(|e| e.get("name"))
            .and_then(Value::as_str)
        && action_name.len() > max_name
    {
        errors.push(
            CoreError::policy(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "action/event/name"),
                format!("Action event name exceeds max_action_name_bytes ({max_name})"),
            )
            .with_opt_surface_id(surface_id),
        );
    }
    if let Some(max_opts) = policy.max_choice_options
        && comp_type == "ChoicePicker"
        && let Some(opts) = map.get("options").and_then(Value::as_array)
        && opts.len() > max_opts
    {
        errors.push(
            CoreError::policy(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "options"),
                format!(
                    "ChoicePicker has {} options; limit is {max_opts}",
                    opts.len()
                ),
            )
            .with_opt_surface_id(surface_id),
        );
    }

    // Zero-clone closed component schema check (unevaluatedProperties: false + envelope keys)
    // with optional single-pass text capture.
    let extra_keys = if def.checkable {
        COMPONENT_CHECKABLE_ENVELOPE_KEYS
    } else {
        COMPONENT_BASE_ENVELOPE_KEYS
    };
    let (schema_errors, captured_matches) = validate_closed_object_schema(
        raw,
        &def.schema,
        Some(&target_catalog.definition),
        pointer,
        extra_keys,
        options.collect_text,
    );
    let text_matches = options.collect_text.then_some(captured_matches);
    for e in schema_errors {
        errors.push(e.with_opt_surface_id(surface_id));
    }

    // Validate nested FunctionCalls and DataBinding paths across all component property values.
    for (k, v) in map {
        if COMPONENT_CHECKABLE_ENVELOPE_KEYS.contains(&k.as_str()) || k == "component" {
            continue;
        }
        validate_nested_calls_and_paths(
            v,
            &join_pointer(pointer, k),
            &fn_call_opts,
            &mut errors,
        );
    }

    // Validate ChildList template `path` values.
    for child_ref in extract_component_children(&comp, &def.child_refs, pointer) {
        if let (true, Some(tpl_path), Some(tpl_ptr)) = (
            child_ref.via_template,
            child_ref.template_path.as_deref(),
            child_ref.template_path_pointer.as_deref(),
        ) {
            if !is_relaxed_data_path(tpl_path) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::InvalidPointer,
                        tpl_ptr,
                        format!("Invalid path syntax: '{tpl_path}'"),
                    )
                    .with_opt_surface_id(surface_id),
                );
            } else if let Some(forbidden) = find_forbidden_data_path_segment(tpl_path) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::ForbiddenPathSegment,
                        tpl_ptr,
                        format!("Forbidden path segment '{forbidden}' in path '{tpl_path}'"),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
        }
    }

    if errors.is_empty() {
        Ok(ValidatedComponentOutcome {
            component: comp,
            catalog_id: target_catalog.catalog_id.clone(),
            def: Some(def.clone()),
            text_matches,
        })
    } else {
        Err(ComponentValidationFailure {
            errors,
            text_matches,
        })
    }
}

/// Validates one A2UI v1.0 component instance strictly against its catalog and `AdmissionPolicy`.
#[allow(clippy::too_many_arguments)]
pub fn validate_v1_component(
    raw: &Value,
    catalogs: &CatalogRegistry,
    surface_default_catalog_id: Option<&str>,
    config: ValidationConfig,
    policy: &AdmissionPolicy,
    surface_id: Option<&str>,
    pointer: &str,
) -> Result<(ComponentInstance, String), Vec<CoreError>> {
    let opts = ValidateComponentOptions {
        catalogs,
        surface_default_catalog_id,
        config,
        policy,
        surface_id,
        pointer,
        collect_text: false,
    };
    validate_v1_component_with_options(raw, &opts)
        .map(|ok| (ok.component, ok.catalog_id))
        .map_err(|fail| fail.errors)
}

fn check_component_data_bindings(
    comp: &ComponentInstance,
    def: &RegisteredComponent,
    policy: &AdmissionPolicy,
    pointer: &str,
    surface_id: Option<&str>,
    errors: &mut Vec<CoreError>,
) {
    let is_input_component = INPUT_COMPONENT_TYPES.contains(&comp.component.as_str());
    for prop_name in &def.data_binding_props {
        let Some(prop_val) = comp.get(prop_name) else {
            continue;
        };
        let prop_ptr = join_pointer(pointer, prop_name);
        if is_legacy_bare_path_binding(prop_val) {
            errors.push(
                CoreError::validation(
                    ErrorCode::LegacyBindingSyntax,
                    join_pointer(&prop_ptr, "path"),
                    "Legacy non-'@' {path} binding is rejected in strict A2UI v1.0; use {\"@path\": ...}",
                )
                .with_opt_surface_id(surface_id),
            );
            continue;
        }
        let Ok(binding) = parse_data_binding(prop_val, &prop_ptr) else {
            continue;
        };
        if is_input_component {
            if let Some(max_bytes) = policy.max_path_bytes
                && binding.path.len() > max_bytes
            {
                errors.push(
                    CoreError::policy(
                        ErrorCode::WritePathForbidden,
                        join_pointer(&prop_ptr, "@path"),
                        format!(
                            "Input path '{}' exceeds max_path_bytes ({max_bytes})",
                            binding.path
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
            if !policy.is_write_path_allowed(&binding.path) {
                errors.push(
                    CoreError::policy(
                        ErrorCode::WritePathForbidden,
                        join_pointer(&prop_ptr, "@path"),
                        format!(
                            "Input binding path '{}' is forbidden by AdmissionPolicy",
                            binding.path
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
        }
    }
}

fn check_media_and_urls(
    comp: &ComponentInstance,
    def: &RegisteredComponent,
    pointer: &str,
    surface_id: Option<&str>,
    errors: &mut Vec<CoreError>,
) {
    for (k, v) in &comp.raw {
        if k == "url" || def.uri_props.contains(k) {
            errors.push(
                CoreError::policy(
                    ErrorCode::MediaOrUrlForbidden,
                    join_pointer(pointer, k),
                    format!(
                        "URL/URI property '{k}' is forbidden when disallow_media_and_urls is true"
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
            continue;
        }
        if def.markdown_props.contains(k)
            && let Some(text) = v.as_str()
            && contains_markdown_link_or_url(text)
        {
            errors.push(
                CoreError::policy(
                    ErrorCode::MediaOrUrlForbidden,
                    join_pointer(pointer, k),
                    format!(
                        "Markdown link, image, or URL in '{k}' is forbidden when disallow_media_and_urls is true"
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        }
    }
}

/// Detects markdown links `[text](url)`, images `![alt](url)`, autolinks `<https://...>`,
/// and raw `http://`/`https://` URLs inside model-written text.
#[must_use]
pub fn contains_markdown_link_or_url(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("http://") || lower.contains("https://") || lower.contains("javascript:") {
        return true;
    }
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'['
            && let Some(close_bracket) = text[i + 1..].find(']')
        {
            let after_bracket = i + 1 + close_bracket + 1;
            if after_bracket < bytes.len()
                && bytes[after_bracket] == b'('
                && text[after_bracket + 1..].contains(')')
            {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Options for [`validate_v1_function_call`].
#[derive(Debug, Clone, Copy)]
pub struct ValidateFunctionCallOptions<'a> {
    pub catalogs: &'a CatalogRegistry,
    pub surface_default_catalog_id: Option<&'a str>,
    pub allow_unknown_elements: bool,
    pub caller_role: CallerRole,
    pub surface_id: Option<&'a str>,
}

/// Validates a v1.0 `FunctionCall` object (`{"@call": ..., catalogId?, args?}`) and any nested
/// function calls or `@path` data bindings inside its `args`.
pub fn validate_v1_function_call(
    call: &Map<String, Value>,
    pointer: &str,
    options: &ValidateFunctionCallOptions<'_>,
    errors: &mut Vec<CoreError>,
) {
    let surface_id = options.surface_id;
    for k in call.keys() {
        if k != "@call" && k != "catalogId" && k != "args" {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, k),
                    format!("Unexpected key \"{k}\" in FunctionCall"),
                )
                .with_opt_surface_id(surface_id),
            );
        }
    }

    let Some(raw_name) = call
        .get("@call")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        errors.push(
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "@call"),
                "Function name '' must be a valid UAX #31 identifier",
            )
            .with_opt_surface_id(surface_id),
        );
        return;
    };

    if let Some(args_val) = call.get("args") {
        let args_ptr = join_pointer(pointer, "args");
        match args_val.as_object() {
            None => {
                errors.push(
                    CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        &args_ptr,
                        format!("Function '{raw_name}' args must be an object"),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
            Some(args_map) => {
                if args_map.len() > MAX_FUNCTION_CALL_ARGS {
                    errors.push(
                        CoreError::validation(
                            ErrorCode::SchemaInvalid,
                            &args_ptr,
                            format!(
                                "Function '{raw_name}' exceeds maximum allowed arguments count ({MAX_FUNCTION_CALL_ARGS})"
                            ),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                }
                for arg_name in args_map.keys() {
                    if !is_valid_uax31_identifier(arg_name) {
                        errors.push(
                            CoreError::validation(
                                ErrorCode::SchemaInvalid,
                                join_pointer(&args_ptr, arg_name),
                                format!(
                                    "Function argument '{arg_name}' in function '{raw_name}' must be a valid UAX #31 identifier"
                                ),
                            )
                            .with_opt_surface_id(surface_id),
                        );
                    }
                }
            }
        }
    }

    if raw_name.starts_with('@') {
        if raw_name != "@index" {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "@call"),
                    format!(
                        "Unknown system function '{raw_name}' (only '@index' is defined in A2UI v1.0)"
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
            return;
        }
        if call.contains_key("catalogId") {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "catalogId"),
                    format!(
                        "System function '{raw_name}' belongs to no catalog and must not name a catalogId"
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        }
        let idx_schema = &builtin_common_defs()["IndexSystemFunction"];
        let call_val = Value::Object(call.clone());
        for e in validate_value_against_schema(&call_val, idx_schema, None, pointer, None) {
            errors.push(e.with_opt_surface_id(surface_id));
        }
        if let Some(args_val) = call.get("args").filter(|v| v.is_object()) {
            validate_nested_calls_and_paths(
                args_val,
                &join_pointer(pointer, "args"),
                options,
                errors,
            );
        }
        return;
    }

    if !is_valid_uax31_identifier(raw_name) {
        errors.push(
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                join_pointer(pointer, "@call"),
                format!("Function name '{raw_name}' must be a valid UAX #31 identifier"),
            )
            .with_opt_surface_id(surface_id),
        );
        return;
    }

    let has_explicit_catalog = call.contains_key("catalogId");
    let target_cat_id = if has_explicit_catalog {
        let Some(cid) = call.get("catalogId").and_then(Value::as_str) else {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, "catalogId"),
                    format!("Function call '{raw_name}' has a non-string 'catalogId'"),
                )
                .with_opt_surface_id(surface_id),
            );
            return;
        };
        Some(cid)
    } else {
        options.surface_default_catalog_id
    };

    let Some(cat_id) = target_cat_id.filter(|s| !s.is_empty()) else {
        let ptr = if has_explicit_catalog {
            join_pointer(pointer, "catalogId")
        } else {
            pointer.to_owned()
        };
        let msg = if has_explicit_catalog {
            format!(
                "Catalog not found: {}",
                describe_untrusted_value(&Value::String(
                    target_cat_id.unwrap_or("").to_owned()
                ))
            )
        } else {
            format!(
                "Function call '{raw_name}' names no catalogId and surface has no default catalogId"
            )
        };
        errors.push(CoreError::catalog(ptr, msg).with_opt_surface_id(surface_id));
        return;
    };

    let Some(target_catalog): Option<&RegisteredCatalog> = options.catalogs.get(cat_id) else {
        errors.push(
            CoreError::catalog(
                if has_explicit_catalog {
                    join_pointer(pointer, "catalogId")
                } else {
                    pointer.to_owned()
                },
                format!("Catalog not found: {cat_id}"),
            )
            .with_opt_surface_id(surface_id),
        );
        return;
    };

    if let Some(fn_def) = target_catalog.functions.get(raw_name) {
        if options.caller_role == CallerRole::Renderer
            && fn_def.allowed_callers == AllowedCallers::AgentOnly
        {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    pointer,
                    format!(
                        "Function '{raw_name}' cannot be called by renderer (allowedCallers is agentOnly)"
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        } else if options.caller_role == CallerRole::Agent
            && fn_def.allowed_callers == AllowedCallers::RendererOnly
        {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    pointer,
                    format!(
                        "Function '{raw_name}' cannot be called by agent (allowedCallers is rendererOnly)"
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        }
        let call_val = Value::Object(call.clone());
        for e in validate_value_against_schema(
            &call_val,
            &fn_def.schema,
            Some(&target_catalog.definition),
            pointer,
            Some(FUNCTION_CALL_EXTRA_KEYS),
        ) {
            errors.push(e.with_opt_surface_id(surface_id));
        }
    } else if !options.allow_unknown_elements {
        errors.push(
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                format!(
                    "Unrecognized function '{raw_name}' in catalog '{}'",
                    target_catalog.catalog_id
                ),
            )
            .with_opt_surface_id(surface_id),
        );
    }

    if let Some(args_val) = call.get("args").filter(|v| v.is_object()) {
        validate_nested_calls_and_paths(args_val, &join_pointer(pointer, "args"), options, errors);
    }
}

fn validate_nested_calls_and_paths(
    value: &Value,
    pointer: &str,
    options: &ValidateFunctionCallOptions<'_>,
    errors: &mut Vec<CoreError>,
) {
    if let Some(arr) = value.as_array() {
        for (i, item) in arr.iter().enumerate() {
            validate_nested_calls_and_paths(item, &join_index(pointer, i), options, errors);
        }
        return;
    }
    let Some(map) = value.as_object() else {
        return;
    };

    if map.contains_key("@call") {
        validate_v1_function_call(map, pointer, options, errors);
        return;
    }

    if let Some(raw_path_val) = map.get("@path") {
        if let Some(raw_path) = raw_path_val.as_str() {
            if !is_relaxed_data_path(raw_path) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::InvalidPointer,
                        join_pointer(pointer, "@path"),
                        format!("Invalid path syntax: '{raw_path}'"),
                    )
                    .with_opt_surface_id(options.surface_id),
                );
            } else if let Some(forbidden) = find_forbidden_data_path_segment(raw_path) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::ForbiddenPathSegment,
                        join_pointer(pointer, "@path"),
                        format!("Forbidden path segment '{forbidden}' in path '{raw_path}'"),
                    )
                    .with_opt_surface_id(options.surface_id),
                );
            }
        }
        return;
    }

    for (k, child) in map {
        if is_single_at_key(k) {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    join_pointer(pointer, k),
                    format!("Unknown reserved '@' directive key \"{k}\""),
                )
                .with_opt_surface_id(options.surface_id),
            );
            continue;
        }
        validate_nested_calls_and_paths(child, &join_pointer(pointer, k), options, errors);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn surface_validator_strict_rejects_theme_and_permissive_drops_theme() {
        let mut catalogs = CatalogRegistry::new();
        catalogs
            .register_json(&json!({
                "catalogId": "example.org/basic/v1",
                "protocolVersion": "1.0",
                "components": {
                    "Text": {
                        "type": "object",
                        "properties": {
                            "component": { "const": "Text" },
                            "text": { "$ref": "common_types.json#/$defs/DynamicString" }
                        },
                        "required": ["component", "text"]
                    }
                }
            }))
            .expect("catalog registers");

        let batch = vec![json!({
            "version": "1.0",
            "createSurface": {
                "surfaceId": "s1",
                "catalogId": "example.org/basic/v1",
                "theme": { "primaryColor": "#FF00AA" },
                "components": [
                    { "id": "root", "component": "Text", "text": "Theme Independent v1.0" }
                ]
            }
        })];

        let mut strict = SurfaceValidator::new(
            catalogs.clone(),
            ValidationConfig::strict(),
            AdmissionPolicy::a2ui_default(),
        );
        let errs = strict
            .process_batch(&batch, ValidationMode::TwoStage, true)
            .expect_err("strict validator rejects theme");
        assert_eq!(errs[0].code, ErrorCode::SchemaInvalid);
        assert_eq!(errs[0].pointer, "/0/createSurface/theme");

        let mut permissive = SurfaceValidator::new(
            catalogs,
            ValidationConfig::permissive(),
            AdmissionPolicy::a2ui_default(),
        )
        .with_strict_mode(false);
        let rev = permissive
            .process_batch(&batch, ValidationMode::TwoStage, true)
            .expect("permissive validator drops theme with zero errors");
        assert_eq!(rev, 1);
        assert!(permissive.has_surface("s1"));
    }

    fn test_catalogs() -> CatalogRegistry {
        let mut catalogs = CatalogRegistry::new();
        catalogs
            .register_json(&json!({
                "catalogId": "example.org/test/v1",
                "protocolVersion": "1.0",
                "components": {
                    "Column": {
                        "type": "object",
                        "properties": {
                            "component": { "const": "Column" },
                            "children": { "$ref": "common_types.json#/$defs/ChildList" }
                        },
                        "required": ["component", "children"]
                    },
                    "Text": {
                        "type": "object",
                        "properties": {
                            "component": { "const": "Text" },
                            "text": { "$ref": "common_types.json#/$defs/DynamicString" }
                        },
                        "required": ["component", "text"]
                    }
                },
                "functions": {
                    "fmt": {
                        "type": "object",
                        "returnType": "string",
                        "properties": {
                            "@call": { "const": "fmt" },
                            "args": {
                                "type": "object",
                                "properties": { "v": { "type": "string" } },
                                "required": ["v"],
                                "additionalProperties": false
                            }
                        },
                        "required": ["@call", "args"]
                    }
                }
            }))
            .expect("catalog registers");
        catalogs
    }

    #[test]
    fn prepared_batch_rollback_vs_commit_and_wrapper_rejection() {
        let catalogs = test_catalogs();
        let mut validator = SurfaceValidator::new(
            catalogs,
            ValidationConfig::strict(),
            AdmissionPolicy::a2ui_default(),
        );

        let wrapped = json!({
            "messages": [{
                "version": "1.0",
                "createSurface": { "surfaceId": "s1", "catalogId": "example.org/test/v1" }
            }]
        });
        let err = validator
            .prepare_batch_value(&wrapped, ValidationMode::TwoStage, true, None)
            .unwrap_err();
        assert_eq!(err[0].code, ErrorCode::SchemaInvalid);
        assert!(!validator.has_surface("s1"));

        let flat = json!([{
            "version": "1.0",
            "createSurface": {
                "surfaceId": "s1",
                "catalogId": "example.org/test/v1",
                "components": [{ "id": "root", "component": "Text", "text": "Hi" }]
            }
        }]);
        let prepared = validator
            .prepare_batch_value(&flat, ValidationMode::TwoStage, true, None)
            .expect("prepare succeeds");
        assert_eq!(prepared.next_rev(), 1);
        assert!(prepared.has_surface("s1"));
        // Before commit (and if dropped): validator state unchanged
        assert!(!validator.has_surface("s1"));
        assert_eq!(validator.last_rev(), 0);
        drop(prepared);
        assert!(!validator.has_surface("s1"));
        assert_eq!(validator.last_rev(), 0);

        // Prepare and commit
        let prepared = validator
            .prepare_batch_value(&flat, ValidationMode::TwoStage, true, None)
            .expect("prepare succeeds");
        let stale = prepared.clone();
        let rev = validator.commit_prepared(prepared).expect("fresh commit");
        assert_eq!(rev, 1);
        assert!(validator.has_surface("s1"));
        assert_eq!(validator.surface_component_ids("s1"), vec!["root"]);

        // A snapshot prepared before that commit must not replace the newer state.
        let err = validator.commit_prepared(stale).unwrap_err();
        assert_eq!(err.code, ErrorCode::StaleRevision);
        assert_eq!(validator.last_rev(), 1);
    }

    #[test]
    fn per_call_validation_config_override_is_scoped_to_call() {
        let catalogs = test_catalogs();
        let mut validator = SurfaceValidator::new(
            catalogs,
            ValidationConfig::strict(),
            AdmissionPolicy::a2ui_default(),
        );
        let orphan_batch = json!([{
            "version": "1.0",
            "createSurface": {
                "surfaceId": "s_orphan",
                "catalogId": "example.org/test/v1",
                "components": [
                    { "id": "root", "component": "Text", "text": "Root" },
                    { "id": "loose", "component": "Text", "text": "Orphan" }
                ]
            }
        }]);

        // Strict default rejects orphan
        assert!(
            validator
                .prepare_batch_value(&orphan_batch, ValidationMode::TwoStage, true, None)
                .is_err()
        );

        // Per-call override allowing orphans succeeds
        let allow_orphans = ValidationConfig {
            allow_orphan_components: true,
            ..ValidationConfig::strict()
        };
        let prepared = validator
            .prepare_batch_value(
                &orphan_batch,
                ValidationMode::TwoStage,
                true,
                Some(allow_orphans),
            )
            .expect("call_config allows orphan for this call");
        validator.commit_prepared(prepared).expect("fresh commit");
        assert_eq!(validator.surface_component_ids("s_orphan"), vec!["loose", "root"]);

        // Subsequent call without override still enforces strict default_config
        let orphan_batch_2 = json!([{
            "version": "1.0",
            "createSurface": {
                "surfaceId": "s_orphan_2",
                "catalogId": "example.org/test/v1",
                "components": [
                    { "id": "root", "component": "Text", "text": "Root" },
                    { "id": "loose2", "component": "Text", "text": "Orphan" }
                ]
            }
        }]);
        assert!(
            validator
                .prepare_batch_value(&orphan_batch_2, ValidationMode::TwoStage, true, None)
                .is_err()
        );
    }

    #[test]
    fn same_batch_forward_refs_and_out_of_order_root() {
        let catalogs = test_catalogs();
        let forward_ref_batch = vec![
            json!({
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "s_fwd",
                    "catalogId": "example.org/test/v1",
                    "components": [{ "id": "root", "component": "Column", "children": ["c1"] }]
                }
            }),
            json!({
                "version": "1.0",
                "updateComponents": {
                    "surfaceId": "s_fwd",
                    "components": [{ "id": "c1", "component": "Text", "text": "Leaf" }]
                }
            }),
        ];
        let out_of_order_root_batch = vec![
            json!({
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "s_ooo",
                    "catalogId": "example.org/test/v1",
                    "components": [{ "id": "leaf", "component": "Text", "text": "Leaf" }]
                }
            }),
            json!({
                "version": "1.0",
                "updateComponents": {
                    "surfaceId": "s_ooo",
                    "components": [{ "id": "root", "component": "Column", "children": ["leaf"] }]
                }
            }),
        ];

        let mut two_stage = SurfaceValidator::new(
            catalogs.clone(),
            ValidationConfig::strict(),
            AdmissionPolicy::a2ui_default(),
        );
        let mut live = two_stage.clone();
        let mut stream = StreamingSurfaceSession::new(&live, "s_fwd");
        stream.push_message(forward_ref_batch[0].clone()).unwrap();
        assert!(stream.preview().is_none());
        stream.push_message(forward_ref_batch[1].clone()).unwrap();
        assert_eq!(stream.preview().unwrap().components.len(), 2);
        assert!(!live.has_surface("s_fwd"));
        assert_eq!(stream.finish(&mut live).unwrap(), 1);
        assert_eq!(live.surface_component_ids("s_fwd"), ["c1", "root"]);

        let mut incomplete = StreamingSurfaceSession::new(&live, "s_fwd");
        incomplete
            .push_message(json!({
                "version": "1.0", "updateComponents": {"surfaceId": "s_fwd",
                    "components": [{"id":"root", "component":"Column", "children":["c1","absent"]}]}
            }))
            .unwrap();
        assert_eq!(
            incomplete.finish(&mut live).unwrap_err()[0].code,
            ErrorCode::DanglingReference
        );
        assert_eq!(live.last_rev(), 1);
        live.check_integrity().unwrap();

        two_stage
            .process_batch(&forward_ref_batch, ValidationMode::TwoStage, true)
            .expect("TwoStage accepts same-batch forward ref");
        two_stage
            .process_batch(&out_of_order_root_batch, ValidationMode::TwoStage, true)
            .expect("TwoStage accepts out-of-order root");

        let mut strict_msg = SurfaceValidator::new(
            catalogs,
            ValidationConfig::strict(),
            AdmissionPolicy::a2ui_default(),
        );
        assert_eq!(
            strict_msg
                .process_batch(&forward_ref_batch, ValidationMode::SingleMessageStrict, true)
                .unwrap_err()[0]
                .code,
            ErrorCode::DanglingReference
        );
        assert_eq!(
            strict_msg
                .process_batch(
                    &out_of_order_root_batch,
                    ValidationMode::SingleMessageStrict,
                    true
                )
                .unwrap_err()[0]
                .code,
            ErrorCode::MissingRoot
        );
    }

    #[test]
    fn stream_rejects_empty_foreign_and_out_of_scope_messages() {
        let mut live = SurfaceValidator::new(
            test_catalogs(),
            ValidationConfig::strict(),
            AdmissionPolicy::a2ui_default(),
        );
        let mut stream = StreamingSurfaceSession::new(&live, "s");
        stream.push_message(json!({
            "version": "1.0", "createSurface": {"surfaceId": "s", "catalogId": "example.org/test/v1"}
        })).unwrap();
        assert!(stream.preview().is_none());
        assert_eq!(
            stream.finish(&mut live).unwrap_err()[0].code,
            ErrorCode::MissingRoot
        );

        for invalid in [
            json!({"version":"1.0","createSurface":{"surfaceId":"other","catalogId":"example.org/test/v1"}}),
            json!({"version":"1.0","deleteSurface":{"surfaceId":"s"}}),
        ] {
            let mut stream = StreamingSurfaceSession::new(&live, "s");
            assert!(stream.push_message(invalid).is_err());
            assert!(stream.finish(&mut live).is_err());
        }
        assert_eq!(live.last_rev(), 0);
    }

    #[test]
    fn stream_preserves_policy_and_rejects_stale_or_foreign_commits() {
        let mut live = SurfaceValidator::new(
            test_catalogs(),
            ValidationConfig::strict(),
            AdmissionPolicy {
                max_messages: Some(1),
                ..AdmissionPolicy::a2ui_default()
            },
        );
        let start = || {
            json!({"version":"1.0","createSurface":{
                "surfaceId":"s", "catalogId":"example.org/test/v1",
                "components":[{"id":"root","component":"Text","text":"draft"}]
            }})
        };
        let mut limited = StreamingSurfaceSession::new(&live, "s");
        limited.push_message(start()).unwrap();
        assert_eq!(
            limited.push_message(start()).unwrap_err()[0].code,
            ErrorCode::MaxMessagesExceeded
        );
        assert!(limited.preview().is_none());
        assert!(limited.finish(&mut live).is_err());

        let mut foreign = SurfaceValidator::new(
            test_catalogs(),
            ValidationConfig::strict(),
            AdmissionPolicy::a2ui_default(),
        );
        let mut stream = StreamingSurfaceSession::new(&live, "s");
        stream.push_message(start()).unwrap();
        assert_eq!(
            stream.finish(&mut foreign).unwrap_err()[0].code,
            ErrorCode::StaleRevision
        );
        assert!(!foreign.has_surface("s"));

        let mut stale = StreamingSurfaceSession::new(&live, "s");
        stale.push_message(start()).unwrap();
        live.process_batch(&[start()], ValidationMode::TwoStage, true)
            .unwrap();
        assert_eq!(
            stale.finish(&mut live).unwrap_err()[0].code,
            ErrorCode::StaleRevision
        );
        assert_eq!(live.last_rev(), 1);
    }

    #[test]
    fn validate_v1_component_with_options_captures_text_on_ok_and_err() {
        use crate::schema::StringMatchKind;

        let catalogs = test_catalogs();
        let policy = AdmissionPolicy::a2ui_default();
        let opts = ValidateComponentOptions {
            catalogs: &catalogs,
            surface_default_catalog_id: Some("example.org/test/v1"),
            config: ValidationConfig::strict(),
            policy: &policy,
            surface_id: Some("s1"),
            pointer: "/components/0",
            collect_text: true,
        };

        let ok = validate_v1_component_with_options(
            &json!({"id": "t1", "component": "Text", "text": "Hello"}),
            &opts,
        )
        .expect("valid component");
        let matches = ok.text_matches.expect("text_matches populated on Ok");
        assert!(matches.iter().any(|m| {
            m.pointer == "/components/0/text" && m.kind == StringMatchKind::String
        }));

        let fail = validate_v1_component_with_options(
            &json!({"id": "t1", "component": "Text", "text": 42}),
            &opts,
        )
        .expect_err("invalid DynamicString fails");
        let fail_matches = fail.text_matches.expect("text_matches preserved on Err");
        assert!(fail_matches.iter().any(|m| {
            m.pointer == "/components/0/text" && m.kind == StringMatchKind::NonStringText
        }));
    }

    #[test]
    fn validate_v1_function_call_catalog_id_and_default_caller_diagnostics() {
        let catalogs = test_catalogs();

        // Explicit empty catalogId -> "Catalog not found: \"\""
        let mut errs = Vec::new();
        let empty_cat_call = json!({"@call": "fmt", "catalogId": "", "args": {"v": "x"}});
        validate_v1_function_call(
            empty_cat_call.as_object().unwrap(),
            "/0",
            &ValidateFunctionCallOptions {
                catalogs: &catalogs,
                surface_default_catalog_id: Some("example.org/test/v1"),
                allow_unknown_elements: false,
                caller_role: CallerRole::Renderer,
                surface_id: Some("s1"),
            },
            &mut errs,
        );
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].code, ErrorCode::CatalogNotInstalled);
        assert_eq!(errs[0].message, "Catalog not found: \"\"");

        // Omitted catalogId on surface with no default -> "... has no default catalogId"
        let mut errs = Vec::new();
        let no_default_call = json!({"@call": "fmt", "args": {"v": "x"}});
        validate_v1_function_call(
            no_default_call.as_object().unwrap(),
            "/0",
            &ValidateFunctionCallOptions {
                catalogs: &catalogs,
                surface_default_catalog_id: None,
                allow_unknown_elements: false,
                caller_role: CallerRole::Renderer,
                surface_id: Some("s1"),
            },
            &mut errs,
        );
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].code, ErrorCode::CatalogNotInstalled);
        assert!(errs[0].message.contains("has no default catalogId"));

        // Omitted allowedCallers defaults to RendererOnly -> Agent caller rejected!
        let mut errs = Vec::new();
        let agent_call =
            json!({"@call": "fmt", "catalogId": "example.org/test/v1", "args": {"v": "x"}});
        validate_v1_function_call(
            agent_call.as_object().unwrap(),
            "/0",
            &ValidateFunctionCallOptions {
                catalogs: &catalogs,
                surface_default_catalog_id: None,
                allow_unknown_elements: false,
                caller_role: CallerRole::Agent,
                surface_id: Some("s1"),
            },
            &mut errs,
        );
        assert_eq!(errs.len(), 1);
        assert!(errs[0].message.contains("rendererOnly"));
    }
}
