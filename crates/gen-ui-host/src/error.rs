//! Closed diagnostic error codes and error structs for `gen-ui-host`.

use std::fmt;

use serde::{Deserialize, Serialize};

/// Closed list of 21 admission error codes (ADR-068 D3).
pub const ADMISSION_ERROR_CODES: &[&str] = &[
    "registration_data_prop",
    "registration_numeric_prop",
    "registration_prop_type",
    "registration_declaration",
    "binding_shape",
    "binding_path",
    "binding_template",
    "binding_function",
    "text_not_string",
    "text_rejected",
    "text_markup",
    "accessibility_model_text",
    "member_not_allowed",
    "data_model_write",
    "input_path_outside_ui",
    "catalog_not_installed",
    "source_untrusted",
    "snapshot_invalid",
    "identity_immutable",
    "schema_invalid",
    "binding_unavailable",
];

/// Closed list of 3 presentation error codes (ADR-068 D2, D3.6, D6).
pub const PRESENTATION_ERROR_CODES: &[&str] = &[
    "presentation_disallowed",
    "limit_exceeded",
    "quota_exceeded",
];

/// Closed list of 6 report-specific error codes (ADR-068 D3.5, D3.6, D6, D7).
#[cfg(feature = "report")]
pub const REPORT_SPECIFIC_ERROR_CODES: &[&str] = &[
    "citation_invalid",
    "evidence_unsupported",
    "stale_base_rev",
    "filter_invalid",
    "filter_empty_container",
    "no_ready_block",
];

/// Closed list of 8 single-block retry error codes (ADR-068 D2, D3.7).
#[cfg(feature = "report")]
pub const RETRY_ERROR_CODES: &[&str] = &[
    "unknown_block",
    "attempt_limit",
    "block_ready",
    "binding_unavailable",
    "block_replaced",
    "source_untrusted",
    "snapshot_invalid",
    "limit_exceeded",
];

/// Closed enum of A2UI v1.0 & Host-binding admission error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdmissionErrorCode {
    RegistrationDataProp,
    RegistrationNumericProp,
    RegistrationPropType,
    RegistrationDeclaration,
    BindingShape,
    BindingPath,
    BindingTemplate,
    BindingFunction,
    TextNotString,
    TextRejected,
    TextMarkup,
    AccessibilityModelText,
    MemberNotAllowed,
    DataModelWrite,
    InputPathOutsideUi,
    CatalogNotInstalled,
    SourceUntrusted,
    SnapshotInvalid,
    IdentityImmutable,
    SchemaInvalid,
    BindingUnavailable,
}

impl AdmissionErrorCode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RegistrationDataProp => "registration_data_prop",
            Self::RegistrationNumericProp => "registration_numeric_prop",
            Self::RegistrationPropType => "registration_prop_type",
            Self::RegistrationDeclaration => "registration_declaration",
            Self::BindingShape => "binding_shape",
            Self::BindingPath => "binding_path",
            Self::BindingTemplate => "binding_template",
            Self::BindingFunction => "binding_function",
            Self::TextNotString => "text_not_string",
            Self::TextRejected => "text_rejected",
            Self::TextMarkup => "text_markup",
            Self::AccessibilityModelText => "accessibility_model_text",
            Self::MemberNotAllowed => "member_not_allowed",
            Self::DataModelWrite => "data_model_write",
            Self::InputPathOutsideUi => "input_path_outside_ui",
            Self::CatalogNotInstalled => "catalog_not_installed",
            Self::SourceUntrusted => "source_untrusted",
            Self::SnapshotInvalid => "snapshot_invalid",
            Self::IdentityImmutable => "identity_immutable",
            Self::SchemaInvalid => "schema_invalid",
            Self::BindingUnavailable => "binding_unavailable",
        }
    }

    /// Projects a `gen-ui-core` [`gen_ui_core::ErrorCode`] onto the closed Host admission code set.
    #[must_use]
    pub const fn from_core(code: gen_ui_core::ErrorCode) -> Self {
        match code {
            gen_ui_core::ErrorCode::CatalogNotInstalled => Self::CatalogNotInstalled,
            _ => Self::SchemaInvalid,
        }
    }
}

/// High-level A2UI v1.0 error category emitted by message validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum A2uiErrorCategory {
    ValidationError,
    RecursionError,
    IntegrityError,
    CatalogError,
}

impl A2uiErrorCategory {
    /// Projects a `gen-ui-core` [`gen_ui_core::ErrorCategory`] onto [`A2uiErrorCategory`],
    /// preserving `ValidationError`, `RecursionError`, `IntegrityError`, and `CatalogError`.
    #[must_use]
    pub const fn from_core(category: gen_ui_core::ErrorCategory) -> Self {
        match category {
            gen_ui_core::ErrorCategory::ValidationError
            | gen_ui_core::ErrorCategory::PolicyError
            | gen_ui_core::ErrorCategory::DataError
            | gen_ui_core::ErrorCategory::ExpressionError => Self::ValidationError,
            gen_ui_core::ErrorCategory::RecursionError => Self::RecursionError,
            gen_ui_core::ErrorCategory::IntegrityError => Self::IntegrityError,
            gen_ui_core::ErrorCategory::CatalogError => Self::CatalogError,
        }
    }
}

/// Structured admission error carrying a closed code and RFC 6901 JSON Pointer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmissionError {
    pub code: AdmissionErrorCode,
    pub pointer: String,
    pub message: String,
}

impl AdmissionError {
    #[must_use]
    pub fn new(
        code: AdmissionErrorCode,
        pointer: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code,
            pointer: pointer.into(),
            message: message.into(),
        }
    }

    /// Converts a [`gen_ui_core::CoreError`] into a Host [`AdmissionError`].
    #[must_use]
    pub fn from_core(err: gen_ui_core::CoreError) -> Self {
        Self {
            code: AdmissionErrorCode::from_core(err.code),
            pointer: err.pointer,
            message: err.message,
        }
    }
}

impl fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "[{}] at '{}': {}",
            self.code.as_str(),
            self.pointer,
            self.message
        )
    }
}

impl std::error::Error for AdmissionError {}

/// A2UI v1.0 message validation error carrying category and optional `surfaceId`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2uiMessageValidationError {
    pub category: A2uiErrorCategory,
    pub code: AdmissionErrorCode,
    pub pointer: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface_id: Option<String>,
}

impl A2uiMessageValidationError {
    #[must_use]
    pub fn new(
        category: A2uiErrorCategory,
        code: AdmissionErrorCode,
        pointer: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            category,
            code,
            pointer: pointer.into(),
            message: message.into(),
            surface_id: None,
        }
    }

    #[must_use]
    pub fn validation(
        code: AdmissionErrorCode,
        pointer: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self::new(A2uiErrorCategory::ValidationError, code, pointer, message)
    }

    /// Converts a [`gen_ui_core::CoreError`] into a Host [`A2uiMessageValidationError`],
    /// preserving category, pointer, message, and optional `surface_id`.
    #[must_use]
    pub fn from_core(err: gen_ui_core::CoreError) -> Self {
        Self {
            category: A2uiErrorCategory::from_core(err.category),
            code: AdmissionErrorCode::from_core(err.code),
            pointer: err.pointer,
            message: err.message,
            surface_id: err.surface_id,
        }
    }

    #[must_use]
    pub fn with_surface_id(mut self, surface_id: Option<&str>) -> Self {
        if let Some(id) = surface_id {
            self.surface_id = Some(id.to_owned());
        }
        self
    }

    #[must_use]
    pub fn into_admission_error(self) -> AdmissionError {
        AdmissionError {
            code: self.code,
            pointer: self.pointer,
            message: self.message,
        }
    }
}

/// Closed enum of presentation error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresentationErrorCode {
    PresentationDisallowed,
    LimitExceeded,
    QuotaExceeded,
}

impl PresentationErrorCode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PresentationDisallowed => "presentation_disallowed",
            Self::LimitExceeded => "limit_exceeded",
            Self::QuotaExceeded => "quota_exceeded",
        }
    }
}

/// Presentation allow-list, structural limit, or Turn quota error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PresentationError {
    pub code: PresentationErrorCode,
    pub pointer: String,
    pub message: String,
}

impl PresentationError {
    #[must_use]
    pub fn new(
        code: PresentationErrorCode,
        pointer: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code,
            pointer: pointer.into(),
            message: message.into(),
        }
    }
}
