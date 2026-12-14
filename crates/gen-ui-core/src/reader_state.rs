//! External `ReaderStateStore` (ADR-068 D2, ADR-0001 D4).
//!
//! Keeps component state (tabs, filters, confirmations) keyed by `(bot_id, item_key, component_id)`
//! across revisions with revalidation, and keeps the reader's `/ui` draft keyed by `(bot_id, item_key, rev)`
//! so it persists within one revision and resets when `rev` changes.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
struct ItemKey {
    bot_id: String,
    item_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct UiDraft {
    rev: u64,
    ui: Value,
}

/// UI-free reader state store living outside any mounted surface.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReaderStateStore {
    items: BTreeMap<ItemKey, BTreeMap<String, Value>>,
    ui_drafts: BTreeMap<ItemKey, UiDraft>,
}

impl ReaderStateStore {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Reads stored component state (tab index, filter value, etc.) for `(bot_id, item_key, component_id)`.
    #[must_use]
    pub fn get(&self, bot_id: &str, item_key: &str, component_id: &str) -> Option<&Value> {
        let key = ItemKey {
            bot_id: bot_id.to_owned(),
            item_key: item_key.to_owned(),
        };
        self.items.get(&key)?.get(component_id)
    }

    /// Stores component state for `(bot_id, item_key, component_id)`.
    pub fn set(&mut self, bot_id: &str, item_key: &str, component_id: &str, value: Value) {
        let key = ItemKey {
            bot_id: bot_id.to_owned(),
            item_key: item_key.to_owned(),
        };
        self.items
            .entry(key)
            .or_default()
            .insert(component_id.to_owned(), value);
    }

    /// Returns the reader's `/ui` draft for `(bot_id, item_key)` if it matches `rev`.
    ///
    /// If a draft exists for a different revision, it is dropped and `None` is returned.
    pub fn ui_draft(&mut self, bot_id: &str, item_key: &str, rev: u64) -> Option<&Value> {
        let key = ItemKey {
            bot_id: bot_id.to_owned(),
            item_key: item_key.to_owned(),
        };
        let matches_rev = self.ui_drafts.get(&key).is_some_and(|d| d.rev == rev);
        if matches_rev {
            self.ui_drafts.get(&key).map(|d| &d.ui)
        } else {
            self.ui_drafts.remove(&key);
            None
        }
    }

    /// Stores the reader's `/ui` draft for `(bot_id, item_key, rev)`, replacing any earlier draft.
    pub fn set_ui_draft(&mut self, bot_id: &str, item_key: &str, rev: u64, ui: Value) {
        let key = ItemKey {
            bot_id: bot_id.to_owned(),
            item_key: item_key.to_owned(),
        };
        self.ui_drafts.insert(key, UiDraft { rev, ui });
    }

    /// Revalidates an item's stored component state using a caller-supplied revalidator function.
    ///
    /// Returning `Some(next)` keeps/updates the entry; returning `None` removes it.
    pub fn revalidate<F>(&mut self, bot_id: &str, item_key: &str, mut revalidate_fn: F)
    where
        F: FnMut(&str, &Value) -> Option<Value>,
    {
        let key = ItemKey {
            bot_id: bot_id.to_owned(),
            item_key: item_key.to_owned(),
        };
        let Some(item) = self.items.get_mut(&key) else {
            return;
        };
        let ids: Vec<String> = item.keys().cloned().collect();
        for comp_id in ids {
            let next = item
                .get(&comp_id)
                .and_then(|val| revalidate_fn(&comp_id, val));
            match next {
                Some(v) => {
                    item.insert(comp_id, v);
                }
                None => {
                    item.remove(&comp_id);
                }
            }
        }
    }

    /// Standard cross-revision revalidation contract (`conformance/vectors/README.md` §5):
    ///
    /// - Missing component ID -> removed.
    /// - `Tabs` -> kept iff stored value is a non-negative integer `< tabs.len()`.
    /// - `FilterBar` -> kept iff stored value is a string matching some `option.value` in `options`.
    /// - `Confirm` -> kept while component remains a `Confirm`.
    /// - Any other component type -> removed.
    pub fn revalidate_components(&mut self, bot_id: &str, item_key: &str, components: &[Value]) {
        let by_id: BTreeMap<&str, &Value> = components
            .iter()
            .filter_map(|c| c.get("id").and_then(Value::as_str).map(|id| (id, c)))
            .collect();

        self.revalidate(bot_id, item_key, |comp_id, stored| {
            let comp = by_id.get(comp_id)?;
            let kind = comp.get("component").and_then(Value::as_str)?;
            match kind {
                "Tabs" => {
                    let tabs = comp.get("tabs").and_then(Value::as_array)?;
                    let idx = stored.as_u64()? as usize;
                    // Reject float representations like 1.5 (as_u64 already rejects non-integers).
                    if idx < tabs.len() {
                        Some(stored.clone())
                    } else {
                        None
                    }
                }
                "FilterBar" => {
                    let s = stored.as_str()?;
                    let opts = comp.get("options").and_then(Value::as_array)?;
                    if opts
                        .iter()
                        .any(|o| o.get("value").and_then(Value::as_str) == Some(s))
                    {
                        Some(stored.clone())
                    } else {
                        None
                    }
                }
                "Confirm" => Some(stored.clone()),
                _ => None,
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn reader_state_persists_valid_tabs_and_filters_and_resets_draft_on_rev_change() {
        let mut store = ReaderStateStore::new();
        store.set("bot1", "item1", "tabs1", json!(1));
        store.set("bot1", "item1", "f1", json!("q2"));
        store.set_ui_draft("bot1", "item1", 1, json!({ "email": "ada@example.com" }));

        assert_eq!(
            store.ui_draft("bot1", "item1", 1),
            Some(&json!({ "email": "ada@example.com" }))
        );
        assert_eq!(store.ui_draft("bot1", "item1", 2), None);
        // Dropped after rev mismatch:
        assert_eq!(store.ui_draft("bot1", "item1", 1), None);

        let rev2_components = vec![
            json!({
                "id": "tabs1",
                "component": "Tabs",
                "tabs": [{ "title": "OnlyOne", "child": "t1" }]
            }),
            json!({
                "id": "f1",
                "component": "FilterBar",
                "filterId": "period",
                "label": "Period",
                "defaultValue": "q1",
                "options": [
                    { "label": "Q1", "value": "q1" },
                    { "label": "Q2", "value": "q2" }
                ]
            }),
        ];
        store.revalidate_components("bot1", "item1", &rev2_components);
        assert_eq!(store.get("bot1", "item1", "tabs1"), None);
        assert_eq!(store.get("bot1", "item1", "f1"), Some(&json!("q2")));
    }
}
