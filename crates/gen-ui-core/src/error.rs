//! Structured error types and diagnostic codes for `gen-ui-core`.

use std::fmt;

use serde::{Deserialize, Serialize};

/// High-level A2UI v1.0 / `gen-ui-core` error category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ErrorCategory {
    ValidationError,
    IntegrityError,
    RecursionError,
    CatalogError,
    PolicyError,
    DataError,
    ExpressionError,
}

/// Closed set of machine-readable error codes emitted by `gen-ui-core`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    SchemaInvalid,
    UnknownComponent,
    CatalogNotInstalled,
    DuplicateComponentId,
    MissingRoot,
    DanglingReference,
    SelfReference,
    CircularReference,
    OrphanComponent,
    MaxDepthExceeded,
    PolicyMaxDepthExceeded,
    UnallowedParent,
    UnallowedChild,
    SharedChildForbidden,
    DuplicateChildInParent,
    MaxComponentsExceeded,
    MaxTextBytesExceeded,
    MaxMessagesExceeded,
    ComponentNotAllowed,
    MediaOrUrlForbidden,
    PrefillForbidden,
    WritePathForbidden,
    InputOutsideForm,
    NestedFormForbidden,
    DuplicateInputPath,
    SubmitLocked,
    StaleRevision,
    LegacyBindingSyntax,
    InvalidPointer,
    ForbiddenPathSegment,
    SurfaceAlreadyExists,
    SurfaceNotFound,
    DataModelError,
    ExpressionError,
}

/// A structured validation, topology, policy, data-model, or expression error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreError {
    pub category: ErrorCategory,
    pub code: ErrorCode,
    pub pointer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface_id: Option<String>,
    pub message: String,
}

impl CoreError {
    #[must_use]
    pub fn new(
        category: ErrorCategory,
        code: ErrorCode,
        pointer: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            category,
            code,
            pointer: pointer.into(),
            surface_id: None,
            message: message.into(),
        }
    }

    #[must_use]
    pub fn with_surface_id(mut self, surface_id: impl Into<String>) -> Self {
        self.surface_id = Some(surface_id.into());
        self
    }

    #[must_use]
    pub fn with_opt_surface_id(mut self, surface_id: Option<&str>) -> Self {
        if let Some(id) = surface_id {
            self.surface_id = Some(id.to_owned());
        }
        self
    }

    #[must_use]
    pub fn validation(
        code: ErrorCode,
        pointer: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self::new(ErrorCategory::ValidationError, code, pointer, message)
    }

    #[must_use]
    pub fn integrity(
        code: ErrorCode,
        pointer: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self::new(ErrorCategory::IntegrityError, code, pointer, message)
    }

    #[must_use]
    pub fn recursion(pointer: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(
            ErrorCategory::RecursionError,
            ErrorCode::MaxDepthExceeded,
            pointer,
            message,
        )
    }

    #[must_use]
    pub fn catalog(pointer: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(
            ErrorCategory::CatalogError,
            ErrorCode::CatalogNotInstalled,
            pointer,
            message,
        )
    }

    #[must_use]
    pub fn policy(code: ErrorCode, pointer: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(ErrorCategory::PolicyError, code, pointer, message)
    }

    #[must_use]
    pub fn data(code: ErrorCode, pointer: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(ErrorCategory::DataError, code, pointer, message)
    }

    #[must_use]
    pub fn expression(pointer: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(
            ErrorCategory::ExpressionError,
            ErrorCode::ExpressionError,
            pointer,
            message,
        )
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(surface_id) = &self.surface_id {
            write!(
                f,
                "[{:?}/{:?}] surface '{}' at '{}': {}",
                self.category, self.code, surface_id, self.pointer, self.message
            )
        } else {
            write!(
                f,
                "[{:?}/{:?}] at '{}': {}",
                self.category, self.code, self.pointer, self.message
            )
        }
    }
}

impl std::error::Error for CoreError {}
