//! `visibleWhen` (`select`) filter visibility rules (`schemas/visible-when.json`, ADR-068 D6).
//!
//! Pure UI-free implementation matching `src/core/select/index.ts`: `is_visible`, `visible_ids`,
//! `collect_filters`, `filter_value_of`, `selection_of`, and `enumerate_selections`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::{CoreError, ErrorCode};
use crate::schema::validate_value_against_schema;

/// The literal value of a `visibleWhen` prop (`schemas/visible-when.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VisibleWhen {
    pub filter: String,
    #[serde(rename = "in")]
    pub in_values: Vec<String>,
}

/// One `FilterBar` declared in a surface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilterSpec {
    pub filter_id: String,
    pub default_value: String,
    pub values: Vec<String>,
}

/// Selected value of each filter, keyed by `filterId`.
pub type FilterSelection = BTreeMap<String, String>;

/// Validates a raw JSON value strictly against `schemas/visible-when.json`.
pub fn validate_visible_when(value: &Value, pointer: &str) -> Result<VisibleWhen, Vec<CoreError>> {
    let schema = json!({
        "type": "object",
        "properties": {
            "filter": { "type": "string", "minLength": 1 },
            "in": {
                "type": "array",
                "items": { "type": "string", "minLength": 1 },
                "minItems": 1
            }
        },
        "required": ["filter", "in"],
        "additionalProperties": false
    });
    let errs = validate_value_against_schema(value, &schema, None, pointer, None);
    if !errs.is_empty() {
        return Err(errs);
    }
    serde_json::from_value(value.clone()).map_err(|e| {
        vec![CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            e.to_string(),
        )]
    })
}

/// Returns whether a component shows under `selection`.
///
/// No `visibleWhen` always shows. A rule whose filter has no selected value hides the component:
/// a missing filter never reveals a branch.
#[must_use]
pub fn is_visible(visible_when: Option<&VisibleWhen>, selection: &FilterSelection) -> bool {
    let Some(rule) = visible_when else {
        return true;
    };
    selection
        .get(&rule.filter)
        .is_some_and(|selected| rule.in_values.iter().any(|v| v == selected))
}

/// Computes the set of component IDs visible from `root_id` under `selection`.
///
/// A component shows when its own `visibleWhen` rule holds AND its parent shows.
#[must_use]
pub fn visible_ids<F>(
    components: &[Value],
    selection: &FilterSelection,
    mut child_ids: F,
    root_id: &str,
) -> BTreeSet<String>
where
    F: FnMut(&Value) -> Vec<String>,
{
    let by_id: BTreeMap<&str, &Value> = components
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(|id| (id, c)))
        .collect();

    let mut visible = BTreeSet::new();
    let mut pending: Vec<String> = vec![root_id.to_owned()];

    while let Some(id) = pending.pop() {
        let Some(&comp) = by_id.get(id.as_str()) else {
            continue;
        };
        if visible.contains(&id) {
            continue;
        }
        let rule: Option<VisibleWhen> = match comp.get("visibleWhen") {
            None | Some(Value::Null) => None,
            Some(vw) => match validate_visible_when(vw, "/visibleWhen") {
                Ok(parsed) => Some(parsed),
                // Fail closed: a malformed non-null visibleWhen never reveals a branch.
                Err(_) => continue,
            },
        };
        if !is_visible(rule.as_ref(), selection) {
            continue;
        }
        visible.insert(id);
        for cid in child_ids(comp) {
            pending.push(cid);
        }
    }

    visible
}

/// Standard child-ID extractor for common layout/container props (`child`, `children`, `tabs[].child`).
#[must_use]
pub fn default_child_ids(component: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(child) = component.get("child").and_then(Value::as_str) {
        out.push(child.to_owned());
    }
    if let Some(children) = component.get("children") {
        if let Some(arr) = children.as_array() {
            for item in arr {
                if let Some(id) = item.as_str() {
                    out.push(id.to_owned());
                }
            }
        } else if let Some(cid) = children.get("componentId").and_then(Value::as_str) {
            out.push(cid.to_owned());
        }
    }
    if let Some(tabs) = component.get("tabs").and_then(Value::as_array) {
        for tab in tabs {
            if let Some(cid) = tab.get("child").and_then(Value::as_str) {
                out.push(cid.to_owned());
            }
        }
    }
    out
}

/// Collects every `FilterBar` in `components`, in component order.
#[must_use]
pub fn collect_filters(components: &[Value]) -> Vec<FilterSpec> {
    let mut filters = Vec::new();
    for comp in components {
        if comp.get("component").and_then(Value::as_str) != Some("FilterBar") {
            continue;
        }
        let Some(filter_id) = comp.get("filterId").and_then(Value::as_str) else {
            continue;
        };
        let Some(default_value) = comp.get("defaultValue").and_then(Value::as_str) else {
            continue;
        };
        let values: Vec<String> = comp
            .get("options")
            .and_then(Value::as_array)
            .map(|opts| {
                opts.iter()
                    .filter_map(|o| o.get("value").and_then(Value::as_str).map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        filters.push(FilterSpec {
            filter_id: filter_id.to_owned(),
            default_value: default_value.to_owned(),
            values,
        });
    }
    filters
}

/// Returns the active value for one `FilterBar`: `stored` if it is a string matching an option value,
/// otherwise `defaultValue`.
#[must_use]
pub fn filter_value_of(bar: &Value, stored: Option<&Value>) -> Option<String> {
    let default_value = bar.get("defaultValue").and_then(Value::as_str)?;
    let options = bar.get("options").and_then(Value::as_array)?;
    if let Some(s) = stored.and_then(Value::as_str)
        && options
            .iter()
            .any(|o| o.get("value").and_then(Value::as_str) == Some(s))
    {
        return Some(s.to_owned());
    }
    Some(default_value.to_owned())
}

/// Computes the current filter selection for a surface given a lookup of stored choices by component ID.
#[must_use]
pub fn selection_of<'a, F>(components: &[Value], mut stored: F) -> FilterSelection
where
    F: FnMut(&str) -> Option<&'a Value>,
{
    let mut selection = BTreeMap::new();
    for comp in components {
        if comp.get("component").and_then(Value::as_str) != Some("FilterBar") {
            continue;
        }
        let (Some(id), Some(filter_id)) = (
            comp.get("id").and_then(Value::as_str),
            comp.get("filterId").and_then(Value::as_str),
        ) else {
            continue;
        };
        if let Some(val) = filter_value_of(comp, stored(id)) {
            selection.insert(filter_id.to_owned(), val);
        }
    }
    selection
}

/// Enumerates every Cartesian combination of filter values (in filter order).
#[must_use]
pub fn enumerate_selections(filters: &[FilterSpec]) -> Vec<FilterSelection> {
    let mut selections: Vec<FilterSelection> = vec![BTreeMap::new()];
    for filter in filters {
        let mut next = Vec::with_capacity(selections.len() * filter.values.len());
        for sel in &selections {
            for val in &filter.values {
                let mut cloned = sel.clone();
                cloned.insert(filter.filter_id.clone(), val.clone());
                next.push(cloned);
            }
        }
        selections = next;
    }
    selections
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visible_when_handles_missing_filters_and_proto_keys() {
        let mut sel = BTreeMap::new();
        sel.insert("__proto__".to_owned(), "safe".to_owned());
        let rule = VisibleWhen {
            filter: "__proto__".to_owned(),
            in_values: vec!["safe".to_owned()],
        };
        assert!(is_visible(Some(&rule), &sel));
        let missing = VisibleWhen {
            filter: "absent".to_owned(),
            in_values: vec!["x".to_owned()],
        };
        assert!(!is_visible(Some(&missing), &sel));
        assert!(is_visible(None, &sel));
    }
}
