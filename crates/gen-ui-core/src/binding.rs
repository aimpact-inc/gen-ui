//! Strict A2UI v1.0 `@path` two-way Data Model bindings and one-shot submit lock tracking.
//!
//! Per ADR-0001 D3 and `a2ui_protocol.md` (L986–1009), input controls bind strictly via
//! `{"@path": string}` (never legacy bare `{"path": string}`), creating missing paths on write.
//! Applications restrict writable paths or prefill solely through [`AdmissionPolicy`].

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::data_model::DataModel;
use crate::error::{CoreError, ErrorCode};
use crate::pointer::{
    find_forbidden_data_path_segment, is_relaxed_data_path, join_pointer, resolve_data_path,
};
use crate::policy::AdmissionPolicy;

/// Canonical A2UI v1.0 data binding `{"@path": "..."}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DataBinding {
    #[serde(rename = "@path")]
    pub path: String,
}

/// Returns `true` when `value` is a canonical A2UI v1.0 `{"@path": string}` object.
#[must_use]
pub fn is_data_binding(value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    map.len() == 1 && map.get("@path").is_some_and(Value::is_string)
}

/// Returns `true` when `value` uses the forbidden legacy bare `{"path": string}` shape.
#[must_use]
pub fn is_legacy_bare_path_binding(value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    !map.contains_key("@path") && map.get("path").is_some_and(Value::is_string)
}

/// Parses and strictly validates an A2UI v1.0 `{"@path": string}` binding object.
///
/// Explicitly rejects legacy non-`@` `{"path": "..."}` syntax with [`ErrorCode::LegacyBindingSyntax`].
pub fn parse_data_binding(value: &Value, pointer: &str) -> Result<DataBinding, CoreError> {
    let Some(map) = value.as_object() else {
        return Err(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            "DataBinding must be an object {\"@path\": string}",
        ));
    };

    if is_legacy_bare_path_binding(value) {
        return Err(CoreError::validation(
            ErrorCode::LegacyBindingSyntax,
            join_pointer(pointer, "path"),
            "Legacy non-'@' {path} binding is rejected in strict A2UI v1.0; use {\"@path\": ...}",
        ));
    }

    if map.len() != 1 || !map.contains_key("@path") {
        return Err(CoreError::validation(
            ErrorCode::SchemaInvalid,
            pointer,
            "DataBinding must contain exclusively the \"@path\" property",
        ));
    }

    let Some(raw_path) = map.get("@path").and_then(Value::as_str) else {
        return Err(CoreError::validation(
            ErrorCode::SchemaInvalid,
            join_pointer(pointer, "@path"),
            "DataBinding \"@path\" must be a string",
        ));
    };

    if !is_relaxed_data_path(raw_path) {
        return Err(CoreError::validation(
            ErrorCode::InvalidPointer,
            join_pointer(pointer, "@path"),
            format!("Invalid path syntax: '{raw_path}'"),
        ));
    }

    if let Some(forbidden) = find_forbidden_data_path_segment(raw_path) {
        return Err(CoreError::validation(
            ErrorCode::ForbiddenPathSegment,
            join_pointer(pointer, "@path"),
            format!("Forbidden path segment '{forbidden}' in path '{raw_path}'"),
        ));
    }

    Ok(DataBinding {
        path: raw_path.to_owned(),
    })
}

/// Reads the current value of `binding` from `model` resolved against `context_path`.
pub fn read_binding<'a>(
    model: &'a DataModel,
    binding: &DataBinding,
    context_path: &str,
) -> Result<Option<&'a Value>, CoreError> {
    let resolved = resolve_data_path(&binding.path, context_path);
    model.get(&resolved)
}

/// Performs a standard A2UI v1.0 two-way input write to `model` via `binding`,
/// creating missing paths and enforcing `policy` write-path rules.
///
/// Returns the resolved absolute RFC 6901 pointer that was updated.
pub fn write_binding(
    model: &mut DataModel,
    binding: &DataBinding,
    context_path: &str,
    value: Value,
    policy: &AdmissionPolicy,
) -> Result<String, CoreError> {
    let resolved = resolve_data_path(&binding.path, context_path);
    if let Some(max_bytes) = policy.max_path_bytes
        && resolved.len() > max_bytes
    {
        return Err(CoreError::policy(
            ErrorCode::WritePathForbidden,
            &resolved,
            format!(
                "Binding path '{resolved}' exceeds max_path_bytes ({} > {max_bytes})",
                resolved.len()
            ),
        ));
    }
    if !policy.is_write_path_allowed(&resolved) {
        return Err(CoreError::policy(
            ErrorCode::WritePathForbidden,
            &resolved,
            format!("Write path '{resolved}' is forbidden by AdmissionPolicy"),
        ));
    }
    model.set(&resolved, value, false)?;
    Ok(resolved)
}

/// What the reader already did with a `Form` or `Confirm` under one-shot submit locking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmitOutcome {
    Sent,
    Dismissed,
}

/// Tracks one-shot submit locks for `Form` and `Confirm` components on a surface.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmitLockTable {
    used: BTreeMap<String, SubmitOutcome>,
}

impl SubmitLockTable {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn state(&self, component_id: &str) -> Option<SubmitOutcome> {
        self.used.get(component_id).copied()
    }

    /// Checks whether `component_id` may be submitted without mutating lock state.
    pub fn check_unlocked(
        &self,
        component_id: &str,
        policy: &AdmissionPolicy,
        surface_id: Option<&str>,
    ) -> Result<(), CoreError> {
        if policy.one_shot_submit_lock && self.used.contains_key(component_id) {
            return Err(CoreError::policy(
                ErrorCode::SubmitLocked,
                format!("/components/{component_id}"),
                format!(
                    "Component '{component_id}' was already submitted and is locked by one_shot_submit_lock"
                ),
            )
            .with_opt_surface_id(surface_id));
        }
        Ok(())
    }

    /// Attempts to lock `component_id` as submitted when `policy.one_shot_submit_lock` is active.
    pub fn record_submit(
        &mut self,
        component_id: &str,
        outcome: SubmitOutcome,
        policy: &AdmissionPolicy,
        surface_id: Option<&str>,
    ) -> Result<(), CoreError> {
        self.check_unlocked(component_id, policy, surface_id)?;
        if policy.one_shot_submit_lock {
            self.used.insert(component_id.to_owned(), outcome);
        }
        Ok(())
    }

    /// Reopens any component IDs replaced by a subsequent `updateComponents` call.
    pub fn reopen_replaced<'a>(&mut self, replaced_ids: impl IntoIterator<Item = &'a str>) {
        for id in replaced_ids {
            self.used.remove(id);
        }
    }

    /// Clears all locks (e.g. when a surface is deleted or recreated).
    pub fn clear(&mut self) {
        self.used.clear();
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn binding_rejects_legacy_non_at_path() {
        let err =
            parse_data_binding(&json!({"path": "/ui/name"}), "/components/0/value").unwrap_err();
        assert_eq!(err.code, ErrorCode::LegacyBindingSyntax);
    }

    #[test]
    fn two_way_write_creates_missing_path_and_enforces_policy() {
        let binding = parse_data_binding(&json!({"@path": "/ui/email"}), "").unwrap();
        let mut model = DataModel::new();
        let policy = AdmissionPolicy::a2ui_default();
        let path = write_binding(&mut model, &binding, "/", json!("a@b.com"), &policy).unwrap();
        assert_eq!(path, "/ui/email");
        assert_eq!(
            read_binding(&model, &binding, "/").unwrap(),
            Some(&json!("a@b.com"))
        );

        let mut restricted = AdmissionPolicy::a2ui_default();
        restricted.writable_path_prefixes = Some(vec!["/ui/".to_owned()]);
        let bad_binding = parse_data_binding(&json!({"@path": "/verified/rev"}), "").unwrap();
        let err =
            write_binding(&mut model, &bad_binding, "/", json!(999), &restricted).unwrap_err();
        assert_eq!(err.code, ErrorCode::WritePathForbidden);
    }

    #[test]
    fn one_shot_submit_lock_blocks_second_submit_until_reopened() {
        let policy = AdmissionPolicy::excelrs_strict();
        let mut locks = SubmitLockTable::new();
        locks
            .record_submit("f1", SubmitOutcome::Sent, &policy, Some("s1"))
            .unwrap();
        let err = locks
            .record_submit("f1", SubmitOutcome::Sent, &policy, Some("s1"))
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::SubmitLocked);
        locks.reopen_replaced(["f1"]);
        locks
            .record_submit("f1", SubmitOutcome::Sent, &policy, Some("s1"))
            .unwrap();
    }
}
