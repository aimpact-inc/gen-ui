//! Synchronous `visibleWhen` (`select`) helpers backed by `gen-ui-core::visibility`.
//!
//! Exposed to TSX as `#[module] GenUiSelect` (`filterSelection`, `selectVisibleIds`,
//! `isVisible`, `collectFilters`) so TSX print/PDF exporters (`Details.tsx`, `reports.ts`)
//! evaluate the exact same Rust `visibleWhen` authority synchronously.

use gen_ui_core::visibility::{
    FilterSelection, collect_filters as core_collect_filters, default_child_ids,
    is_visible as core_is_visible, selection_of, validate_visible_when, visible_ids,
};
use nsh_core::{JsonValue, prelude::*};
use serde_json::{Map, Value};

use crate::reader_state::lookup_store;

/// Evaluates the active filter selection for `components` using optional external `store_id`.
///
/// When `store_id` is `None` (or unknown), each `FilterBar` resolves to its `defaultValue`.
pub fn compute_filter_selection(
    store_id: Option<&str>,
    bot_id: &str,
    item_key: &str,
    components: &[Value],
) -> FilterSelection {
    let store = store_id.and_then(lookup_store);
    if let Some(store) = store
        && let Ok(guard) = store.lock()
    {
        return selection_of(components, |component_id| {
            guard.get(bot_id, item_key, component_id)
        });
    }
    selection_of(components, |_| None)
}

/// Evaluates visible component IDs from `root_id` (default `"root"`) using `gen_ui_core::visibility`.
pub fn compute_visible_ids(
    store_id: Option<&str>,
    bot_id: &str,
    item_key: &str,
    components: &[Value],
    root_id: &str,
) -> Vec<String> {
    let selection = compute_filter_selection(store_id, bot_id, item_key, components);
    visible_ids(components, &selection, default_child_ids, root_id)
        .into_iter()
        .collect()
}

/// Synchronous `visibleWhen` module exported to TSX (`nsh-gen-ui/native`).
#[module]
pub struct GenUiSelect;

#[module]
impl GenUiSelect {
    /// Returns the active filter selection map (`{ [filterId]: value }`) for `components`.
    ///
    /// Pass `storeId` from `ReaderStateStore.id()` to read the reader's current selection,
    /// or `null`/`undefined` for the surface's default filter selection.
    pub fn filter_selection(
        store_id: Option<SharedString>,
        bot_id: SharedString,
        item_key: SharedString,
        components: JsonValue,
    ) -> Result<JsonValue, String> {
        let arr = components
            .as_array()
            .ok_or_else(|| "components must be a JSON array".to_owned())?;
        let selection = compute_filter_selection(store_id.as_deref(), &bot_id, &item_key, arr);
        let obj: Map<String, Value> = selection
            .into_iter()
            .map(|(k, v)| (k, Value::String(v)))
            .collect();
        Ok(Value::Object(obj))
    }

    /// Returns the sorted list of component IDs visible from `rootId` (default `"root"`).
    ///
    /// Pass `storeId` from `ReaderStateStore.id()` to evaluate against the current reader selection,
    /// or `null`/`undefined` to evaluate against default filter values.
    pub fn select_visible_ids(
        store_id: Option<SharedString>,
        bot_id: SharedString,
        item_key: SharedString,
        components: JsonValue,
        root_id: Option<SharedString>,
    ) -> Result<Vec<SharedString>, String> {
        let arr = components
            .as_array()
            .ok_or_else(|| "components must be a JSON array".to_owned())?;
        let root = root_id.as_deref().unwrap_or("root");
        let ids = compute_visible_ids(store_id.as_deref(), &bot_id, &item_key, arr, root);
        Ok(ids.into_iter().map(SharedString::from).collect())
    }

    /// Evaluates one `visibleWhen` object against a `selection` map (`{ [filterId]: value }`).
    pub fn is_visible(
        visible_when: Option<JsonValue>,
        selection: JsonValue,
    ) -> Result<bool, String> {
        let sel_map = parse_selection(&selection)?;
        let Some(vw_val) = visible_when else {
            return Ok(true);
        };
        if vw_val.is_null() {
            return Ok(true);
        }
        let rule = validate_visible_when(&vw_val, "/visibleWhen")
            .map_err(|errs| errs.into_iter().map(|e| e.message).collect::<Vec<_>>().join("; "))?;
        Ok(core_is_visible(Some(&rule), &sel_map))
    }

    /// Collects all `FilterBar` specs from `components` in component order.
    pub fn collect_filters(components: JsonValue) -> Result<JsonValue, String> {
        let arr = components
            .as_array()
            .ok_or_else(|| "components must be a JSON array".to_owned())?;
        let specs = core_collect_filters(arr);
        let items: Vec<Value> = specs
            .into_iter()
            .map(|spec| {
                serde_json::json!({
                    "filterId": spec.filter_id,
                    "defaultValue": spec.default_value,
                    "values": spec.values,
                })
            })
            .collect();
        Ok(Value::Array(items))
    }
}

fn parse_selection(val: &Value) -> Result<FilterSelection, String> {
    let obj = val
        .as_object()
        .ok_or_else(|| "selection must be a JSON object".to_owned())?;
    let mut map = FilterSelection::new();
    for (k, v) in obj {
        let s = v
            .as_str()
            .ok_or_else(|| format!("selection value for filter '{k}' must be a string"))?;
        map.insert(k.clone(), s.to_owned());
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::reader_state::ReaderStateHandle;

    #[test]
    fn sync_select_matches_reader_state_and_defaults() {
        let components = json!([
            { "id": "root", "component": "Column", "children": ["flt", "ann", "qtr"] },
            {
                "id": "flt",
                "component": "FilterBar",
                "filterId": "period",
                "label": "Period",
                "defaultValue": "annual",
                "options": [
                    { "label": "Annual", "value": "annual" },
                    { "label": "Quarterly", "value": "quarterly" }
                ]
            },
            { "id": "ann", "component": "Text", "text": "A", "visibleWhen": { "filter": "period", "in": ["annual"] } },
            { "id": "qtr", "component": "Text", "text": "Q", "visibleWhen": { "filter": "period", "in": ["quarterly"] } }
        ]);

        // Default selection (no store): annual visible, quarterly hidden.
        let default_ids = GenUiSelect::select_visible_ids(
            None,
            SharedString::new_static("bot"),
            SharedString::new_static("item1"),
            components.clone(),
            None,
        )
        .expect("default select");
        assert_eq!(default_ids, vec!["ann", "flt", "root"]);

        // Mutate store to quarterly -> quarterly visible, annual hidden.
        let store = ReaderStateHandle::new();
        store.set("bot", "item1", "flt", json!("quarterly"));
        let active_sel = GenUiSelect::filter_selection(
            Some(store.id()),
            SharedString::new_static("bot"),
            SharedString::new_static("item1"),
            components.clone(),
        )
        .expect("filter selection");
        assert_eq!(active_sel, json!({ "period": "quarterly" }));

        let qtr_ids = GenUiSelect::select_visible_ids(
            Some(store.id()),
            SharedString::new_static("bot"),
            SharedString::new_static("item1"),
            components,
            None,
        )
        .expect("quarterly select");
        assert_eq!(qtr_ids, vec!["flt", "qtr", "root"]);

        // `is_visible` returns expected booleans for string selections and fails closed on non-string values.
        let rule = json!({ "filter": "period", "in": ["annual"] });
        assert!(GenUiSelect::is_visible(Some(rule.clone()), json!({ "period": "annual" })).unwrap());
        assert!(!GenUiSelect::is_visible(Some(rule.clone()), json!({ "period": "quarterly" })).unwrap());
        let err = GenUiSelect::is_visible(Some(rule), json!({ "period": 42 }))
            .expect_err("non-string selection value must fail closed");
        assert!(err.contains("must be a string"));
    }
}
