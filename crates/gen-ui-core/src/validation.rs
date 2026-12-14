//! Two-stage A2UI v1.0 message validator, surface state manager, and policy submit session.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};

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
    UpdateDataModelPayload, parse_message_with_options, validate_envelope_metadata,
};
use crate::schema::{builtin_common_defs, validate_value_against_schema};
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

/// Stateful A2UI v1.0 validator + surface store supporting two-stage validation,
/// single-message strict validation, atomic rollback, `AdmissionPolicy`, and submit sessions.
#[derive(Debug, Clone)]
pub struct SurfaceValidator {
    catalogs: CatalogRegistry,
    default_config: ValidationConfig,
    policy: AdmissionPolicy,
    parse_options: ParseMessageOptions,
    surfaces: BTreeMap<String, SurfaceState>,
    last_rev: u64,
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

    #[must_use]
    pub fn last_rev(&self) -> u64 {
        self.last_rev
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
                    if working.remove(&payload.surface_id).is_none() {
                        // A2UI v1.0 deleteSurface on unknown surface: check lifecycle.
                        // Upstream validator allows idempotent deleteSurface unless strict session;
                        // note: excelrs rejects deleting non-existent surface only if missing.
                    }
                }
                A2uiMessage::CallRendererFunction(payload) => {
                    self.validate_call_renderer_function(
                        &payload.call_function,
                        &format!("{msg_ptr}/callRendererFunction/callFunction"),
                        payload.surface_id.as_deref(),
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
                    let topo_errs = self.run_surface_topology(surface, self.default_config, true);
                    errors.extend(topo_errs);
                }
            }
            if !errors.is_empty() {
                return Err(errors);
            }
        }

        self.surfaces = working;
        self.last_rev = next_rev;
        Ok(next_rev)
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

        Ok(())
    }

    fn apply_create_surface(
        &self,
        payload: CreateSurfacePayload,
        op_ptr: &str,
        rev: u64,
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
                    format!("Catalog '{cat_id}' is not registered"),
                )
                .with_surface_id(&surface_id),
            );
            return;
        }

        let mut data_model = DataModel::new();
        if let Some(dm) = payload.data_model {
            if !self.policy.allow_data_model_prefill && !dm.is_empty() {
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
            if !self.policy.allow_data_model_prefill && dm.is_empty() {
                errors.push(
                    CoreError::policy(
                        ErrorCode::PrefillForbidden,
                        join_pointer(op_ptr, "dataModel"),
                        "createSurface.dataModel is disallowed when allow_data_model_prefill is false",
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
            self.stage_components(&raw_components, &mut surface, errors);
            if errors.len() > pre_errs {
                return;
            }
            let topo_cfg = if check_strict_now {
                self.default_config
            } else {
                ValidationConfig {
                    allow_unknown_elements: self.default_config.allow_unknown_elements,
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

    fn apply_update_components(
        &self,
        payload: UpdateComponentsPayload,
        op_ptr: &str,
        rev: u64,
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
        let replaced_ids = self.stage_components(&payload.components, &mut candidate, errors);
        if errors.len() > pre_errs {
            return;
        }
        candidate
            .submit_locks
            .reopen_replaced(replaced_ids.iter().map(String::as_str));

        let topo_cfg = if check_strict_now {
            self.default_config
        } else {
            ValidationConfig {
                allow_unknown_elements: self.default_config.allow_unknown_elements,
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
                self.default_config,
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
        validate_v1_function_call(
            call,
            pointer,
            &self.catalogs,
            None,
            self.default_config.allow_unknown_elements,
            CallerRole::Agent,
            surface_id,
            errors,
        );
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
    let Some(map) = raw.as_object() else {
        return Err(vec![
            CoreError::validation(
                ErrorCode::SchemaInvalid,
                pointer,
                "Component must be an object",
            )
            .with_opt_surface_id(surface_id),
        ]);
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
                errors.push(
                    CoreError::validation(
                        ErrorCode::SchemaInvalid,
                        join_pointer(pointer, "@catalogId"),
                        "Component '@catalogId' must be a non-empty string",
                    )
                    .with_opt_surface_id(surface_id),
                );
                return Err(errors);
            }
        }
    } else {
        surface_default_catalog_id
    };

    let Some(cat_id) = target_catalog_id else {
        errors.push(
            CoreError::catalog(
                join_pointer(pointer, "@catalogId"),
                "Component omits '@catalogId' and surface has no default catalogId",
            )
            .with_opt_surface_id(surface_id),
        );
        return Err(errors);
    };

    let Some(target_catalog) = catalogs.get(cat_id) else {
        errors.push(
            CoreError::catalog(
                join_pointer(pointer, "@catalogId"),
                format!("Catalog not found: {cat_id}"),
            )
            .with_opt_surface_id(surface_id),
        );
        return Err(errors);
    };

    if !errors.is_empty() {
        return Err(errors);
    }

    let comp = ComponentInstance::from_object(map, pointer)
        .map_err(|e| vec![e.with_opt_surface_id(surface_id)])?;
    let comp_type = comp_type.expect("validated above");

    // Policy component allow/deny & media/URL ban check (after verifying known component or upfront).
    let def = target_catalog.components.get(comp_type);

    if let Some(meta) = map.get("@metadata") {
        validate_envelope_metadata(
            meta,
            &join_pointer(pointer, "@metadata"),
            surface_id,
            &mut errors,
        );
    }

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
        validate_nested_calls_and_paths(
            a11y,
            &a11y_ptr,
            catalogs,
            surface_default_catalog_id,
            config.allow_unknown_elements,
            CallerRole::Renderer,
            surface_id,
            &mut errors,
        );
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
            validate_nested_calls_and_paths(
                checks,
                &checks_ptr,
                catalogs,
                surface_default_catalog_id,
                config.allow_unknown_elements,
                CallerRole::Renderer,
                surface_id,
                &mut errors,
            );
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
                    catalogs,
                    surface_default_catalog_id,
                    config.allow_unknown_elements,
                    CallerRole::Renderer,
                    surface_id,
                    &mut errors,
                );
            }
        }
        return if errors.is_empty() {
            Ok((comp, target_catalog.catalog_id.clone()))
        } else {
            Err(errors)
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

    // Closed component schema check (unevaluatedProperties: false + envelope keys).
    let closed_schema = json!({
        "allOf": [def.schema],
        "unevaluatedProperties": false
    });
    let extra_keys = if def.checkable {
        COMPONENT_CHECKABLE_ENVELOPE_KEYS
    } else {
        COMPONENT_BASE_ENVELOPE_KEYS
    };
    for e in validate_value_against_schema(
        raw,
        &closed_schema,
        Some(&target_catalog.definition),
        pointer,
        Some(extra_keys),
    ) {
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
            catalogs,
            surface_default_catalog_id,
            config.allow_unknown_elements,
            CallerRole::Renderer,
            surface_id,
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
        Ok((comp, target_catalog.catalog_id.clone()))
    } else {
        Err(errors)
    }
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

#[allow(clippy::too_many_arguments)]
fn validate_v1_function_call(
    call: &Map<String, Value>,
    pointer: &str,
    catalogs: &CatalogRegistry,
    surface_default_catalog_id: Option<&str>,
    allow_unknown_elements: bool,
    caller_role: CallerRole,
    surface_id: Option<&str>,
    errors: &mut Vec<CoreError>,
) {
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
                    format!("Unknown system function '{raw_name}' (only '@index' is defined in A2UI v1.0)"),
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
                    format!("System function '{raw_name}' belongs to no catalog and must not name a catalogId"),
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
                catalogs,
                surface_default_catalog_id,
                allow_unknown_elements,
                caller_role,
                surface_id,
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

    let target_cat_id = if let Some(cid_val) = call.get("catalogId") {
        let Some(cid) = cid_val.as_str() else {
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
        surface_default_catalog_id
    };

    let Some(cat_id) = target_cat_id.filter(|s| !s.is_empty()) else {
        errors.push(
            CoreError::catalog(
                if call.contains_key("catalogId") {
                    join_pointer(pointer, "catalogId")
                } else {
                    pointer.to_owned()
                },
                format!("Function call '{raw_name}' has no resolvable catalogId"),
            )
            .with_opt_surface_id(surface_id),
        );
        return;
    };

    let Some(target_catalog): Option<&RegisteredCatalog> = catalogs.get(cat_id) else {
        errors.push(
            CoreError::catalog(
                if call.contains_key("catalogId") {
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
        if caller_role == CallerRole::Renderer
            && fn_def.allowed_callers == AllowedCallers::AgentOnly
        {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    pointer,
                    format!("Function '{raw_name}' cannot be called by renderer (allowedCallers is agentOnly)"),
                )
                .with_opt_surface_id(surface_id),
            );
        } else if caller_role == CallerRole::Agent
            && fn_def.allowed_callers == AllowedCallers::RendererOnly
        {
            errors.push(
                CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    pointer,
                    format!("Function '{raw_name}' cannot be called by agent (allowedCallers is rendererOnly)"),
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
    } else if !allow_unknown_elements {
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
        validate_nested_calls_and_paths(
            args_val,
            &join_pointer(pointer, "args"),
            catalogs,
            surface_default_catalog_id,
            allow_unknown_elements,
            caller_role,
            surface_id,
            errors,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn validate_nested_calls_and_paths(
    value: &Value,
    pointer: &str,
    catalogs: &CatalogRegistry,
    surface_default_catalog_id: Option<&str>,
    allow_unknown_elements: bool,
    caller_role: CallerRole,
    surface_id: Option<&str>,
    errors: &mut Vec<CoreError>,
) {
    if let Some(arr) = value.as_array() {
        for (i, item) in arr.iter().enumerate() {
            validate_nested_calls_and_paths(
                item,
                &join_index(pointer, i),
                catalogs,
                surface_default_catalog_id,
                allow_unknown_elements,
                caller_role,
                surface_id,
                errors,
            );
        }
        return;
    }
    let Some(map) = value.as_object() else {
        return;
    };

    if map.contains_key("@call") {
        validate_v1_function_call(
            map,
            pointer,
            catalogs,
            surface_default_catalog_id,
            allow_unknown_elements,
            caller_role,
            surface_id,
            errors,
        );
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
                    .with_opt_surface_id(surface_id),
                );
            } else if let Some(forbidden) = find_forbidden_data_path_segment(raw_path) {
                errors.push(
                    CoreError::validation(
                        ErrorCode::ForbiddenPathSegment,
                        join_pointer(pointer, "@path"),
                        format!("Forbidden path segment '{forbidden}' in path '{raw_path}'"),
                    )
                    .with_opt_surface_id(surface_id),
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
                .with_opt_surface_id(surface_id),
            );
            continue;
        }
        validate_nested_calls_and_paths(
            child,
            &join_pointer(pointer, k),
            catalogs,
            surface_default_catalog_id,
            allow_unknown_elements,
            caller_role,
            surface_id,
            errors,
        );
    }
}

#[cfg(test)]
mod tests {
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
}
