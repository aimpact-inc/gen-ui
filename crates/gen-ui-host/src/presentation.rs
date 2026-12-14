//! Presentation policies (`card` vs `report`), component kind classification,
//! structural limits, and commit-only `TurnQuotaTracker` (ADR-068 D2, D3.6, D5, D6).

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::admission::topology::extract_component_children;
use crate::admission::{
    ComponentInstance, RegisteredCatalog, RegisteredComponent, component_catalog_id, component_id,
    component_type,
};
use crate::error::{PresentationError, PresentationErrorCode};
use crate::host_binding::Presentation;

pub const DEFAULT_LAYOUT_COMPONENTS: &[&str] = &["Column", "Row", "Card", "Tabs", "List"];
pub const DEFAULT_NARRATIVE_COMPONENTS: &[&str] = &["Narrative"];
pub const DEFAULT_CALLOUT_COMPONENTS: &[&str] = &["Callout"];
pub const DEFAULT_FILTER_COMPONENTS: &[&str] = &["FilterBar"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComponentKindClass {
    HostBound,
    ModelFilled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReportRoleSets {
    pub layout: BTreeSet<String>,
    pub narrative: BTreeSet<String>,
    pub callout: BTreeSet<String>,
    pub filter: BTreeSet<String>,
}

impl Default for ReportRoleSets {
    fn default() -> Self {
        Self {
            layout: DEFAULT_LAYOUT_COMPONENTS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            narrative: DEFAULT_NARRATIVE_COMPONENTS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            callout: DEFAULT_CALLOUT_COMPONENTS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            filter: DEFAULT_FILTER_COMPONENTS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartialReportRoleSets {
    #[serde(default)]
    pub layout: Option<BTreeSet<String>>,
    #[serde(default)]
    pub narrative: Option<BTreeSet<String>>,
    #[serde(default)]
    pub callout: Option<BTreeSet<String>>,
    #[serde(default)]
    pub filter: Option<BTreeSet<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentationLimits {
    #[serde(default)]
    pub max_components: Option<usize>,
    #[serde(default)]
    pub max_host_bound_blocks: Option<usize>,
    #[serde(default)]
    pub max_new_bindings_per_turn: Option<usize>,
    #[serde(default)]
    pub max_payload_bytes: Option<usize>,
    #[serde(default)]
    pub max_depth: Option<usize>,
    #[serde(default)]
    pub max_filters: Option<usize>,
    #[serde(default)]
    pub max_filter_options: Option<usize>,
    #[serde(default)]
    pub max_items_per_turn: Option<usize>,
    #[serde(default)]
    pub max_edits_per_turn: Option<usize>,
    #[serde(default)]
    pub max_edits_per_item: Option<usize>,
    #[serde(default)]
    pub max_revs_per_item: Option<usize>,
    #[serde(default)]
    pub max_attempts_per_block: Option<usize>,
    #[serde(default)]
    pub require_ready_block: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentationPolicy {
    pub presentation: Presentation,
    #[serde(default)]
    pub limits: PresentationLimits,
    #[serde(default)]
    pub allowed_components: Option<BTreeSet<String>>,
    #[serde(default)]
    pub report_roles: Option<PartialReportRoleSets>,
}

impl PresentationPolicy {
    /// Validates every configured numeric bound (failing closed with a message matching RangeError).
    pub fn validate(&self) -> Result<(), String> {
        let l = &self.limits;
        check_min("maxComponents", l.max_components, 1)?;
        check_min("maxHostBoundBlocks", l.max_host_bound_blocks, 0)?;
        check_min("maxNewBindingsPerTurn", l.max_new_bindings_per_turn, 0)?;
        check_min("maxPayloadBytes", l.max_payload_bytes, 1)?;
        check_min("maxDepth", l.max_depth, 1)?;
        check_min("maxFilters", l.max_filters, 0)?;
        check_min("maxFilterOptions", l.max_filter_options, 1)?;
        check_min("maxItemsPerTurn", l.max_items_per_turn, 0)?;
        check_min("maxEditsPerTurn", l.max_edits_per_turn, 0)?;
        check_min("maxEditsPerItem", l.max_edits_per_item, 0)?;
        check_min("maxRevsPerItem", l.max_revs_per_item, 1)?;
        check_min("maxAttemptsPerBlock", l.max_attempts_per_block, 1)?;
        Ok(())
    }
}

fn check_min(name: &str, val: Option<usize>, min: usize) -> Result<(), String> {
    if let Some(v) = val
        && v < min
    {
        return Err(format!(
            "Presentation limit \"{name}\" must be an integer >= {min}, received {v}"
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PresentationsConfig {
    pub card: PresentationPolicy,
    pub report: PresentationPolicy,
}

#[must_use]
pub fn get_presentation_policy(
    config: &PresentationsConfig,
    presentation: Presentation,
) -> &PresentationPolicy {
    match presentation {
        Presentation::Report => &config.report,
        Presentation::Card => &config.card,
    }
}

#[must_use]
pub fn utf8_byte_length(text: &str) -> usize {
    text.len()
}

/// Classifies a component strictly from its registered catalog's D3.1 declaration.
#[must_use]
pub fn classify_component_kind(
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    catalog_id: &str,
    component_name: &str,
) -> Option<ComponentKindClass> {
    let def = catalogs.get(catalog_id)?.components.get(component_name)?;
    if def.host_bound.as_ref().is_some_and(|hb| hb.host_bound) {
        Some(ComponentKindClass::HostBound)
    } else {
        Some(ComponentKindClass::ModelFilled)
    }
}

#[must_use]
pub fn is_host_bound_component(
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    catalog_id: &str,
    component_name: &str,
) -> bool {
    classify_component_kind(catalogs, catalog_id, component_name)
        == Some(ComponentKindClass::HostBound)
}

#[must_use]
pub fn resolve_report_role_sets(overrides: Option<&PartialReportRoleSets>) -> ReportRoleSets {
    let defaults = ReportRoleSets::default();
    let Some(ov) = overrides else {
        return defaults;
    };
    ReportRoleSets {
        layout: ov.layout.clone().unwrap_or(defaults.layout),
        narrative: ov.narrative.clone().unwrap_or(defaults.narrative),
        callout: ov.callout.clone().unwrap_or(defaults.callout),
        filter: ov.filter.clone().unwrap_or(defaults.filter),
    }
}

fn matches_component_set(set: &BTreeSet<String>, catalog_id: &str, component_name: &str) -> bool {
    set.contains(component_name) || set.contains(&format!("{catalog_id}#{component_name}"))
}

#[must_use]
pub fn is_narrative_or_callout_component(
    catalog_id: &str,
    component_name: &str,
    roles: &ReportRoleSets,
) -> bool {
    matches_component_set(&roles.narrative, catalog_id, component_name)
        || matches_component_set(&roles.callout, catalog_id, component_name)
}

#[must_use]
pub fn is_filter_component(
    catalog_id: &str,
    component_name: &str,
    roles: &ReportRoleSets,
) -> bool {
    matches_component_set(&roles.filter, catalog_id, component_name)
}

#[must_use]
pub fn is_layout_component(
    catalog_id: &str,
    component_name: &str,
    roles: &ReportRoleSets,
) -> bool {
    matches_component_set(&roles.layout, catalog_id, component_name)
}

#[must_use]
pub fn is_component_allowed_in_presentation(
    catalog_id: &str,
    def: &RegisteredComponent,
    policy: &PresentationPolicy,
) -> bool {
    let is_hb = def.host_bound.as_ref().is_some_and(|hb| hb.host_bound);

    if policy.presentation == Presentation::Report && !is_hb {
        let roles = resolve_report_role_sets(policy.report_roles.as_ref());
        let in_roles = matches_component_set(&roles.layout, catalog_id, &def.name)
            || matches_component_set(&roles.narrative, catalog_id, &def.name)
            || matches_component_set(&roles.callout, catalog_id, &def.name)
            || matches_component_set(&roles.filter, catalog_id, &def.name);
        if !in_roles {
            return false;
        }
    }

    if let Some(allowed) = &policy.allowed_components {
        return matches_component_set(allowed, catalog_id, &def.name);
    }

    true
}

#[must_use]
pub fn check_presentation_components(
    components: &[ComponentInstance],
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
    policy: &PresentationPolicy,
) -> Vec<PresentationError> {
    let mut errors = Vec::new();
    for (i, comp) in components.iter().enumerate() {
        let Some(comp_name) = component_type(comp) else {
            continue;
        };
        let cat_id = component_catalog_id(comp, default_catalog_id);
        let Some(def) = catalogs.get(cat_id).and_then(|c| c.components.get(comp_name)) else {
            continue;
        };
        if !is_component_allowed_in_presentation(cat_id, def, policy) {
            errors.push(PresentationError::new(
                PresentationErrorCode::PresentationDisallowed,
                format!("/components/{i}/component"),
                format!(
                    "Component \"{comp_name}\" is not allowed in \"{}\" presentation",
                    policy.presentation.as_str()
                ),
            ));
        }
    }
    errors
}

fn layout_child_ids_of(comp: &ComponentInstance, def: Option<&RegisteredComponent>) -> Vec<String> {
    let Some(def) = def else {
        return Vec::new();
    };
    extract_component_children(comp, &def.child_refs, "")
        .into_iter()
        .filter(|r| r.field_path != "citations" && !r.field_path.starts_with("citations["))
        .map(|r| r.child_id)
        .collect()
}

#[must_use]
pub fn check_surface_structural_limits(
    components: &[ComponentInstance],
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
    policy: &PresentationPolicy,
) -> Vec<PresentationError> {
    let limits = &policy.limits;
    let roles = resolve_report_role_sets(policy.report_roles.as_ref());
    let mut errors = Vec::new();

    if let Some(max_c) = limits.max_components
        && components.len() > max_c
    {
        errors.push(PresentationError::new(
            PresentationErrorCode::LimitExceeded,
            "/components",
            format!(
                "Component count {} exceeds {} limit ({max_c})",
                components.len(),
                policy.presentation.as_str()
            ),
        ));
    }

    let mut host_bound_count = 0usize;
    let mut filter_count = 0usize;
    let mut by_id: BTreeMap<String, (usize, &ComponentInstance, Option<&RegisteredComponent>)> =
        BTreeMap::new();

    for (i, comp) in components.iter().enumerate() {
        let cid = component_id(comp).unwrap_or("");
        let cname = component_type(comp).unwrap_or("");
        let cat_id = component_catalog_id(comp, default_catalog_id);
        let def = catalogs.get(cat_id).and_then(|c| c.components.get(cname));
        by_id.insert(cid.to_owned(), (i, comp, def));

        if def
            .and_then(|d| d.host_bound.as_ref())
            .is_some_and(|hb| hb.host_bound)
        {
            host_bound_count += 1;
            if let Some(max_hb) = limits.max_host_bound_blocks
                && host_bound_count > max_hb
            {
                errors.push(PresentationError::new(
                    PresentationErrorCode::LimitExceeded,
                    format!("/components/{i}"),
                    format!(
                        "Host-bound block count exceeds {} limit ({max_hb})",
                        policy.presentation.as_str()
                    ),
                ));
            }
        }

        if is_filter_component(cat_id, cname, &roles) {
            filter_count += 1;
            if let Some(max_f) = limits.max_filters
                && filter_count > max_f
            {
                errors.push(PresentationError::new(
                    PresentationErrorCode::LimitExceeded,
                    format!("/components/{i}"),
                    format!(
                        "Filter count exceeds {} limit ({max_f})",
                        policy.presentation.as_str()
                    ),
                ));
            }
            if let Some(max_opts) = limits.max_filter_options
                && let Some(opts) = comp.get("options").and_then(Value::as_array)
                && opts.len() > max_opts
            {
                errors.push(PresentationError::new(
                    PresentationErrorCode::LimitExceeded,
                    format!("/components/{i}/options"),
                    format!(
                        "Filter \"{cid}\" has {} options, exceeding limit ({max_opts})",
                        opts.len()
                    ),
                ));
            }
        }
    }

    if let Some(max_depth) = limits.max_depth
        && by_id.contains_key("root")
    {
        let mut stack: Vec<(String, usize)> = vec![("root".to_owned(), 1)];
        let mut best_depth: BTreeMap<String, usize> = BTreeMap::new();
        while let Some((id, depth)) = stack.pop() {
            let Some(&(idx, comp, def)) = by_id.get(&id) else {
                continue;
            };
            if depth > max_depth {
                errors.push(PresentationError::new(
                    PresentationErrorCode::LimitExceeded,
                    format!("/components/{idx}"),
                    format!(
                        "Component \"{id}\" at depth {depth} exceeds {} maxDepth ({max_depth})",
                        policy.presentation.as_str()
                    ),
                ));
                break;
            }
            if best_depth.get(&id).is_some_and(|&prev| prev >= depth) {
                continue;
            }
            best_depth.insert(id, depth);
            for child_id in layout_child_ids_of(comp, def) {
                stack.push((child_id, depth + 1));
            }
        }
    }

    errors
}

#[must_use]
pub fn check_payload_bytes_limit(
    payload: &Value,
    policy: &PresentationPolicy,
    pointer: &str,
) -> Option<PresentationError> {
    let max_bytes = policy.limits.max_payload_bytes?;
    let serialized = serde_json::to_string(payload).unwrap_or_else(|_| "null".to_owned());
    let bytes = utf8_byte_length(&serialized);
    if bytes > max_bytes {
        return Some(PresentationError::new(
            PresentationErrorCode::LimitExceeded,
            pointer,
            format!(
                "Payload size {bytes} bytes exceeds {} maxPayloadBytes ({max_bytes})",
                policy.presentation.as_str()
            ),
        ));
    }
    None
}

// --- TurnQuotaTracker ----------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentationTurnUsage {
    pub items_created: usize,
    pub edits_committed: usize,
    pub new_bindings_resolved: usize,
}

/// Per-Turn quota tracker with strictly separate buckets for `card` and `report`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnQuotaTracker {
    turn_id: String,
    card: PresentationTurnUsage,
    report: PresentationTurnUsage,
}

impl Default for TurnQuotaTracker {
    fn default() -> Self {
        Self::new("turn")
    }
}

impl TurnQuotaTracker {
    #[must_use]
    pub fn new(turn_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            card: PresentationTurnUsage::default(),
            report: PresentationTurnUsage::default(),
        }
    }

    #[must_use]
    pub fn turn_id(&self) -> &str {
        &self.turn_id
    }

    #[must_use]
    pub fn usage(&self, presentation: Presentation) -> PresentationTurnUsage {
        match presentation {
            Presentation::Card => self.card,
            Presentation::Report => self.report,
        }
    }

    fn bucket_mut(&mut self, presentation: Presentation) -> &mut PresentationTurnUsage {
        match presentation {
            Presentation::Card => &mut self.card,
            Presentation::Report => &mut self.report,
        }
    }

    #[must_use]
    pub fn check_create(
        &self,
        policy: &PresentationPolicy,
        new_binding_count: usize,
    ) -> Option<PresentationError> {
        let bucket = self.usage(policy.presentation);
        if let Some(max_items) = policy.limits.max_items_per_turn
            && bucket.items_created + 1 > max_items
        {
            return Some(PresentationError::new(
                PresentationErrorCode::QuotaExceeded,
                "",
                format!(
                    "Turn {} creation quota ({max_items}) exhausted",
                    policy.presentation.as_str()
                ),
            ));
        }
        if let Some(max_b) = policy.limits.max_new_bindings_per_turn
            && bucket.new_bindings_resolved + new_binding_count > max_b
        {
            return Some(PresentationError::new(
                PresentationErrorCode::QuotaExceeded,
                "/bindings",
                format!(
                    "Turn new-binding quota ({max_b}) for \"{}\" exceeded (used {}, requested {new_binding_count})",
                    policy.presentation.as_str(),
                    bucket.new_bindings_resolved
                ),
            ));
        }
        None
    }

    #[must_use]
    pub fn check_edit(
        &self,
        policy: &PresentationPolicy,
        new_binding_count: usize,
    ) -> Option<PresentationError> {
        let bucket = self.usage(policy.presentation);
        if let Some(max_edits) = policy.limits.max_edits_per_turn
            && bucket.edits_committed + 1 > max_edits
        {
            return Some(PresentationError::new(
                PresentationErrorCode::QuotaExceeded,
                "",
                format!(
                    "Turn {} edit quota ({max_edits}) exhausted",
                    policy.presentation.as_str()
                ),
            ));
        }
        if let Some(max_b) = policy.limits.max_new_bindings_per_turn
            && bucket.new_bindings_resolved + new_binding_count > max_b
        {
            return Some(PresentationError::new(
                PresentationErrorCode::QuotaExceeded,
                "/bindings",
                format!(
                    "Turn new-binding quota ({max_b}) for \"{}\" exceeded (used {}, requested {new_binding_count})",
                    policy.presentation.as_str(),
                    bucket.new_bindings_resolved
                ),
            ));
        }
        None
    }

    pub fn record_create(&mut self, presentation: Presentation, new_binding_count: usize) {
        let bucket = self.bucket_mut(presentation);
        bucket.items_created += 1;
        bucket.new_bindings_resolved += new_binding_count;
    }

    pub fn record_edit(&mut self, presentation: Presentation, new_binding_count: usize) {
        let bucket = self.bucket_mut(presentation);
        bucket.edits_committed += 1;
        bucket.new_bindings_resolved += new_binding_count;
    }
}
