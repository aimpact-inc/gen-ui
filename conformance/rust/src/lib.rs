#![forbid(unsafe_code)]
//! Conformance-scoped native NSH 0.11 module (`"gen-ui-conformance/native"`) executing the
//! 29-case upstream `a2ui@5086aa3` adapter & accessibility corpus over real `gen-ui-core`
//! and `gen-ui-nsh` with zero production/WASM bundle bloat.

mod render;
mod session;

use nsh_core::{JsonValue, prelude::*};
use serde_json::{Value, json};

pub use render::{ConformanceSurface, ConformanceSurfaceElement, ConformanceSurfaceProps};

use crate::session::{
    ActionSideEffect, NotifyKind, create_session as create_session_impl,
    dispose_session as dispose_session_impl, lookup_session, notify_session,
};

/// Imperative bridge driving a [`ConformanceSurface`] from the NSH conformance harness app.
#[module]
pub struct ConformanceBridge;

#[module]
impl ConformanceBridge {
    /// Creates an isolated conformance session backed by `gen-ui-core` catalogs & Data Model.
    pub fn create_session(
        basic_catalog_doc: JsonValue,
        extra_catalogs: Option<JsonValue>,
        strict_mode: Option<bool>,
    ) -> Result<SharedString, String> {
        let extras = extra_catalogs
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let id = create_session_impl(basic_catalog_doc, extras, strict_mode.unwrap_or(true))?;
        Ok(SharedString::from(id))
    }

    /// Clears per-step captured `actions`, `errors`, and `outbound` buffers.
    pub fn clear_step_buffers(session_id: SharedString, _cx: &mut ModuleCx) {
        if let Some(sess) = lookup_session(&session_id)
            && let Ok(mut guard) = sess.lock()
        {
            guard.clear_step_buffers();
        }
    }

    /// Records pre-processor wire validation errors (strict v1.0 batch rejections).
    pub fn record_errors(session_id: SharedString, errors: JsonValue, _cx: &mut ModuleCx) {
        if let Some(sess) = lookup_session(&session_id)
            && let Ok(mut guard) = sess.lock()
            && let Some(arr) = errors.as_array()
        {
            guard.errors.extend(arr.iter().cloned());
        }
    }

    /// Parses and applies a validated batch of A2UI v1.0 wire messages to the session.
    pub fn process_messages(session_id: SharedString, batch: JsonValue, _cx: &mut ModuleCx) {
        let Some(sess) = lookup_session(&session_id) else {
            return;
        };
        let (notify, effects) = match sess.lock() {
            Ok(mut guard) => guard.process_messages(batch),
            Err(_) => (NotifyKind::None, Vec::new()),
        };
        for eff in effects {
            if let ActionSideEffect::OpenUrl(url) = eff {
                drop(open_url(url));
            }
        }
        notify_session(&session_id, notify);
    }

    /// Programmatically invokes `targetNode`'s action with explicit `userActivation` state.
    pub fn programmatic_invoke(
        session_id: SharedString,
        target_node: SharedString,
        user_activation: Option<bool>,
        _cx: &mut ModuleCx,
    ) -> Result<(), String> {
        let sess = lookup_session(&session_id)
            .ok_or_else(|| format!("Unknown conformance session '{session_id}'"))?;
        let (notify, effect) = {
            let mut guard = sess
                .lock()
                .map_err(|_| "Conformance session lock poisoned".to_owned())?;
            let surface_id = guard
                .active_surface_id
                .clone()
                .ok_or_else(|| format!("Missing surface for programmatic_invoke(\"{target_node}\")"))?;
            guard.invoke_action(
                &surface_id,
                &target_node,
                "/",
                None,
                user_activation.unwrap_or(false),
            )
        };
        if let ActionSideEffect::OpenUrl(url) = effect {
            drop(open_url(url));
        }
        notify_session(&session_id, notify);
        Ok(())
    }

    /// Unmounts and removes the active surface, releasing all subscriptions.
    pub fn unmount_surface(session_id: SharedString, _cx: &mut ModuleCx) {
        let Some(sess) = lookup_session(&session_id) else {
            return;
        };
        let notify = match sess.lock() {
            Ok(mut guard) => guard.unmount(),
            Err(_) => NotifyKind::None,
        };
        notify_session(&session_id, notify);
    }

    /// Returns a full inspection snapshot (`viewTree`, `viewIdentities`, `mountedNodes`,
    /// `dataModel`, `actions`, `errors`, `outbound`, `activeSubscriptions`, `disposed`, etc.).
    pub fn snapshot_state(
        session_id: SharedString,
        disposed_check_ids: Option<Vec<SharedString>>,
        _cx: &mut ModuleCx,
    ) -> JsonValue {
        let ids: Vec<String> = disposed_check_ids
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.to_string())
            .collect();
        let Some(sess) = lookup_session(&session_id) else {
            return json!({
                "viewTree": Value::Null,
                "viewIdentities": {},
                "mountedNodes": {},
                "dataModel": Value::Null,
                "actions": [],
                "errors": [],
                "outbound": [],
                "activeSubscriptions": 0,
                "surfaceRemoved": true,
                "surfaceIds": [],
                "themeAbsent": true,
                "disposed": {},
            });
        };
        match sess.lock() {
            Ok(guard) => guard.snapshot_state(&ids),
            Err(_) => Value::Null,
        }
    }

    /// Disposes a conformance session and frees its native registry entry.
    pub fn dispose_session(session_id: SharedString, _cx: &mut ModuleCx) {
        dispose_session_impl(&session_id);
    }
}

/// Native NSH 0.11 conformance module exported to TSX as `"gen-ui-conformance/native"`.
#[native_module("gen-ui-conformance/native")]
fn native(registry: &mut Registry) {
    registry.register::<ConformanceSurface>();
    registry.module::<ConformanceBridge>();
}
