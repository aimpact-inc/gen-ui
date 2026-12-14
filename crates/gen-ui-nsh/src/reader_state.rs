//! External `ReaderStateStore` living outside any mounted `<GenUiSurface>` (ADR-0001 D4).
//!
//! Backed directly by `gen_ui_core::ReaderStateStore`. Because NSH 0.9 `#[class]` `Instance<C>`
//! implements `Arg` rather than `JsValue`, `ReaderStateStore` allocates an opaque store ID
//! (`store.id() -> SharedString`) passed to `<GenUiSurface readerStateId={...} />`, while
//! `packages/nsh` wraps it ergonomically as `<GenUiSurface readerState={store} ... />`.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use nsh_core::{JsonValue, prelude::*};

static NEXT_STORE_ID: AtomicU64 = AtomicU64::new(1);

static STORE_REGISTRY: LazyLock<Mutex<BTreeMap<String, Arc<Mutex<gen_ui_core::ReaderStateStore>>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

type SubscriberList = Vec<(u64, Signal<u64>)>;

thread_local! {
    /// Engine-thread reactive subscribers keyed by store ID.
    static STORE_SUBSCRIBERS: RefCell<HashMap<String, SubscriberList>> =
        RefCell::new(HashMap::new());
    static NEXT_SUB_ID: RefCell<u64> = const { RefCell::new(1) };
}

fn allocate_store() -> (SharedString, Arc<Mutex<gen_ui_core::ReaderStateStore>>) {
    let n = NEXT_STORE_ID.fetch_add(1, Ordering::Relaxed);
    let id = format!("rs-{n}");
    let inner = Arc::new(Mutex::new(gen_ui_core::ReaderStateStore::new()));
    if let Ok(mut reg) = STORE_REGISTRY.lock() {
        reg.insert(id.clone(), Arc::clone(&inner));
    }
    (SharedString::from(id), inner)
}

fn remove_store(id: &str) {
    if let Ok(mut reg) = STORE_REGISTRY.lock() {
        reg.remove(id);
    }
    STORE_SUBSCRIBERS.with(|subs| {
        subs.borrow_mut().remove(id);
    });
}

/// Looks up the underlying `gen_ui_core::ReaderStateStore` for opaque `store_id`.
#[must_use]
pub(crate) fn lookup_store(
    store_id: &str,
) -> Option<Arc<Mutex<gen_ui_core::ReaderStateStore>>> {
    STORE_REGISTRY.lock().ok()?.get(store_id).cloned()
}

/// Notifies mounted `<GenUiSurface>` subscribers on this engine thread that `store_id` changed.
pub(crate) fn notify_store(store_id: &str) {
    // Only touch signals when a reactive runtime is entered on the current thread.
    if try_global::<ReactiveProbe>().is_none() {
        return;
    }
    let signals: Vec<Signal<u64>> = STORE_SUBSCRIBERS.with(|subs| {
        subs.borrow()
            .get(store_id)
            .map(|list| list.iter().map(|(_, s)| *s).collect())
            .unwrap_or_default()
    });
    for sig in signals {
        sig.update(|v| *v = v.wrapping_add(1));
    }
}

#[derive(Default)]
struct ReactiveProbe;

/// Subscribes `tick` to mutations of `store_id`, returning an unsubscribe token.
pub(crate) fn subscribe_store(store_id: &str, tick: Signal<u64>) -> u64 {
    let sub_id = NEXT_SUB_ID.with(|next| {
        let mut guard = next.borrow_mut();
        let id = *guard;
        *guard += 1;
        id
    });
    STORE_SUBSCRIBERS.with(|subs| {
        subs.borrow_mut()
            .entry(store_id.to_owned())
            .or_default()
            .push((sub_id, tick));
    });
    sub_id
}

/// Removes a previous subscription token for `store_id`.
pub(crate) fn unsubscribe_store(store_id: &str, sub_id: u64) {
    STORE_SUBSCRIBERS.with(|subs| {
        let mut map = subs.borrow_mut();
        if let Some(list) = map.get_mut(store_id) {
            list.retain(|(id, _)| *id != sub_id);
            if list.is_empty() {
                map.remove(store_id);
            }
        }
    });
}

/// Cloneable Rust handle owning an external `ReaderStateStore` entry.
///
/// Rust-only apps (`excelrs`, future `fin-ui` apps) create a `ReaderStateHandle::new()`,
/// pass `handle.id()` into `<GenUiSurface>`, and keep `handle` alive across mounts/unmounts.
/// Dropping the last clone removes the backing entry from the registry.
#[derive(Debug, Clone)]
pub struct ReaderStateHandle {
    inner: Arc<ReaderStateHandleInner>,
}

#[derive(Debug)]
struct ReaderStateHandleInner {
    id: SharedString,
    store: Arc<Mutex<gen_ui_core::ReaderStateStore>>,
}

impl Drop for ReaderStateHandleInner {
    fn drop(&mut self) {
        remove_store(&self.id);
    }
}

impl Default for ReaderStateHandle {
    fn default() -> Self {
        Self::new()
    }
}

impl ReaderStateHandle {
    /// Allocates a fresh external `ReaderStateStore` handle.
    #[must_use]
    pub fn new() -> Self {
        let (id, store) = allocate_store();
        Self {
            inner: Arc::new(ReaderStateHandleInner { id, store }),
        }
    }

    /// Returns the opaque store ID to pass to `<GenUiSurface reader_state_id={...} />`.
    #[must_use]
    pub fn id(&self) -> SharedString {
        self.inner.id.clone()
    }

    /// Reads stored component state for `(bot_id, item_key, component_id)`.
    #[must_use]
    pub fn get(&self, bot_id: &str, item_key: &str, component_id: &str) -> Option<JsonValue> {
        self.inner
            .store
            .lock()
            .ok()?
            .get(bot_id, item_key, component_id)
            .cloned()
    }

    /// Stores component state for `(bot_id, item_key, component_id)` and notifies mounted surfaces.
    pub fn set(&self, bot_id: &str, item_key: &str, component_id: &str, value: JsonValue) {
        if let Ok(mut store) = self.inner.store.lock() {
            store.set(bot_id, item_key, component_id, value);
        }
        notify_store(&self.inner.id);
    }

    /// Reads the reader's `/ui` draft for `(bot_id, item_key)` if it matches `rev`.
    #[must_use]
    pub fn ui_draft(&self, bot_id: &str, item_key: &str, rev: u64) -> Option<JsonValue> {
        self.inner
            .store
            .lock()
            .ok()?
            .ui_draft(bot_id, item_key, rev)
            .cloned()
    }

    /// Stores the reader's `/ui` draft for `(bot_id, item_key, rev)`.
    pub fn set_ui_draft(&self, bot_id: &str, item_key: &str, rev: u64, ui: JsonValue) {
        if let Ok(mut store) = self.inner.store.lock() {
            store.set_ui_draft(bot_id, item_key, rev, ui);
        }
        notify_store(&self.inner.id);
    }

    /// Revalidates stored component state against `components` on a revision change.
    pub fn revalidate_components(
        &self,
        bot_id: &str,
        item_key: &str,
        components: &[JsonValue],
    ) {
        if let Ok(mut store) = self.inner.store.lock() {
            store.revalidate_components(bot_id, item_key, components);
        }
        notify_store(&self.inner.id);
    }

    /// Runs a read-only closure against the underlying `gen_ui_core::ReaderStateStore`.
    pub fn with_core<R>(&self, f: impl FnOnce(&gen_ui_core::ReaderStateStore) -> R) -> R {
        let guard = self.inner.store.lock().expect("reader state lock");
        f(&guard)
    }
}

/// External reader state store exposed to TSX as a native NSH 0.9 `#[class]`.
///
/// Keeps tabs, filters (revalidated across `rev`), confirmations, and `/ui` drafts
/// (retained within one `rev` and reset on `rev` change) outside mounted `<GenUiSurface>` trees.
#[class]
#[derive(Debug)]
pub struct ReaderStateStore {
    handle: ReaderStateHandle,
}

impl Default for ReaderStateStore {
    fn default() -> Self {
        Self::new()
    }
}

#[class]
impl ReaderStateStore {
    /// Creates a new external reader state store.
    pub fn new() -> Self {
        Self {
            handle: ReaderStateHandle::new(),
        }
    }

    /// Returns the opaque store ID to pass to `<GenUiSurface readerStateId={...} />`.
    pub fn id(&self) -> SharedString {
        self.handle.id()
    }

    /// Reads stored component state (`Tabs`, `FilterBar`, `Confirm`) for `(botId, itemKey, componentId)`.
    pub fn get(
        &self,
        bot_id: SharedString,
        item_key: SharedString,
        component_id: SharedString,
    ) -> Option<JsonValue> {
        self.handle.get(&bot_id, &item_key, &component_id)
    }

    /// Stores component state for `(botId, itemKey, componentId)`.
    pub fn set(
        &mut self,
        bot_id: SharedString,
        item_key: SharedString,
        component_id: SharedString,
        value: JsonValue,
    ) {
        self.handle.set(&bot_id, &item_key, &component_id, value);
    }

    /// Reads the reader's `/ui` draft for `(botId, itemKey)` if it matches `rev`; drops older drafts.
    pub fn ui_draft(
        &mut self,
        bot_id: SharedString,
        item_key: SharedString,
        rev: u64,
    ) -> Option<JsonValue> {
        self.handle.ui_draft(&bot_id, &item_key, rev)
    }

    /// Stores the reader's `/ui` draft for `(botId, itemKey, rev)`.
    pub fn set_ui_draft(
        &mut self,
        bot_id: SharedString,
        item_key: SharedString,
        rev: u64,
        ui: JsonValue,
    ) {
        self.handle.set_ui_draft(&bot_id, &item_key, rev, ui);
    }

    /// Revalidates stored component state against `components` (a JSON array of component objects).
    pub fn revalidate_components(
        &mut self,
        bot_id: SharedString,
        item_key: SharedString,
        components: JsonValue,
    ) {
        if let Some(arr) = components.as_array() {
            self.handle.revalidate_components(&bot_id, &item_key, arr);
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn handle_persists_state_and_cleans_up_on_drop() {
        let id_str;
        {
            let handle = ReaderStateHandle::new();
            id_str = handle.id().to_string();
            assert!(lookup_store(&id_str).is_some());

            handle.set("bot1", "item1", "tabs1", json!(1));
            handle.set_ui_draft("bot1", "item1", 1, json!({ "note": "draft" }));
            assert_eq!(handle.get("bot1", "item1", "tabs1"), Some(json!(1)));
            assert_eq!(
                handle.ui_draft("bot1", "item1", 1),
                Some(json!({ "note": "draft" }))
            );
            assert_eq!(handle.ui_draft("bot1", "item1", 2), None);
        }
        assert!(lookup_store(&id_str).is_none());
    }
}
