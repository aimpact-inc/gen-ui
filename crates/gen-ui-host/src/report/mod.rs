//! Optional `report` feature module: `HostSurfaceItem`, citations, evidence checks,
//! `filter_empty_container`, revisioned edits (`baseRev`/`stale_base_rev`), `HostItemRecord` v1
//! `record`/`restore` (fail-closed), and generic `NumberComparator`.

pub mod admit;
pub mod citations;
pub mod filter_select;
pub mod item;
pub mod numbers;

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::admission::ComponentInstance;
use crate::error::{AdmissionError, AdmissionErrorCode, PresentationError, PresentationErrorCode};
use crate::host_binding::{AdmittedBindingRecord, HostBoundIdentity, Presentation};
use crate::upgrade::BlockStatus;

pub use admit::{ReportAdmitHooks, ReportAdmitOptions, ReportAdmitResult, ReportAdmitSuccess, admit_report_submission};
pub use citations::{collect_mounted_component_ids, validate_citations_and_evidence_numbers};
pub use filter_select::{
    check_filter_empty_containers, replace_visible_when, validate_filter_declarations,
};
pub use item::{HostItemConfig, HostSurfaceItem, RetryBeginInfo, RetryCommitOutcome};
pub use numbers::{
    GENERIC_NUMBER_UNITS, NumberCheckOptions, NumberComparator, NumberComparatorConfig,
    NumberExemptionInput, NumberScanOptions, NumberTokenUnit, NumberUnitExtension,
    ReportNumberToken, default_number_comparator, report_number_matches,
};

/// Closed union of all report error codes (`ADMISSION_ERROR_CODES` + `PRESENTATION_ERROR_CODES`
/// + `REPORT_SPECIFIC_ERROR_CODES`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportErrorCode {
    // Admission (21)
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
    // Presentation (3)
    PresentationDisallowed,
    LimitExceeded,
    QuotaExceeded,
    // Report-specific (6)
    CitationInvalid,
    EvidenceUnsupported,
    StaleBaseRev,
    FilterInvalid,
    FilterEmptyContainer,
    NoReadyBlock,
}

impl From<AdmissionErrorCode> for ReportErrorCode {
    fn from(code: AdmissionErrorCode) -> Self {
        match code {
            AdmissionErrorCode::RegistrationDataProp => Self::RegistrationDataProp,
            AdmissionErrorCode::RegistrationNumericProp => Self::RegistrationNumericProp,
            AdmissionErrorCode::RegistrationPropType => Self::RegistrationPropType,
            AdmissionErrorCode::RegistrationDeclaration => Self::RegistrationDeclaration,
            AdmissionErrorCode::BindingShape => Self::BindingShape,
            AdmissionErrorCode::BindingPath => Self::BindingPath,
            AdmissionErrorCode::BindingTemplate => Self::BindingTemplate,
            AdmissionErrorCode::BindingFunction => Self::BindingFunction,
            AdmissionErrorCode::TextNotString => Self::TextNotString,
            AdmissionErrorCode::TextRejected => Self::TextRejected,
            AdmissionErrorCode::TextMarkup => Self::TextMarkup,
            AdmissionErrorCode::AccessibilityModelText => Self::AccessibilityModelText,
            AdmissionErrorCode::MemberNotAllowed => Self::MemberNotAllowed,
            AdmissionErrorCode::DataModelWrite => Self::DataModelWrite,
            AdmissionErrorCode::InputPathOutsideUi => Self::InputPathOutsideUi,
            AdmissionErrorCode::CatalogNotInstalled => Self::CatalogNotInstalled,
            AdmissionErrorCode::SourceUntrusted => Self::SourceUntrusted,
            AdmissionErrorCode::SnapshotInvalid => Self::SnapshotInvalid,
            AdmissionErrorCode::IdentityImmutable => Self::IdentityImmutable,
            AdmissionErrorCode::SchemaInvalid => Self::SchemaInvalid,
            AdmissionErrorCode::BindingUnavailable => Self::BindingUnavailable,
        }
    }
}

impl From<PresentationErrorCode> for ReportErrorCode {
    fn from(code: PresentationErrorCode) -> Self {
        match code {
            PresentationErrorCode::PresentationDisallowed => Self::PresentationDisallowed,
            PresentationErrorCode::LimitExceeded => Self::LimitExceeded,
            PresentationErrorCode::QuotaExceeded => Self::QuotaExceeded,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReportError {
    pub code: ReportErrorCode,
    pub pointer: String,
    pub message: String,
}

impl ReportError {
    #[must_use]
    pub fn new(
        code: ReportErrorCode,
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

impl From<AdmissionError> for ReportError {
    fn from(err: AdmissionError) -> Self {
        Self {
            code: err.code.into(),
            pointer: err.pointer,
            message: err.message,
        }
    }
}

impl From<PresentationError> for ReportError {
    fn from(err: PresentationError) -> Self {
        Self {
            code: err.code.into(),
            pointer: err.pointer,
            message: err.message,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetryErrorCode {
    UnknownBlock,
    AttemptLimit,
    BlockReady,
    BindingUnavailable,
    BlockReplaced,
    SourceUntrusted,
    SnapshotInvalid,
    LimitExceeded,
}

impl RetryErrorCode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnknownBlock => "unknown_block",
            Self::AttemptLimit => "attempt_limit",
            Self::BlockReady => "block_ready",
            Self::BindingUnavailable => "binding_unavailable",
            Self::BlockReplaced => "block_replaced",
            Self::SourceUntrusted => "source_untrusted",
            Self::SnapshotInvalid => "snapshot_invalid",
            Self::LimitExceeded => "limit_exceeded",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceUnit {
    Plain,
    Percent,
    Ratio,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EvidenceNumber {
    pub value: f64,
    pub unit: EvidenceUnit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockAttemptRecord {
    pub attempt_id: String,
    pub status: BlockStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportBindingRecord {
    pub binding_name: String,
    pub component_type: String,
    pub catalog_id: String,
    pub source_id: String,
    pub snapshot_root: Value,
    pub digest: String,
    pub status: BlockStatus,
    pub attempts: Vec<BlockAttemptRecord>,
    pub evidence: Vec<EvidenceNumber>,
}

impl ReportBindingRecord {
    #[must_use]
    pub fn to_admitted(&self) -> AdmittedBindingRecord {
        AdmittedBindingRecord {
            binding_name: self.binding_name.clone(),
            component_type: self.component_type.clone(),
            catalog_id: self.catalog_id.clone(),
            source_id: self.source_id.clone(),
            snapshot_root: self.snapshot_root.clone(),
            digest: self.digest.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedEvidenceBlock {
    pub component_id: String,
    pub binding_name: String,
    pub component_type: String,
    pub catalog_id: String,
    pub source_id: String,
    pub snapshot_root: Value,
    pub digest: String,
    pub evidence: Vec<EvidenceNumber>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NumberCheckScopeKind {
    OwnBinding,
    Cited,
    Uncited,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumberCheckScope {
    pub text: String,
    pub pointer: String,
    pub component_id: String,
    pub component_type: String,
    pub presentation: Presentation,
    pub scope: NumberCheckScopeKind,
    pub cited: bool,
    pub evidence: Vec<EvidenceNumber>,
    pub source_blocks: Vec<PinnedEvidenceBlock>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NumberCheckResult {
    Ok,
    Err { token: String, reason: String },
}

#[derive(Debug, Clone, Default)]
pub struct PriorReportSurfaceState {
    pub components: Vec<ComponentInstance>,
    pub bindings: BTreeMap<String, ReportBindingRecord>,
    pub host_bound_identities: BTreeMap<String, HostBoundIdentity>,
    pub retired_host_bound_ids: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum EvidenceProjectionResult {
    Ok { value: Vec<EvidenceNumber> },
    Err { error: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostItemRecord {
    pub record_version: u64,
    pub item_id: String,
    pub presentation: Presentation,
    pub default_catalog_id: String,
    pub rev: u64,
    pub edits_used: u64,
    pub turns_opened: u64,
    pub model_calls: u64,
    pub components: Vec<Value>,
    pub bindings: BTreeMap<String, ReportBindingRecord>,
    pub host_bound_by_component_id: BTreeMap<String, HostBoundIdentity>,
    pub retired_host_bound_ids: Vec<String>,
    pub status_by_component_id: BTreeMap<String, BlockStatus>,
    pub ui_initial: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EditResult {
    #[serde(rename_all = "camelCase")]
    Ok { ok: bool, rev: u64, edits_used: u64 },
    #[serde(rename_all = "camelCase")]
    Err {
        ok: bool,
        code: ReportErrorCode,
        current_rev: u64,
        errors: Vec<ReportError>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RerunResult {
    #[serde(rename_all = "camelCase")]
    Snapshot {
        snapshot_root: Value,
        source_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Failed { failure_code: String },
    #[serde(rename_all = "camelCase")]
    Unavailable {
        #[serde(default)]
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RetryResult {
    #[serde(rename_all = "camelCase")]
    Ok {
        ok: bool,
        rev: u64,
        attempt_id: String,
        status: BlockStatus,
    },
    #[serde(rename_all = "camelCase")]
    Err {
        ok: bool,
        code: String,
        current_rev: u64,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceSummaryEnvelope {
    pub item_id: String,
    pub presentation: Presentation,
    pub rev: u64,
    pub digest: String,
    pub block_count: usize,
    pub ready_block_count: usize,
    pub degraded_block_count: usize,
    pub as_of: Option<String>,
}
