//! Synchronous `visibleWhen` (`select`) helpers backed by `gen-ui-core::visibility`.
//!
//! Exposed to TSX as `#[module] GenUiSelect` (`filterSelection`, `selectVisibleIds`,
//! `isVisible`, `collectFilters`, `filterValueOf`, `selectionOf`, `visibleIds`,
//! `enumerateSelections`) so TSX print/PDF exporters (`Details.tsx`, `reports.ts`)
//! evaluate the exact same Rust `visibleWhen` authority synchronously.

use std::collections::BTreeMap;

use gen_ui_core::visibility::{
    FilterSelection, FilterSpec as CoreFilterSpec, collect_filters as core_collect_filters,
    default_child_ids, enumerate_selections as core_enumerate_selections,
    filter_value_of as core_filter_value_of, is_visible as core_is_visible,
    selection_of as core_selection_of, validate_visible_when, visible_ids as core_visible_ids,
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
        return core_selection_of(components, |component_id| {
            guard.get(bot_id, item_key, component_id)
        });
    }
    core_selection_of(components, |_| None)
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
    core_visible_ids(components, &selection, default_child_ids, root_id)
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

    /// Evaluates one `visibleWhen` object against a `selection` map (`{ [filterId]: value }` or
    /// `[[filterId, value], ...]` pairs array for `__proto__` safety).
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
        let rule = validate_visible_when(&vw_val, "/visibleWhen").map_err(|errs| {
            errs.into_iter()
                .map(|e| e.message)
                .collect::<Vec<_>>()
                .join("; ")
        })?;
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

    /// Returns the active value for one `FilterBar`: `stored` if it is a string matching an option
    /// value, otherwise `defaultValue`.
    pub fn filter_value_of(
        bar: JsonValue,
        stored: Option<JsonValue>,
    ) -> Result<SharedString, String> {
        let val = core_filter_value_of(&bar, stored.as_ref()).ok_or_else(|| {
            "FilterBar must declare string defaultValue and array options".to_owned()
        })?;
        Ok(SharedString::from(val))
    }

    /// Computes the current filter selection for `components` given optional `storedById`
    /// (`{ [componentId]: value }` object or `[[componentId, value], ...]` pairs array).
    ///
    /// Returns a `[[filterId, value], ...]` pairs array so JS callers can construct a
    /// null-prototype object via `Object.create(null)` + `Object.defineProperty` safely
    /// even when a `filterId` is `"__proto__"`.
    pub fn selection_of(
        components: JsonValue,
        stored_by_id: Option<JsonValue>,
    ) -> Result<JsonValue, String> {
        let arr = components
            .as_array()
            .ok_or_else(|| "components must be a JSON array".to_owned())?;
        let stored_map = parse_stored_by_id(stored_by_id.as_ref())?;
        let selection = core_selection_of(arr, |id| stored_map.get(id));
        Ok(selection_to_pairs_json(&selection))
    }

    /// Computes the sorted list of component IDs visible from `rootId` (default `"root"`)
    /// under `selection` (`{ [filterId]: value }` or `[[filterId, value], ...]`).
    ///
    /// When `childIdsById` is supplied (`{ [componentId]: string[] }` or
    /// `[[componentId, string[]], ...]`), looks up each component's child IDs from it;
    /// otherwise uses `gen_ui_core::visibility::default_child_ids`.
    pub fn visible_ids(
        components: JsonValue,
        selection: JsonValue,
        child_ids_by_id: Option<JsonValue>,
        root_id: Option<SharedString>,
    ) -> Result<Vec<SharedString>, String> {
        let arr = components
            .as_array()
            .ok_or_else(|| "components must be a JSON array".to_owned())?;
        let sel_map = parse_selection(&selection)?;
        let custom_children = parse_child_ids_by_id(child_ids_by_id.as_ref())?;
        let root = root_id.as_deref().unwrap_or("root");
        let ids = if let Some(ref children_map) = custom_children {
            core_visible_ids(
                arr,
                &sel_map,
                |comp| {
                    comp.get("id")
                        .and_then(Value::as_str)
                        .and_then(|id| children_map.get(id))
                        .cloned()
                        .unwrap_or_default()
                },
                root,
            )
        } else {
            core_visible_ids(arr, &sel_map, default_child_ids, root)
        };
        Ok(ids.into_iter().map(SharedString::from).collect())
    }

    /// Enumerates every Cartesian combination of camelCase `FilterSpec` values
    /// (`{ filterId, defaultValue, values }`).
    ///
    /// Returns an array of `[[filterId, value], ...]` pairs arrays for `__proto__`-safe
    /// reconstruction in JS.
    pub fn enumerate_selections(filters: JsonValue) -> Result<JsonValue, String> {
        let arr = filters
            .as_array()
            .ok_or_else(|| "filters must be a JSON array".to_owned())?;
        let mut specs = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let obj = item
                .as_object()
                .ok_or_else(|| format!("filters[{idx}] must be a JSON object"))?;
            let filter_id = obj
                .get("filterId")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("filters[{idx}].filterId must be a string"))?
                .to_owned();
            let default_value = obj
                .get("defaultValue")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("filters[{idx}].defaultValue must be a string"))?
                .to_owned();
            let values_arr = obj
                .get("values")
                .and_then(Value::as_array)
                .ok_or_else(|| format!("filters[{idx}].values must be an array of strings"))?;
            let mut values = Vec::with_capacity(values_arr.len());
            for (v_idx, val) in values_arr.iter().enumerate() {
                let s = val
                    .as_str()
                    .ok_or_else(|| format!("filters[{idx}].values[{v_idx}] must be a string"))?;
                values.push(s.to_owned());
            }
            specs.push(CoreFilterSpec {
                filter_id,
                default_value,
                values,
            });
        }
        let combos = core_enumerate_selections(&specs);
        Ok(Value::Array(
            combos.iter().map(selection_to_pairs_json).collect(),
        ))
    }
}

fn selection_to_pairs_json(selection: &FilterSelection) -> Value {
    Value::Array(
        selection
            .iter()
            .map(|(k, v)| Value::Array(vec![Value::String(k.clone()), Value::String(v.clone())]))
            .collect(),
    )
}

fn parse_selection(val: &Value) -> Result<FilterSelection, String> {
    if let Some(obj) = val.as_object() {
        let mut map = FilterSelection::new();
        for (k, v) in obj {
            let s = v
                .as_str()
                .ok_or_else(|| format!("selection value for filter '{k}' must be a string"))?;
            map.insert(k.clone(), s.to_owned());
        }
        return Ok(map);
    }
    if let Some(entries) = val.as_array() {
        let mut map = FilterSelection::new();
        for (idx, entry) in entries.iter().enumerate() {
            let pair = entry.as_array().filter(|p| p.len() == 2).ok_or_else(|| {
                format!("selection entry [{idx}] must be a [filterId, value] pair")
            })?;
            let key = pair[0]
                .as_str()
                .ok_or_else(|| format!("selection entry [{idx}] key must be a string"))?;
            let s = pair[1]
                .as_str()
                .ok_or_else(|| format!("selection value for filter '{key}' must be a string"))?;
            map.insert(key.to_owned(), s.to_owned());
        }
        return Ok(map);
    }
    Err("selection must be a JSON object or [filterId, value] pairs array".to_owned())
}

fn parse_stored_by_id(val: Option<&Value>) -> Result<BTreeMap<String, Value>, String> {
    let Some(raw) = val else {
        return Ok(BTreeMap::new());
    };
    if raw.is_null() {
        return Ok(BTreeMap::new());
    }
    if let Some(obj) = raw.as_object() {
        return Ok(obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect());
    }
    if let Some(entries) = raw.as_array() {
        let mut map = BTreeMap::new();
        for (idx, entry) in entries.iter().enumerate() {
            let pair = entry.as_array().filter(|p| p.len() == 2).ok_or_else(|| {
                format!("storedById entry [{idx}] must be a [componentId, value] pair")
            })?;
            let id = pair[0]
                .as_str()
                .ok_or_else(|| format!("storedById entry [{idx}] key must be a string"))?;
            map.insert(id.to_owned(), pair[1].clone());
        }
        return Ok(map);
    }
    Err("storedById must be a JSON object, pairs array, or null".to_owned())
}

fn parse_child_ids_by_id(
    val: Option<&Value>,
) -> Result<Option<BTreeMap<String, Vec<String>>>, String> {
    let Some(raw) = val else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let parse_ids = |key: &str, v: &Value| -> Result<Vec<String>, String> {
        let arr = v
            .as_array()
            .ok_or_else(|| format!("childIdsById['{key}'] must be an array of strings"))?;
        let mut ids = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let s = item
                .as_str()
                .ok_or_else(|| format!("childIdsById['{key}'][{idx}] must be a string"))?;
            ids.push(s.to_owned());
        }
        Ok(ids)
    };
    if let Some(obj) = raw.as_object() {
        let mut map = BTreeMap::new();
        for (k, v) in obj {
            map.insert(k.clone(), parse_ids(k, v)?);
        }
        return Ok(Some(map));
    }
    if let Some(entries) = raw.as_array() {
        let mut map = BTreeMap::new();
        for (idx, entry) in entries.iter().enumerate() {
            let pair = entry.as_array().filter(|p| p.len() == 2).ok_or_else(|| {
                format!("childIdsById entry [{idx}] must be a [componentId, ids] pair")
            })?;
            let id = pair[0]
                .as_str()
                .ok_or_else(|| format!("childIdsById entry [{idx}] key must be a string"))?;
            map.insert(id.to_owned(), parse_ids(id, &pair[1])?);
        }
        return Ok(Some(map));
    }
    Err("childIdsById must be a JSON object, pairs array, or null".to_owned())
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
        assert!(
            GenUiSelect::is_visible(Some(rule.clone()), json!({ "period": "annual" })).unwrap()
        );
        assert!(
            !GenUiSelect::is_visible(Some(rule.clone()), json!({ "period": "quarterly" })).unwrap()
        );
        let err = GenUiSelect::is_visible(Some(rule), json!({ "period": 42 }))
            .expect_err("non-string selection value must fail closed");
        assert!(err.contains("must be a string"));
    }

    #[test]
    fn spec3_select_parity_covers_filter_value_selection_visible_ids_and_enumerate_incl_proto() {
        let bar = json!({
            "id": "flt",
            "component": "FilterBar",
            "filterId": "__proto__",
            "defaultValue": "annual",
            "options": [
                { "label": "Annual", "value": "annual" },
                { "label": "Quarterly", "value": "quarterly" }
            ]
        });

        assert_eq!(
            GenUiSelect::filter_value_of(bar.clone(), None)
                .unwrap()
                .as_str(),
            "annual"
        );
        assert_eq!(
            GenUiSelect::filter_value_of(bar.clone(), Some(Value::Null))
                .unwrap()
                .as_str(),
            "annual"
        );
        assert_eq!(
            GenUiSelect::filter_value_of(bar.clone(), Some(json!("quarterly")))
                .unwrap()
                .as_str(),
            "quarterly"
        );
        assert_eq!(
            GenUiSelect::filter_value_of(bar.clone(), Some(json!("stale")))
                .unwrap()
                .as_str(),
            "annual"
        );

        let components = json!([
            { "id": "root", "component": "CustomBox", "slot": "qtr" },
            bar,
            { "id": "ann", "component": "Text", "text": "A", "visibleWhen": { "filter": "__proto__", "in": ["annual"] } },
            { "id": "qtr", "component": "Text", "text": "Q", "visibleWhen": { "filter": "__proto__", "in": ["quarterly"] } }
        ]);

        // `selection_of` returns __proto__-safe pairs array.
        let sel_pairs =
            GenUiSelect::selection_of(components.clone(), Some(json!([["flt", "quarterly"]])))
                .expect("selection_of");
        assert_eq!(sel_pairs, json!([["__proto__", "quarterly"]]));

        // `visible_ids` accepts pairs array selection and custom `child_ids_by_id`.
        let vis = GenUiSelect::visible_ids(
            components.clone(),
            sel_pairs.clone(),
            Some(json!([["root", ["flt", "ann", "qtr"]]])),
            None,
        )
        .expect("visible_ids");
        assert_eq!(vis, vec!["flt", "qtr", "root"]);

        // `is_visible` accepts pairs array with `__proto__`.
        assert!(
            GenUiSelect::is_visible(
                Some(json!({ "filter": "__proto__", "in": ["quarterly"] })),
                sel_pairs,
            )
            .unwrap()
        );

        // `enumerate_selections` parses camelCase FilterSpec and preserves `__proto__`.
        let filters = GenUiSelect::collect_filters(components).expect("collect_filters");
        let combos = GenUiSelect::enumerate_selections(filters).expect("enumerate_selections");
        assert_eq!(
            combos,
            json!([[["__proto__", "annual"]], [["__proto__", "quarterly"]]])
        );

        // Multi-filter Cartesian product order matches legacy select.
        let multi = GenUiSelect::enumerate_selections(json!([
            { "filterId": "a", "defaultValue": "1", "values": ["1", "2"] },
            { "filterId": "b", "defaultValue": "x", "values": ["x", "y"] }
        ]))
        .expect("multi enumerate");
        assert_eq!(
            multi,
            json!([
                [["a", "1"], ["b", "x"]],
                [["a", "1"], ["b", "y"]],
                [["a", "2"], ["b", "x"]],
                [["a", "2"], ["b", "y"]]
            ])
        );
    }
}
