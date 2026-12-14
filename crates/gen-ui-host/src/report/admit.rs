//! 7-stage report/card Host admission pipeline (`admit_report_submission`).

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::policy::ValidationConfig;
use serde_json::{Map, Value};

use crate::admission::{ComponentInstance, RegisteredCatalog, component_catalog_id, component_type};
use crate::error::{AdmissionError, AdmissionErrorCode};
use crate::host_binding::{
    AdmitHooks, AdmitOptions, CatalogPolicy, HostBoundIdentity, Presentation, PriorSurfaceState,
    admit_model_submission, check_model_channel_members, parse_host_binding_path,
    snapshot_validator_key,
};
use crate::presentation::{
    PresentationPolicy, TurnQuotaTracker, check_payload_bytes_limit, check_presentation_components,
    check_surface_structural_limits, is_narrative_or_callout_component, resolve_report_role_sets,
};
use crate::report::citations::{
    collect_mounted_component_ids, validate_citations_and_evidence_numbers,
};
use crate::report::filter_select::{check_filter_empty_containers, validate_filter_declarations};
use crate::report::{
    BlockAttemptRecord, EvidenceNumber, EvidenceProjectionResult, NumberCheckResult,
    NumberCheckScope, PriorReportSurfaceState, ReportBindingRecord, ReportError, ReportErrorCode,
};
use crate::upgrade::BlockStatus;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaMode {
    Create,
    Edit,
}

pub struct ReportAdmitOptions<'a> {
    pub default_catalog_id: &'a str,
    pub catalogs: &'a BTreeMap<String, RegisteredCatalog>,
    pub policy: &'a PresentationPolicy,
    pub profile_enabled: bool,
    pub catalog_policy: Option<&'a CatalogPolicy>,
    pub trusted_sources: Option<&'a BTreeSet<String>>,
    pub prior: Option<&'a PriorReportSurfaceState>,
    pub validation_config: ValidationConfig,
    pub turn_quota: Option<&'a TurnQuotaTracker>,
    pub quota_mode: QuotaMode,
}

pub type DeriveStatusFn<'a> = &'a mut dyn FnMut(&str, &Value, &str, &str) -> BlockStatus;
pub type ExtractEvidenceFn<'a> = &'a mut dyn FnMut(&str, &Value) -> Vec<EvidenceNumber>;
pub type ProjectEvidenceFn<'a> = &'a mut dyn FnMut(&[EvidenceNumber]) -> EvidenceProjectionResult;
pub type NumberComparatorFn<'a> = &'a mut dyn FnMut(&NumberCheckScope) -> NumberCheckResult;

#[derive(Default)]
pub struct ReportAdmitHooks<'a> {
    pub resolver: Option<crate::host_binding::BindingResolverFn<'a>>,
    pub has_adapter: Option<&'a dyn Fn(&str) -> bool>,
    pub validate_snapshot: Option<crate::host_binding::SnapshotValidatorFn<'a>>,
    pub derive_status: Option<DeriveStatusFn<'a>>,
    pub extract_evidence: Option<ExtractEvidenceFn<'a>>,
    pub project_snapshot: Option<crate::host_binding::SnapshotProjectorFn<'a>>,
    pub project_evidence: Option<ProjectEvidenceFn<'a>>,
    pub check_text: Option<crate::host_binding::CheckTextFn<'a>>,
    pub number_comparator: Option<NumberComparatorFn<'a>>,
}

#[derive(Debug, Clone)]
pub struct ReportAdmitSuccess {
    pub components: Vec<ComponentInstance>,
    pub bindings: BTreeMap<String, ReportBindingRecord>,
    pub host_bound_by_component_id: BTreeMap<String, HostBoundIdentity>,
    pub status_by_component_id: BTreeMap<String, BlockStatus>,
    pub new_binding_count: usize,
}

pub type ReportAdmitResult = Result<ReportAdmitSuccess, Vec<ReportError>>;

fn preflight_count_candidate_blocks_and_new_bindings(
    submission: &Value,
    options: &ReportAdmitOptions<'_>,
) -> Option<(usize, usize)> {
    let raw_components = submission.as_object()?.get("components")?.as_array()?;
    let mut host_bound_count = 0usize;
    let mut new_bindings = BTreeSet::new();

    for raw in raw_components {
        let Some(comp) = raw.as_object() else {
            continue;
        };
        let Some(cname) = component_type(comp) else {
            continue;
        };
        let cat_id = component_catalog_id(comp, options.default_catalog_id);
        let Some(hb) = options
            .catalogs
            .get(cat_id)
            .and_then(|c| c.components.get(cname))
            .and_then(|d| d.host_bound.as_ref())
            .filter(|hb| hb.host_bound)
        else {
            continue;
        };
        host_bound_count += 1;

        if let Some(path_str) = comp
            .get(&hb.data_prop)
            .and_then(Value::as_object)
            .and_then(|o| o.get("@path"))
            .and_then(Value::as_str)
            && let Ok(name) = parse_host_binding_path(path_str)
            && !options
                .prior
                .is_some_and(|p| p.bindings.contains_key(&name))
        {
            new_bindings.insert(name);
        }
    }

    Some((host_bound_count, new_bindings.len()))
}

fn parse_citation_pointer(ptr: &str) -> Option<(usize, usize)> {
    let rest = ptr.strip_prefix("/components/")?;
    let (comp_str, tail) = rest.split_once("/citations/")?;
    if tail.contains('/') {
        return None;
    }
    Some((comp_str.parse().ok()?, tail.parse().ok()?))
}

fn reclassify_citation_topology_errors(
    errors: Vec<AdmissionError>,
    submission: &Value,
    options: &ReportAdmitOptions<'_>,
) -> Vec<ReportError> {
    let raw_components = if options.policy.presentation == Presentation::Report {
        submission
            .as_object()
            .and_then(|o| o.get("components"))
            .and_then(Value::as_array)
    } else {
        None
    };
    let Some(raw_components) = raw_components else {
        return errors.into_iter().map(ReportError::from).collect();
    };
    let roles = resolve_report_role_sets(options.policy.report_roles.as_ref());

    errors
        .into_iter()
        .map(|e| {
            if e.code == AdmissionErrorCode::SchemaInvalid
                && let Some((comp_idx, cite_idx)) = parse_citation_pointer(&e.pointer)
                && let Some(comp) = raw_components.get(comp_idx).and_then(Value::as_object)
                && let Some(cname) = component_type(comp)
            {
                let cat_id = component_catalog_id(comp, options.default_catalog_id);
                if is_narrative_or_callout_component(cat_id, cname, &roles)
                    && comp
                        .get("citations")
                        .and_then(Value::as_array)
                        .and_then(|c| c.get(cite_idx))
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                {
                    return ReportError::new(
                        ReportErrorCode::CitationInvalid,
                        e.pointer,
                        e.message,
                    );
                }
            }
            ReportError::from(e)
        })
        .collect()
}

/// Full 7-stage report/card Host admission pipeline.
pub fn admit_report_submission(
    submission: &Value,
    options: &ReportAdmitOptions<'_>,
    hooks: &mut ReportAdmitHooks<'_>,
) -> ReportAdmitResult {
    let profile_enabled = options.profile_enabled;
    let policy = options.policy;

    // 1. Model channel allow-list, payload size, presentation allow-list, and pre-resolution quota.
    let channel_errors = check_model_channel_members(submission, options.catalog_policy);
    if !channel_errors.is_empty() {
        return Err(channel_errors.into_iter().map(ReportError::from).collect());
    }

    if let Some(size_err) = check_payload_bytes_limit(submission, policy, "") {
        return Err(vec![size_err.into()]);
    }

    if let Some(raw_components) = submission
        .as_object()
        .and_then(|o| o.get("components"))
        .and_then(Value::as_array)
    {
        if let Some(max_c) = policy.limits.max_components
            && raw_components.len() > max_c
        {
            return Err(vec![ReportError::new(
                ReportErrorCode::LimitExceeded,
                "/components",
                format!(
                    "Component count {} exceeds {} limit ({max_c})",
                    raw_components.len(),
                    policy.presentation.as_str()
                ),
            )]);
        }

        if raw_components.iter().all(Value::is_object) {
            let comps: Vec<ComponentInstance> = raw_components
                .iter()
                .filter_map(|v| v.as_object().cloned())
                .collect();
            let pre_errs = check_presentation_components(
                &comps,
                options.catalogs,
                options.default_catalog_id,
                policy,
            );
            if !pre_errs.is_empty() {
                return Err(pre_errs.into_iter().map(ReportError::from).collect());
            }
        }

        if profile_enabled
            && let Some((hb_count, new_binding_count)) =
                preflight_count_candidate_blocks_and_new_bindings(submission, options)
        {
            if let Some(max_hb) = policy.limits.max_host_bound_blocks
                && hb_count > max_hb
            {
                return Err(vec![ReportError::new(
                    ReportErrorCode::LimitExceeded,
                    "/components",
                    format!(
                        "Host-bound block count {hb_count} exceeds {} limit ({max_hb})",
                        policy.presentation.as_str()
                    ),
                )]);
            }

            if let Some(tq) = options.turn_quota {
                let q_err = match options.quota_mode {
                    QuotaMode::Edit => tq.check_edit(policy, new_binding_count),
                    QuotaMode::Create => tq.check_create(policy, new_binding_count),
                };
                if let Some(err) = q_err {
                    return Err(vec![err.into()]);
                }
            } else if let Some(max_nb) = policy.limits.max_new_bindings_per_turn
                && new_binding_count > max_nb
            {
                return Err(vec![ReportError::new(
                    ReportErrorCode::QuotaExceeded,
                    "/bindings",
                    format!(
                        "New bindings count {new_binding_count} exceeds {} maxNewBindingsPerTurn ({max_nb})",
                        policy.presentation.as_str()
                    ),
                )]);
            }
        }
    }

    // 2. Delegate strict A2UI v1.0 + D3 profile admission.
    let core_prior = options.prior.map(|p| PriorSurfaceState {
        components: p.components.clone(),
        bindings: p
            .bindings
            .iter()
            .map(|(name, rec)| (name.clone(), rec.to_admitted()))
            .collect(),
        host_bound_identities: p.host_bound_identities.clone(),
        retired_host_bound_ids: p.retired_host_bound_ids.clone(),
    });

    let mut deferred_cfg = options.validation_config;
    deferred_cfg.allow_orphan_components = true;

    let admit_opts = AdmitOptions {
        default_catalog_id: options.default_catalog_id,
        catalogs: options.catalogs,
        presentation: policy.presentation,
        profile_enabled,
        policy: options.catalog_policy,
        trusted_sources: options.trusted_sources,
        prior: core_prior.as_ref(),
        validation_config: deferred_cfg,
    };

    let mut admit_hooks = AdmitHooks {
        resolver: hooks.resolver.take(),
        validate_snapshot: hooks.validate_snapshot.take(),
        has_snapshot_validator: hooks.has_adapter,
        project_snapshot: hooks.project_snapshot.take(),
        on_before_text_check: None,
        check_text: hooks.check_text.take(),
    };

    let admit_res = admit_model_submission(submission, &admit_opts, &mut admit_hooks);
    hooks.resolver = admit_hooks.resolver;
    hooks.validate_snapshot = admit_hooks.validate_snapshot;
    hooks.project_snapshot = admit_hooks.project_snapshot;
    hooks.check_text = admit_hooks.check_text;

    let admitted = match admit_res {
        Ok(ok) => ok,
        Err(errs) => {
            return Err(reclassify_citation_topology_errors(errs, submission, options));
        }
    };

    // 3. Presentation allow-list & structural limits.
    let mut presentation_errors: Vec<ReportError> = check_presentation_components(
        &admitted.components,
        options.catalogs,
        options.default_catalog_id,
        policy,
    )
    .into_iter()
    .map(ReportError::from)
    .collect();
    presentation_errors.extend(
        check_surface_structural_limits(
            &admitted.components,
            options.catalogs,
            options.default_catalog_id,
            policy,
        )
        .into_iter()
        .map(ReportError::from),
    );
    if !presentation_errors.is_empty() {
        return Err(presentation_errors);
    }

    // 4. Filter declarations & D6 `filter_empty_container`.
    let mounted_ids = collect_mounted_component_ids(
        &admitted.components,
        options.catalogs,
        options.default_catalog_id,
    );
    let filter_errors = validate_filter_declarations(
        &admitted.components,
        &mounted_ids,
        options.catalogs,
        options.default_catalog_id,
        policy,
    );
    if !filter_errors.is_empty() {
        return Err(filter_errors);
    }
    let empty_errors = check_filter_empty_containers(
        &admitted.components,
        options.catalogs,
        options.default_catalog_id,
        policy,
    );
    if !empty_errors.is_empty() {
        return Err(empty_errors);
    }

    // 5. Materialize binding records preserving prior bindings verbatim.
    let mut bindings: BTreeMap<String, ReportBindingRecord> = BTreeMap::new();
    let mut status_by_component_id: BTreeMap<String, BlockStatus> = BTreeMap::new();
    let mut new_binding_count = 0usize;

    for (comp_id, ident) in &admitted.host_bound_by_component_id {
        let core_rec = &admitted.bindings[&ident.binding_name];
        if let Some(prev_rec) = options.prior.and_then(|p| p.bindings.get(&ident.binding_name)) {
            bindings.insert(ident.binding_name.clone(), prev_rec.clone());
            status_by_component_id.insert(comp_id.clone(), prev_rec.status);
        } else {
            new_binding_count += 1;
            let key = snapshot_validator_key(&ident.catalog_id, &ident.component);
            let has_adapter = hooks.has_adapter.is_none_or(|f| f(&key))
                && hooks.derive_status.is_some()
                && hooks.extract_evidence.is_some();
            if !has_adapter {
                return Err(vec![ReportError::new(
                    ReportErrorCode::SnapshotInvalid,
                    format!("/bindings/{}", ident.binding_name),
                    format!("No domain adapter registered for {key}"),
                )]);
            }
            let status = hooks.derive_status.as_deref_mut().unwrap()(
                &key,
                &core_rec.snapshot_root,
                comp_id,
                &ident.binding_name,
            );
            let evidence = if status == BlockStatus::Ready {
                let rows = hooks.extract_evidence.as_deref_mut().unwrap()(
                    &key,
                    &core_rec.snapshot_root,
                );
                match hooks.project_evidence.as_deref_mut() {
                    Some(proj) => match proj(&rows) {
                        EvidenceProjectionResult::Ok { value } => value,
                        EvidenceProjectionResult::Err { error } => {
                            return Err(vec![ReportError::new(
                                ReportErrorCode::SnapshotInvalid,
                                format!("/bindings/{}", ident.binding_name),
                                format!("Binding \"{}\" evidence {error}", ident.binding_name),
                            )]);
                        }
                    },
                    None => rows,
                }
            } else {
                Vec::new()
            };

            let record = ReportBindingRecord {
                binding_name: core_rec.binding_name.clone(),
                component_type: core_rec.component_type.clone(),
                catalog_id: core_rec.catalog_id.clone(),
                source_id: core_rec.source_id.clone(),
                snapshot_root: core_rec.snapshot_root.clone(),
                digest: core_rec.digest.clone(),
                status,
                attempts: vec![BlockAttemptRecord {
                    attempt_id: "a1".to_owned(),
                    status,
                    digest: Some(core_rec.digest.clone()),
                    failure_code: None,
                }],
                evidence,
            };
            bindings.insert(ident.binding_name.clone(), record);
            status_by_component_id.insert(comp_id.clone(), status);
        }
    }

    // Re-verify exact new binding count against quota.
    if let Some(tq) = options.turn_quota {
        let q_err = match options.quota_mode {
            QuotaMode::Edit => tq.check_edit(policy, new_binding_count),
            QuotaMode::Create => tq.check_create(policy, new_binding_count),
        };
        if let Some(err) = q_err {
            return Err(vec![err.into()]);
        }
    } else if let Some(max_nb) = policy.limits.max_new_bindings_per_turn
        && new_binding_count > max_nb
    {
        return Err(vec![ReportError::new(
            ReportErrorCode::QuotaExceeded,
            "/bindings",
            format!(
                "New bindings count {new_binding_count} exceeds {} maxNewBindingsPerTurn ({max_nb})",
                policy.presentation.as_str()
            ),
        )]);
    }

    // 6. Citations, strict orphan check, and evidence number checks.
    let cite_errors = match hooks.number_comparator.as_deref_mut() {
        Some(cmp_fn) => validate_citations_and_evidence_numbers(
            &admitted.components,
            &mounted_ids,
            options.catalogs,
            options.default_catalog_id,
            policy,
            profile_enabled,
            &bindings,
            &admitted.host_bound_by_component_id,
            Some(|scope: &NumberCheckScope| cmp_fn(scope)),
            options.validation_config.allow_orphan_components,
        ),
        None => validate_citations_and_evidence_numbers(
            &admitted.components,
            &mounted_ids,
            options.catalogs,
            options.default_catalog_id,
            policy,
            profile_enabled,
            &bindings,
            &admitted.host_bound_by_component_id,
            None::<fn(&NumberCheckScope) -> NumberCheckResult>,
            options.validation_config.allow_orphan_components,
        ),
    };
    if !cite_errors.is_empty() {
        return Err(cite_errors);
    }

    // 7. Optional requireReadyBlock & materialized payload byte check.
    if policy.presentation == Presentation::Report
        && policy.limits.require_ready_block == Some(true)
    {
        let has_ready = admitted
            .host_bound_by_component_id
            .iter()
            .any(|(comp_id, ident)| {
                mounted_ids.contains(comp_id)
                    && bindings
                        .get(&ident.binding_name)
                        .is_some_and(|r| r.status == BlockStatus::Ready)
            });
        if !has_ready {
            return Err(vec![ReportError::new(
                ReportErrorCode::NoReadyBlock,
                "/components",
                "Report requires at least one mounted ready Host-bound block",
            )]);
        }
    }

    let mut mat_bindings = Map::new();
    for (name, rec) in &bindings {
        mat_bindings.insert(name.clone(), rec.snapshot_root.clone());
    }
    let mut mat_payload = Map::new();
    mat_payload.insert(
        "components".to_owned(),
        Value::Array(admitted.components.iter().cloned().map(Value::Object).collect()),
    );
    mat_payload.insert("bindings".to_owned(), Value::Object(mat_bindings));
    if let Some(mat_err) = check_payload_bytes_limit(&Value::Object(mat_payload), policy, "") {
        return Err(vec![mat_err.into()]);
    }

    Ok(ReportAdmitSuccess {
        components: admitted.components,
        bindings,
        host_bound_by_component_id: admitted.host_bound_by_component_id,
        status_by_component_id,
        new_binding_count,
    })
}
