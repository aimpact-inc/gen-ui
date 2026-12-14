//! Filter declarations and ADR-068 D6 `filter_empty_container` checks,
//! reusing `gen_ui_core::visibility` as the single selector authority.

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::visibility::{VisibleWhen, collect_filters, enumerate_selections, visible_ids};
use serde_json::{Value, json};

use crate::admission::topology::extract_component_children;
use crate::admission::{
    ComponentInstance, RegisteredCatalog, component_catalog_id, component_id, component_type,
};
use crate::presentation::{PresentationPolicy, is_filter_component, resolve_report_role_sets};
use crate::report::{ReportError, ReportErrorCode};

const MAX_FILTER_COMBINATIONS: usize = 4096;

fn layout_child_ids_for_component(
    comp: &ComponentInstance,
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
) -> Vec<String> {
    let cat_id = component_catalog_id(comp, default_catalog_id);
    let Some(cname) = component_type(comp) else {
        return Vec::new();
    };
    let Some(def) = catalogs.get(cat_id).and_then(|c| c.components.get(cname)) else {
        return Vec::new();
    };
    extract_component_children(comp, &def.child_refs, "")
        .into_iter()
        .filter(|r| r.field_path != "citations" && !r.field_path.starts_with("citations["))
        .map(|r| r.child_id)
        .collect()
}

/// Replaces a component's `visibleWhen` rule wholesale (never merges fields).
#[must_use]
pub fn replace_visible_when(
    comp: &ComponentInstance,
    next_visible_when: Option<&VisibleWhen>,
) -> ComponentInstance {
    let mut copy = comp.clone();
    match next_visible_when {
        None => {
            copy.remove("visibleWhen");
        }
        Some(vw) => {
            copy.insert(
                "visibleWhen".to_owned(),
                json!({
                    "filter": vw.filter,
                    "in": vw.in_values,
                }),
            );
        }
    }
    copy
}

/// Validates FilterBar declarations and `visibleWhen` references.
#[must_use]
pub fn validate_filter_declarations(
    components: &[ComponentInstance],
    mounted_ids: &BTreeSet<String>,
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
    policy: &PresentationPolicy,
) -> Vec<ReportError> {
    let roles = resolve_report_role_sets(policy.report_roles.as_ref());
    let mut errors = Vec::new();
    let mut filter_options_by_id: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    let mut by_id: BTreeMap<&str, &ComponentInstance> = BTreeMap::new();
    for comp in components {
        if let Some(cid) = component_id(comp) {
            by_id.insert(cid, comp);
        }
    }

    // Any layout descendant of a component declaring `visibleWhen` has a conditional ancestor.
    let mut has_conditional_ancestor = BTreeSet::new();
    let mut pending = Vec::new();
    for comp in components {
        if !comp.contains_key("visibleWhen") {
            continue;
        }
        for child_id in layout_child_ids_for_component(comp, catalogs, default_catalog_id) {
            if has_conditional_ancestor.insert(child_id.clone()) {
                pending.push(child_id);
            }
        }
    }
    while let Some(current_id) = pending.pop() {
        let Some(&current_comp) = by_id.get(current_id.as_str()) else {
            continue;
        };
        for child_id in layout_child_ids_for_component(current_comp, catalogs, default_catalog_id) {
            if has_conditional_ancestor.insert(child_id.clone()) {
                pending.push(child_id);
            }
        }
    }

    for (i, comp) in components.iter().enumerate() {
        let cid = component_id(comp).unwrap_or("");
        let cname = component_type(comp).unwrap_or("");
        let cat_id = component_catalog_id(comp, default_catalog_id);

        if cid == "root" && comp.contains_key("visibleWhen") {
            errors.push(ReportError::new(
                ReportErrorCode::FilterInvalid,
                format!("/components/{i}/visibleWhen"),
                "Root component cannot declare \"visibleWhen\"",
            ));
        }

        if !is_filter_component(cat_id, cname, &roles) {
            continue;
        }

        if comp.contains_key("visibleWhen") {
            errors.push(ReportError::new(
                ReportErrorCode::FilterInvalid,
                format!("/components/{i}/visibleWhen"),
                format!("Filter component \"{cid}\" cannot declare \"visibleWhen\""),
            ));
        }

        if has_conditional_ancestor.contains(cid) {
            errors.push(ReportError::new(
                ReportErrorCode::SchemaInvalid,
                format!("/components/{i}"),
                format!("Filter component \"{cid}\" cannot have an ancestor declaring \"visibleWhen\""),
            ));
        }

        let (Some(filter_id), Some(default_value), Some(options)) = (
            comp.get("filterId").and_then(Value::as_str),
            comp.get("defaultValue").and_then(Value::as_str),
            comp.get("options").and_then(Value::as_array),
        ) else {
            continue;
        };

        if filter_options_by_id.contains_key(filter_id) {
            errors.push(ReportError::new(
                ReportErrorCode::FilterInvalid,
                format!("/components/{i}/filterId"),
                format!("Duplicate filterId \"{filter_id}\""),
            ));
            continue;
        }

        let mut values = BTreeSet::new();
        for (j, opt) in options.iter().enumerate() {
            let Some(val) = opt
                .as_object()
                .and_then(|o| o.get("value"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            if !values.insert(val.to_owned()) {
                errors.push(ReportError::new(
                    ReportErrorCode::FilterInvalid,
                    format!("/components/{i}/options/{j}/value"),
                    format!("Duplicate option value \"{val}\" in filter \"{filter_id}\""),
                ));
            }
        }

        if !values.contains(default_value) {
            errors.push(ReportError::new(
                ReportErrorCode::FilterInvalid,
                format!("/components/{i}/defaultValue"),
                format!(
                    "Filter \"{filter_id}\" defaultValue \"{default_value}\" is not listed in its options"
                ),
            ));
        }

        if mounted_ids.contains(cid) {
            filter_options_by_id.insert(filter_id.to_owned(), values);
        }
    }

    for (i, comp) in components.iter().enumerate() {
        let Some(vw_obj) = comp.get("visibleWhen").and_then(Value::as_object) else {
            continue;
        };
        let Some(filter_id) = vw_obj.get("filter").and_then(Value::as_str) else {
            continue;
        };
        let Some(allowed_values) = filter_options_by_id.get(filter_id) else {
            errors.push(ReportError::new(
                ReportErrorCode::FilterInvalid,
                format!("/components/{i}/visibleWhen/filter"),
                format!("visibleWhen.filter \"{filter_id}\" does not match any mounted FilterBar"),
            ));
            continue;
        };
        if let Some(in_arr) = vw_obj.get("in").and_then(Value::as_array) {
            for (k, v) in in_arr.iter().enumerate() {
                if let Some(val) = v.as_str()
                    && !allowed_values.contains(val)
                {
                    errors.push(ReportError::new(
                        ReportErrorCode::FilterInvalid,
                        format!("/components/{i}/visibleWhen/in/{k}"),
                        format!(
                            "visibleWhen.in value \"{val}\" is not a valid option of filter \"{filter_id}\""
                        ),
                    ));
                }
            }
        }
    }

    errors
}

/// Enforces ADR-068 D6 `filter_empty_container` via `gen_ui_core::visibility`.
#[must_use]
pub fn check_filter_empty_containers(
    components: &[ComponentInstance],
    catalogs: &BTreeMap<String, RegisteredCatalog>,
    default_catalog_id: &str,
    policy: &PresentationPolicy,
) -> Vec<ReportError> {
    let comp_values: Vec<Value> = components.iter().cloned().map(Value::Object).collect();
    let filters = collect_filters(&comp_values);
    if filters.is_empty() {
        return Vec::new();
    }

    let mut total_combinations: usize = 1;
    for filter in &filters {
        total_combinations = total_combinations.saturating_mul(filter.values.len());
        if total_combinations > MAX_FILTER_COMBINATIONS {
            return vec![ReportError::new(
                ReportErrorCode::LimitExceeded,
                "/components",
                format!("Filter combinations exceed maximum limit ({MAX_FILTER_COMBINATIONS})"),
            )];
        }
    }

    let roles = resolve_report_role_sets(policy.report_roles.as_ref());
    let mut by_id: BTreeMap<&str, &ComponentInstance> = BTreeMap::new();
    let mut children_by_id: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for comp in components {
        if let Some(cid) = component_id(comp) {
            by_id.insert(cid, comp);
            children_by_id.insert(
                cid,
                layout_child_ids_for_component(comp, catalogs, default_catalog_id),
            );
        }
    }

    let child_ids_fn = |val: &Value| -> Vec<String> {
        val.as_object()
            .and_then(|o| o.get("id"))
            .and_then(Value::as_str)
            .and_then(|id| children_by_id.get(id))
            .cloned()
            .unwrap_or_default()
    };

    let selections = enumerate_selections(&filters);
    for selection in &selections {
        let shown = visible_ids(&comp_values, selection, child_ids_fn, "root");
        for (i, comp) in components.iter().enumerate() {
            let cid = component_id(comp).unwrap_or("");
            if !shown.contains(cid) {
                continue;
            }
            let children = children_by_id.get(cid).map(Vec::as_slice).unwrap_or(&[]);
            if children.is_empty() {
                continue;
            }
            let has_visible_content_child = children.iter().any(|child_id| {
                if !shown.contains(child_id) {
                    return false;
                }
                let Some(&child_comp) = by_id.get(child_id.as_str()) else {
                    return false;
                };
                let child_cat = component_catalog_id(child_comp, default_catalog_id);
                let child_type = component_type(child_comp).unwrap_or("");
                !is_filter_component(child_cat, child_type, &roles)
            });

            if !has_visible_content_child {
                let sel_json = serde_json::to_string(selection).unwrap_or_default();
                return vec![ReportError::new(
                    ReportErrorCode::FilterEmptyContainer,
                    format!("/components/{i}"),
                    format!(
                        "Container \"{cid}\" has no visible children under filter selection {sel_json}"
                    ),
                )];
            }
        }
    }

    Vec::new()
}
