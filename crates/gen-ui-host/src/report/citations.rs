//! Citation validity and evidence number checks (ADR-068 D3.5 / D3.6).

use std::collections::{BTreeMap, BTreeSet};

use crate::admission::topology::extract_component_children;
use crate::admission::{
    ComponentInstance, RegisteredCatalog, component_catalog_id, component_id, component_type,
};
use crate::host_binding::{HostBoundIdentity, Presentation, collect_component_text_fields};
use crate::presentation::{
    PresentationPolicy, is_narrative_or_callout_component, resolve_report_role_sets,
};
use crate::report::numbers::{check_scope_with_comparator, default_number_comparator};
use crate::report::{
    EvidenceNumber, NumberCheckResult, NumberCheckScope, NumberCheckScopeKind, PinnedEvidenceBlock,
    ReportBindingRecord, ReportError, ReportErrorCode,
};
use crate::upgrade::BlockStatus;

/// Schema-driven reachability walk from `"root"` across layout child references (excluding `citations`).
#[must_use]
pub fn collect_mounted_component_ids(
    components: &[ComponentInstance],
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
) -> BTreeSet<String> {
    let mut by_id: BTreeMap<&str, &ComponentInstance> = BTreeMap::new();
    for comp in components {
        if let Some(cid) = component_id(comp) {
            by_id.insert(cid, comp);
        }
    }

    let mut mounted = BTreeSet::new();
    if !by_id.contains_key("root") {
        return mounted;
    }

    let mut stack = vec!["root".to_owned()];
    while let Some(id) = stack.pop() {
        if !mounted.insert(id.clone()) {
            continue;
        }
        let Some(&comp) = by_id.get(id.as_str()) else {
            continue;
        };
        let cat_id = component_catalog_id(comp, default_catalog_id);
        let Some(cname) = component_type(comp) else {
            continue;
        };
        let Some(def) = catalogs.get(cat_id).and_then(|c| c.components.get(cname)) else {
            continue;
        };
        for r in extract_component_children(comp, &def.child_refs, "") {
            if r.field_path == "citations" || r.field_path.starts_with("citations[") {
                continue;
            }
            stack.push(r.child_id);
        }
    }
    mounted
}

fn to_pinned_evidence_block(component_id: &str, rec: &ReportBindingRecord) -> PinnedEvidenceBlock {
    PinnedEvidenceBlock {
        component_id: component_id.to_owned(),
        binding_name: rec.binding_name.clone(),
        component_type: rec.component_type.clone(),
        catalog_id: rec.catalog_id.clone(),
        source_id: rec.source_id.clone(),
        snapshot_root: rec.snapshot_root.clone(),
        digest: rec.digest.clone(),
        evidence: rec.evidence.clone(),
    }
}

/// Validates citations, enforces strict orphan refusal after citations, and runs evidence number
/// checks over every schema-governed text field (including filter-hidden `visibleWhen` branches).
#[allow(clippy::too_many_arguments)]
pub fn validate_citations_and_evidence_numbers<F>(
    components: &[ComponentInstance],
    mounted_ids: &BTreeSet<String>,
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
    policy: &PresentationPolicy,
    profile_enabled: bool,
    bindings: &BTreeMap<String, ReportBindingRecord>,
    host_bound_by_component_id: &BTreeMap<String, HostBoundIdentity>,
    mut number_comparator: Option<F>,
    allow_orphan_components: bool,
) -> Vec<ReportError>
where
    F: FnMut(&NumberCheckScope) -> NumberCheckResult,
{
    let mut errors = Vec::new();
    let roles = resolve_report_role_sets(policy.report_roles.as_ref());
    let mut comp_by_id: BTreeMap<&str, &ComponentInstance> = BTreeMap::new();
    for comp in components {
        if let Some(cid) = component_id(comp) {
            comp_by_id.insert(cid, comp);
        }
    }

    let mut citable_ready_by_comp_id: BTreeMap<String, PinnedEvidenceBlock> = BTreeMap::new();
    let mut all_citable_ready_blocks: Vec<PinnedEvidenceBlock> = Vec::new();
    for comp in components {
        let Some(cid) = component_id(comp) else {
            continue;
        };
        if !mounted_ids.contains(cid) {
            continue;
        }
        let cat_id = component_catalog_id(comp, default_catalog_id);
        let Some(cname) = component_type(comp) else {
            continue;
        };
        let Some(def) = catalogs.get(cat_id).and_then(|c| c.components.get(cname)) else {
            continue;
        };
        if !def
            .host_bound
            .as_ref()
            .is_some_and(|hb| hb.host_bound && hb.citable)
        {
            continue;
        }
        let Some(ident) = host_bound_by_component_id.get(cid) else {
            continue;
        };
        let Some(rec) = bindings.get(&ident.binding_name) else {
            continue;
        };
        if rec.status != BlockStatus::Ready {
            continue;
        }
        let pinned = to_pinned_evidence_block(cid, rec);
        citable_ready_by_comp_id.insert(cid.to_owned(), pinned.clone());
        all_citable_ready_blocks.push(pinned);
    }
    let all_citable_evidence: Vec<EvidenceNumber> = all_citable_ready_blocks
        .iter()
        .flat_map(|b| b.evidence.iter().cloned())
        .collect();

    // 1. Validate citations on Narrative / Callout in report presentation.
    let mut cited_blocks_by_comp_id: BTreeMap<String, Vec<PinnedEvidenceBlock>> = BTreeMap::new();
    if policy.presentation == Presentation::Report {
        for (i, comp) in components.iter().enumerate() {
            let cid = component_id(comp).unwrap_or("");
            let cname = component_type(comp).unwrap_or("");
            let cat_id = component_catalog_id(comp, default_catalog_id);
            if !is_narrative_or_callout_component(cat_id, cname, &roles) {
                continue;
            }

            let mut cited_blocks = Vec::new();
            let mut seen_bindings = BTreeSet::new();
            if let Some(citations) = comp.get("citations").and_then(serde_json::Value::as_array) {
                for (c_idx, cited_val) in citations.iter().enumerate() {
                    let cite_ptr = format!("/components/{i}/citations/{c_idx}");
                    let Some(cited_id) = cited_val.as_str() else {
                        errors.push(ReportError::new(
                            ReportErrorCode::CitationInvalid,
                            cite_ptr,
                            format!("Citation \"{cited_val}\" does not refer to a mounted component"),
                        ));
                        continue;
                    };
                    if !mounted_ids.contains(cited_id) {
                        errors.push(ReportError::new(
                            ReportErrorCode::CitationInvalid,
                            cite_ptr,
                            format!("Citation \"{cited_id}\" does not refer to a mounted component"),
                        ));
                        continue;
                    }
                    let cited_comp = comp_by_id.get(cited_id).copied();
                    let cited_def = cited_comp.and_then(|cc| {
                        let ccat = component_catalog_id(cc, default_catalog_id);
                        let ct = component_type(cc)?;
                        catalogs.get(ccat)?.components.get(ct)
                    });
                    if !cited_def
                        .and_then(|d| d.host_bound.as_ref())
                        .is_some_and(|hb| hb.host_bound && hb.citable)
                    {
                        errors.push(ReportError::new(
                            ReportErrorCode::CitationInvalid,
                            cite_ptr,
                            format!("Component \"{cited_id}\" is not a citable Host-bound block"),
                        ));
                        continue;
                    }
                    let rec = host_bound_by_component_id
                        .get(cited_id)
                        .and_then(|ident| bindings.get(&ident.binding_name));
                    if !rec.is_some_and(|r| r.status == BlockStatus::Ready) {
                        let status_str = rec.map_or("missing", |r| r.status.as_str());
                        errors.push(ReportError::new(
                            ReportErrorCode::CitationInvalid,
                            cite_ptr,
                            format!("Cited block \"{cited_id}\" is not ready (status: {status_str})"),
                        ));
                        continue;
                    }
                    if let Some(pinned) = citable_ready_by_comp_id.get(cited_id)
                        && seen_bindings.insert(pinned.binding_name.clone())
                    {
                        cited_blocks.push(pinned.clone());
                    }
                }
            }
            cited_blocks_by_comp_id.insert(cid.to_owned(), cited_blocks);
        }
    }

    // 2. Enforce strict orphan refusal after citations.
    if !allow_orphan_components {
        for (i, comp) in components.iter().enumerate() {
            let cid = component_id(comp).unwrap_or("");
            if !mounted_ids.contains(cid) {
                errors.push(ReportError::new(
                    ReportErrorCode::SchemaInvalid,
                    format!("/components/{i}"),
                    format!("Component '{cid}' is not reachable from 'root'"),
                ));
            }
        }
    }

    if !errors.is_empty() || !profile_enabled {
        return errors;
    }

    // 3. Evidence number checks over every schema-governed text field.
    let fallback_comparator = default_number_comparator();
    for (i, comp) in components.iter().enumerate() {
        let ptr = format!("/components/{i}");
        let cid = component_id(comp).unwrap_or("");
        let cname = component_type(comp).unwrap_or("");
        let cat_id = component_catalog_id(comp, default_catalog_id);
        let Some(catalog) = catalogs.get(cat_id) else {
            continue;
        };
        let Some(def) = catalog.components.get(cname) else {
            continue;
        };

        let (scope_kind, cited, source_blocks, evidence) =
            if def.host_bound.as_ref().is_some_and(|hb| hb.host_bound) {
                let rec = host_bound_by_component_id
                    .get(cid)
                    .and_then(|ident| bindings.get(&ident.binding_name));
                if let Some(r) = rec
                    && r.status == BlockStatus::Ready
                {
                    (
                        Some(NumberCheckScopeKind::OwnBinding),
                        true,
                        vec![to_pinned_evidence_block(cid, r)],
                        r.evidence.clone(),
                    )
                } else {
                    (Some(NumberCheckScopeKind::OwnBinding), true, Vec::new(), Vec::new())
                }
            } else if policy.presentation == Presentation::Report {
                if is_narrative_or_callout_component(cat_id, cname, &roles) {
                    let cited_blocks = cited_blocks_by_comp_id
                        .get(cid)
                        .cloned()
                        .unwrap_or_default();
                    let ev = cited_blocks
                        .iter()
                        .flat_map(|b| b.evidence.iter().cloned())
                        .collect();
                    (Some(NumberCheckScopeKind::Cited), true, cited_blocks, ev)
                } else {
                    (
                        Some(NumberCheckScopeKind::Uncited),
                        false,
                        all_citable_ready_blocks.clone(),
                        all_citable_evidence.clone(),
                    )
                }
            } else {
                (None, false, Vec::new(), Vec::new())
            };

        let Some(scope_kind) = scope_kind else {
            continue;
        };

        let fields = collect_component_text_fields(comp, def, &catalog.definition, &ptr);
        for field in fields {
            let Some(text) = field.value.as_str() else {
                continue;
            };
            let scope = NumberCheckScope {
                text: text.to_owned(),
                pointer: field.pointer.clone(),
                component_id: cid.to_owned(),
                component_type: cname.to_owned(),
                presentation: policy.presentation,
                scope: scope_kind,
                cited,
                evidence: evidence.clone(),
                source_blocks: source_blocks.clone(),
            };
            let result = match number_comparator.as_mut() {
                Some(hook) => hook(&scope),
                None => check_scope_with_comparator(&fallback_comparator, &scope),
            };
            if let NumberCheckResult::Err { reason, .. } = result {
                errors.push(ReportError::new(
                    ReportErrorCode::EvidenceUnsupported,
                    field.pointer,
                    reason,
                ));
            }
        }
    }

    errors
}
