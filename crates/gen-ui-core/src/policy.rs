//! Configurable application `AdmissionPolicy` (Tier 5 of ADR-0001 D3).
//!
//! Lower layers may only add restrictions; `AdmissionPolicy::a2ui_default()` imposes no
//! extra application restrictions beyond the A2UI v1.0 specification and upstream blueprint.
//! Field names match `conformance/vectors/policies.json` directly so named profiles deserialize
//! without a translation shim.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{CoreError, ErrorCode};
use crate::pointer::path_matches_prefix;

/// Media and URL-bearing component kinds blocked when `disallow_media_and_urls` is enabled.
pub const MEDIA_AND_URL_COMPONENTS: &[&str] = &["Image", "Video", "AudioPlayer", "Link"];

const fn default_true() -> bool {
    true
}

/// Configurable policy layered on top of A2UI v1.0 core semantics.
///
/// Defaults match pure A2UI v1.0 semantics (no extra app restrictions). Applications such
/// as `excelrs` or report Hosts tighten individual knobs without forking protocol semantics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmissionPolicy {
    /// Whether a component ID may be referenced by >1 parent or duplicated in one parent's child list.
    #[serde(default = "default_true")]
    pub allow_shared_children: bool,
    /// Optional hard limit on total components in a surface.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_components: Option<usize>,
    /// Optional 1-based nesting level ceiling from `root` (`root = 1`, direct child = `2`).
    /// Never relaxes A2UI's 50-edge global recursion limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<usize>,
    /// Optional hard limit on UTF-8 byte sum of model-supplied non-enum text strings in a surface.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_text_bytes: Option<usize>,
    /// Optional hard limit on number of messages in a single admitted batch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_messages: Option<usize>,
    /// Optional allow-list of component type names; when set, any other component type is rejected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_components: Option<BTreeSet<String>>,
    /// Explicit deny-list of component type names.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub denied_components: BTreeSet<String>,
    /// When `true`, forbids media/link components (`Image`, `Video`, `AudioPlayer`, `Link`),
    /// `url` / `format: "uri"` props, and markdown links/images in `markdown-subset` body text.
    #[serde(default)]
    pub disallow_media_and_urls: bool,
    /// When `false`, forbids model-supplied `createSurface.dataModel` prefill.
    #[serde(default = "default_true")]
    pub allow_data_model_prefill: bool,
    /// When `false`, rejects `updateDataModel` messages.
    #[serde(default = "default_true")]
    pub allow_update_data_model: bool,
    /// When `Some`, every input `@path` binding and write must match one of these prefixes (e.g. `["/ui/"]`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writable_path_prefixes: Option<Vec<String>>,
    /// Path prefixes that input bindings and writes may never target (e.g. `["/bindings/", "/status/"]`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forbidden_write_prefixes: Vec<String>,
    /// When `true`, input components (`TextField`, `ChoicePicker`, etc.) must sit inside a `Form`.
    #[serde(default)]
    pub require_inputs_in_form: bool,
    /// When `true`, a `Form` cannot be nested inside another `Form`.
    #[serde(default)]
    pub forbid_nested_forms: bool,
    /// When `true`, every input binding `@path` in a surface must be unique.
    #[serde(default)]
    pub require_unique_input_paths: bool,
    /// When `true`, a `Form` or `Confirm` accepts at most one submission until replaced by
    /// `updateComponents` or recreated by `createSurface`.
    #[serde(default)]
    pub one_shot_submit_lock: bool,
    /// Optional byte-length limit on input `@path` strings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_path_bytes: Option<usize>,
    /// Optional byte-length limit on action event names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_action_name_bytes: Option<usize>,
    /// Optional maximum number of options on `ChoicePicker`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_choice_options: Option<usize>,
}

impl Default for AdmissionPolicy {
    fn default() -> Self {
        Self::a2ui_default()
    }
}

impl AdmissionPolicy {
    /// Pure A2UI v1.0 defaults (`default_a2ui` profile).
    #[must_use]
    pub fn a2ui_default() -> Self {
        Self {
            allow_shared_children: true,
            max_components: None,
            max_depth: None,
            max_text_bytes: None,
            max_messages: None,
            allowed_components: None,
            denied_components: BTreeSet::new(),
            disallow_media_and_urls: false,
            allow_data_model_prefill: true,
            allow_update_data_model: true,
            writable_path_prefixes: None,
            forbidden_write_prefixes: Vec::new(),
            require_inputs_in_form: false,
            forbid_nested_forms: false,
            require_unique_input_paths: false,
            one_shot_submit_lock: false,
            max_path_bytes: None,
            max_action_name_bytes: None,
            max_choice_options: None,
        }
    }

    /// Strict preset matching `excelrs`'s actor surface policy (`excelrs_strict` profile).
    #[must_use]
    pub fn excelrs_strict() -> Self {
        let allowed: BTreeSet<String> = [
            "Column",
            "Row",
            "List",
            "Card",
            "Text",
            "Narrative",
            "Callout",
            "Badge",
            "Status",
            "Progress",
            "TextField",
            "ChoicePicker",
            "Form",
            "Confirm",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();

        Self {
            allow_shared_children: false,
            max_components: Some(200),
            max_depth: Some(12),
            max_text_bytes: Some(64 * 1024),
            max_messages: None,
            allowed_components: Some(allowed),
            denied_components: BTreeSet::new(),
            disallow_media_and_urls: true,
            allow_data_model_prefill: false,
            allow_update_data_model: false,
            writable_path_prefixes: None,
            forbidden_write_prefixes: Vec::new(),
            require_inputs_in_form: true,
            forbid_nested_forms: true,
            require_unique_input_paths: true,
            one_shot_submit_lock: true,
            max_path_bytes: None,
            max_action_name_bytes: None,
            max_choice_options: None,
        }
    }

    /// Host-bound `gen-ui` policy (`host_bound_genui` profile): forbids model prefill &
    /// `updateDataModel`, constrains input writes to `/ui/`, and protects `/bindings/` & `/status/`.
    #[must_use]
    pub fn host_bound_genui() -> Self {
        Self {
            allow_data_model_prefill: false,
            allow_update_data_model: false,
            writable_path_prefixes: Some(vec!["/ui/".to_owned()]),
            forbidden_write_prefixes: vec!["/bindings/".to_owned(), "/status/".to_owned()],
            ..Self::a2ui_default()
        }
    }

    /// Returns a named policy profile matching `conformance/vectors/policies.json`.
    #[must_use]
    pub fn from_profile_name(name: &str) -> Option<Self> {
        match name {
            "default_a2ui" => Some(Self::a2ui_default()),
            "excelrs_strict" => Some(Self::excelrs_strict()),
            "host_bound_genui" => Some(Self::host_bound_genui()),
            _ => None,
        }
    }

    /// Merges JSON override fields onto this policy, rejecting unknown fields fail-closed.
    pub fn with_overrides(&self, overrides: &Map<String, Value>) -> Result<Self, CoreError> {
        let mut base = serde_json::to_value(self)
            .map(|v| match v {
                Value::Object(m) => m,
                _ => unreachable!("AdmissionPolicy serializes to object"),
            })
            .map_err(|e| CoreError::validation(ErrorCode::SchemaInvalid, "", e.to_string()))?;

        const KNOWN_KEYS: &[&str] = &[
            "allow_shared_children",
            "max_components",
            "max_depth",
            "max_text_bytes",
            "max_messages",
            "allowed_components",
            "denied_components",
            "disallow_media_and_urls",
            "allow_data_model_prefill",
            "allow_update_data_model",
            "writable_path_prefixes",
            "forbidden_write_prefixes",
            "require_inputs_in_form",
            "forbid_nested_forms",
            "require_unique_input_paths",
            "one_shot_submit_lock",
            "max_path_bytes",
            "max_action_name_bytes",
            "max_choice_options",
        ];

        for (k, v) in overrides {
            if !KNOWN_KEYS.contains(&k.as_str()) {
                return Err(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    format!("/{k}"),
                    format!("Unknown AdmissionPolicy override field \"{k}\""),
                ));
            }
            if v.is_null() {
                base.remove(k);
            } else {
                base.insert(k.clone(), v.clone());
            }
        }

        serde_json::from_value(Value::Object(base))
            .map_err(|e| CoreError::validation(ErrorCode::SchemaInvalid, "", e.to_string()))
    }

    /// Checks whether a component type is permitted by this policy.
    pub fn check_component_allowed(&self, component_type: &str) -> Result<(), ErrorCode> {
        if self.disallow_media_and_urls && MEDIA_AND_URL_COMPONENTS.contains(&component_type) {
            return Err(ErrorCode::MediaOrUrlForbidden);
        }
        if self.denied_components.contains(component_type) {
            return Err(ErrorCode::ComponentNotAllowed);
        }
        if let Some(allowed) = &self.allowed_components
            && !allowed.contains(component_type)
        {
            return Err(ErrorCode::ComponentNotAllowed);
        }
        Ok(())
    }

    /// Checks whether a data-model path is writable under this policy's prefix rules.
    #[must_use]
    pub fn is_write_path_allowed(&self, path: &str) -> bool {
        if self
            .forbidden_write_prefixes
            .iter()
            .any(|prefix| path_matches_prefix(path, prefix))
        {
            return false;
        }
        if let Some(allowed) = &self.writable_path_prefixes {
            return allowed
                .iter()
                .any(|prefix| path_matches_prefix(path, prefix));
        }
        true
    }
}

/// A2UI v1.0 protocol-level validation toggles (distinct from application `AdmissionPolicy`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationConfig {
    #[serde(default)]
    pub allow_orphan_components: bool,
    #[serde(default)]
    pub allow_dangling_references: bool,
    #[serde(default)]
    pub allow_missing_root: bool,
    #[serde(default)]
    pub allow_unknown_elements: bool,
}

impl Default for ValidationConfig {
    fn default() -> Self {
        Self::strict()
    }
}

impl ValidationConfig {
    /// Strict A2UI v1.0 integrity boundary configuration.
    #[must_use]
    pub const fn strict() -> Self {
        Self {
            allow_orphan_components: false,
            allow_dangling_references: false,
            allow_missing_root: false,
            allow_unknown_elements: false,
        }
    }

    /// Stage-1 streaming ingestion config allowing deferred references and missing root until commit.
    #[must_use]
    pub const fn deferred() -> Self {
        Self {
            allow_orphan_components: true,
            allow_dangling_references: true,
            allow_missing_root: true,
            allow_unknown_elements: false,
        }
    }

    /// Permissive validation config allowing deferred refs, missing root, orphans, and unknown elements.
    #[must_use]
    pub const fn permissive() -> Self {
        Self {
            allow_orphan_components: true,
            allow_dangling_references: true,
            allow_missing_root: true,
            allow_unknown_elements: true,
        }
    }
}
