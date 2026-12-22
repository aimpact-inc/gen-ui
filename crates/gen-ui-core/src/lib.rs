#![forbid(unsafe_code)]
//! UI-free A2UI v1.0 single-authority Rust core engine (`gen-ui-core`).
//!
//! Zero `nsh-*` dependencies, zero JS/DOM dependencies, and zero heavy Unicode regex or
//! runtime schema-generator tables. Designed for native Rust consumers (`excelrs`, `gen-ui-nsh`,
//! `gen-ui-host`) and `wasm32-unknown-unknown` (`gen-ui-wasm` on Node, Bun, and Cloudflare `workerd`).

pub mod binding;
pub mod catalog;
pub mod data_model;
pub mod error;
pub mod expressions;
pub mod identifier;
pub mod pointer;
pub mod policy;
pub mod protocol;
pub mod reader_state;
pub mod schema;
pub mod text;
pub mod topology;
pub mod validation;
pub mod visibility;

pub use binding::{
    DataBinding, SubmitLockTable, SubmitOutcome, is_data_binding, is_legacy_bare_path_binding,
    parse_data_binding, read_binding, write_binding,
};
pub use catalog::{
    AllowedCallers, CatalogRegistry, ComponentChildRefs, RegisteredCatalog, RegisteredComponent,
    RegisteredFunction, extract_component_child_refs, is_schema_checkable, register_v1_catalog,
};
pub use data_model::DataModel;
pub use error::{CoreError, ErrorCategory, ErrorCode};
pub use expressions::{
    EvalContext, ExpressionPart, coerce_dynamic_boolean, eval_format_string,
    evaluate_dynamic_value, evaluate_function_call, invoke_builtin_function, is_function_call,
    parse_expression_template, stringify_interpolated,
};
pub use identifier::{
    is_single_at_key, is_valid_uax31_identifier, is_valid_uax31_identifier_with_optional_at,
    unescape_at_key,
};
pub use pointer::{
    FORBIDDEN_DATA_PATH_SEGMENTS, MAX_GLOBAL_DEPTH, escape_pointer_token,
    find_forbidden_data_path_segment, is_relaxed_data_path, is_strict_json_pointer, join_index,
    join_pointer, local_def_name, normalize_path, parse_pointer, path_matches_prefix,
    resolve_data_path, unescape_pointer_token, validate_json_depth, validate_json_depth_and_paths,
};
pub use policy::{AdmissionPolicy, MEDIA_AND_URL_COMPONENTS, ValidationConfig};
pub use protocol::{
    A2uiMessage, BARE_MIXIN_KEYS, COMPONENT_BASE_ENVELOPE_KEYS, COMPONENT_CHECKABLE_ENVELOPE_KEYS,
    CallRendererFunctionPayload, ComponentInstance, CreateSurfacePayload, DeleteSurfacePayload,
    PROTOCOL_VERSION, ParseMessageOptions, UpdateComponentsPayload, UpdateDataModelPayload,
    parse_message, parse_message_batch, parse_message_with_options,
};
pub use reader_state::ReaderStateStore;
pub use schema::{
    COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX, EffectiveProperties, SUPPORTED_FORMATS,
    SUPPORTED_SCHEMA_KEYWORDS, SchemaEvalStringMatch, StringMatchKind, builtin_common_defs,
    collect_effective_properties, collect_effective_properties_and_required,
    describe_untrusted_value, is_valid_email, is_valid_format, is_valid_iso_date,
    is_valid_iso_time, is_valid_rfc3986_ipvfuture, is_valid_schema_pattern, json_deep_equal,
    matches_schema_pattern, resolve_common_type_ref, resolve_schema_ref,
    validate_closed_object_schema, validate_common_type, validate_common_type_with_catalog,
    validate_supported_schema_subset, validate_value_against_schema,
    validate_value_against_schema_with_text,
};
pub use text::{
    BlockNode, CITATION_NODE_NAME, CitationNode, GENUI_EXTENSION_KEY, InlineNode, ListItem,
    MAX_INLINE_DEPTH, MAX_LIST_DEPTH, ModelTextDocument, ParsedModelText, TEXT_MARKUP_ERROR_CODE,
    TextFormat, TextMarkupError, collect_citations, parse_model_text, project_plain_text,
    text_format_of, with_citations,
};
pub use topology::{
    ExtractedChildRef, INPUT_COMPONENT_TYPES, TopologyEntry, TopologyNode,
    collect_reachable_component_ids, collect_template_reachable_ids, count_component_text_bytes,
    count_component_text_bytes_from_map, extract_component_children,
    extract_component_children_from_map, validate_surface_topology,
    validate_surface_topology_nodes,
};
pub use validation::{
    CallerRole, ComponentValidationFailure, PreparedBatch, StoredComponentEntry,
    StreamingSurfaceSession, SurfaceState, SurfaceValidator, ValidateComponentOptions,
    ValidateFunctionCallOptions, ValidatedComponentOutcome, ValidationMode,
    contains_markdown_link_or_url, validate_v1_component, validate_v1_component_with_options,
    validate_v1_function_call,
};
pub use visibility::{
    FilterSelection, FilterSpec, VisibleWhen, collect_filters, default_child_ids,
    enumerate_selections, filter_value_of, is_visible, selection_of, validate_visible_when,
    visible_ids,
};
