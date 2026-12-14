#![forbid(unsafe_code)]
//! UI-free A2UI v1.0 Host engine (`gen-ui-host`) built on top of `gen-ui-core`.
//!
//! Zero `nsh-*` dependencies, zero JS/DOM dependencies, and modularly feature-gated so non-report
//! consumers can disable the `report` feature (`default-features = false`) while retaining
//! `admission`, `host_binding`, `presentation`, `upgrade`, and `text`.

pub mod admission;
pub mod error;
pub mod host_binding;
pub mod presentation;
#[cfg(feature = "report")]
pub mod report;
pub mod text;
pub mod upgrade;

pub use admission::{
    A2uiV1MessageValidator, AllowedCallers, CallerRole, ComAimpactGenuiDeclaration,
    ComAimpactGenuiHostBoundDeclaration, ComponentChildRefs, ComponentInstance,
    ExtractedChildRef, PrepareResult, RegisteredCatalog, RegisteredComponent, RegisteredFunction,
    SUPPORTED_FORMATS, SchemaEvalStringMatch, StringMatchKind, TextFormatMap, TopologyEntry,
    ValidateComponentOptions, ValidateComponentResult, ValidateFunctionCallOptions,
    ValidationConfig, builtin_common_defs, canonical_json, cmp_utf16,
    collect_effective_properties, collect_reachable_component_ids, collect_template_reachable_ids,
    describe_untrusted_value, escape_pointer_token, extract_component_child_refs,
    extract_component_children, is_strict_json_pointer, is_valid_format, is_valid_uax31_identifier,
    json_deep_equal, local_def_name, register_v1_catalog, resolve_common_type_ref,
    resolve_schema_ref, snapshot_digest, unescape_pointer_token, validate_a2ui_messages,
    validate_common_type, validate_payload_depth_and_paths, validate_supported_schema_subset,
    validate_surface_topology, validate_v1_component, validate_v1_function_call,
    validate_value_against_schema, validate_value_against_schema_with_text,
};
pub use error::{
    A2uiErrorCategory, A2uiMessageValidationError, ADMISSION_ERROR_CODES, AdmissionError,
    AdmissionErrorCode, PRESENTATION_ERROR_CODES, PresentationError, PresentationErrorCode,
};
pub use host_binding::{
    AdmitHooks, AdmitOptions, AdmitResult, AdmitSuccess, AdmittedBindingRecord,
    AllowedPolicyMember, BindingResolveResult, COM_AIMPACT_GENUI_EXTENSION_KEY, CatalogPolicy,
    CheckTextInput, CheckTextResult, CheckedTextField, HostBoundIdentity, OwnBindingContext,
    Presentation, PriorSurfaceState, SnapshotProjectionResult, SnapshotValidationResult,
    admit_model_submission, admit_snapshot_value, check_collected_text_fields_are_strings,
    check_component_channel_rules, check_host_bound_syntax, check_model_channel_members,
    collect_component_text_fields, filter_model_text_fields, find_nested_function_call,
    input_binding_prop_for_component, is_exact_data_binding_schema, is_exact_visible_when_schema,
    lookup_component_catalog, parse_host_binding_path, parse_ui_input_path, register_catalog,
    run_check_text_for_fields, snapshot_validator_key, validate_com_aimpact_genui_declaration,
};
pub use presentation::{
    ComponentKindClass, DEFAULT_CALLOUT_COMPONENTS, DEFAULT_FILTER_COMPONENTS,
    DEFAULT_LAYOUT_COMPONENTS, DEFAULT_NARRATIVE_COMPONENTS, PartialReportRoleSets,
    PresentationLimits, PresentationPolicy, PresentationTurnUsage, PresentationsConfig,
    ReportRoleSets, TurnQuotaTracker, check_payload_bytes_limit, check_presentation_components,
    check_surface_structural_limits, classify_component_kind, get_presentation_policy,
    is_component_allowed_in_presentation, is_filter_component, is_host_bound_component,
    is_layout_component, is_narrative_or_callout_component, resolve_report_role_sets,
    utf8_byte_length,
};
pub use text::{
    GENUI_EXTENSION_KEY, ModelTextFormat, ParsedText, TextBlock, TextDocument, TextInline,
    TextListItem, TextMarkupError, parse_model_text, project_plain_text, text_format_of,
};
pub use upgrade::{
    A2uiCreateSurfaceBody, A2uiCreateSurfaceMessage, A2uiProjectedDataModel, BlockStatus,
    DEFAULT_STANDARD_CATALOG_ID, ProjectSurfaceInput, RendererReadEnvelope, UpgradeReason,
    project_surface_for_renderer,
};

#[cfg(feature = "report")]
pub use error::{REPORT_SPECIFIC_ERROR_CODES, RETRY_ERROR_CODES};
#[cfg(feature = "report")]
pub use report::{
    BlockAttemptRecord, EditResult, EvidenceNumber, EvidenceProjectionResult, EvidenceUnit,
    GENERIC_NUMBER_UNITS, HostItemConfig, HostItemRecord, HostSurfaceItem, NumberCheckOptions,
    NumberCheckResult, NumberCheckScope, NumberCheckScopeKind, NumberComparator,
    NumberComparatorConfig, NumberExemptionInput, NumberScanOptions, NumberTokenUnit,
    NumberUnitExtension, PinnedEvidenceBlock, PriorReportSurfaceState, ReportAdmitHooks,
    ReportAdmitOptions, ReportAdmitResult, ReportAdmitSuccess, ReportBindingRecord, ReportError,
    ReportErrorCode, ReportNumberToken, RerunResult, RetryBeginInfo, RetryCommitOutcome,
    RetryErrorCode, RetryResult, SurfaceSummaryEnvelope, admit_report_submission,
    check_filter_empty_containers, collect_mounted_component_ids, default_number_comparator,
    replace_visible_when, report_number_matches, validate_citations_and_evidence_numbers,
    validate_filter_declarations,
};
