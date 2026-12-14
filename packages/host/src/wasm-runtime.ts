/**
 * Runtime-agnostic WASM binding holder for `@aimpact-inc/gen-ui-host`.
 * Populated synchronously by `index.ts` (Node/Bun) or `workerd.ts` (Cloudflare workerd).
 */

import * as wasmBindings from "../wasm/gen_ui_wasm.js";

/** Explicit ES2023-only surface of the `gen-ui-wasm` Host exports (zero DOM/Node/WebWorker types). */
export interface HostWasmExports {
  host_register_v1_catalog(raw_json: string): string;
  host_register_catalog(raw_json: string, profile_enabled: boolean): string;
  host_catalog_free(handle: number): void;
  host_is_valid_uax31_identifier(name: string, allow_leading_at: boolean): boolean;
  host_canonical_json(value_json: string): string;
  host_snapshot_digest(value_json: string): string;
  host_validate_payload_depth_and_paths(
    value_json: string,
    start_depth: number,
    base_pointer: string,
    check_binding_paths: boolean,
  ): string;
  host_validate_supported_schema_subset(
    schema_json: string,
    catalog_json: string,
    pointer: string,
  ): string;
  host_validate_value_against_schema(
    value_json: string,
    schema_json: string,
    catalog_json: string | undefined,
    pointer: string,
    extra_keys_json: string | undefined,
    collect_text: boolean,
  ): string;
  host_validate_common_type(
    definition_name: string,
    value_json: string,
    catalog_json: string | undefined,
    pointer: string,
  ): string;
  host_extract_component_child_refs(schema_json: string, catalog_json: string | undefined): string;
  host_extract_component_children(
    comp_json: string,
    child_refs_json: string,
    comp_pointer: string,
  ): string;
  host_collect_reachable_component_ids(
    entries_json: string,
    start_id: string,
    exclude_fields_json: string | undefined,
  ): string;
  host_collect_template_reachable_ids(entries_json: string): string;
  host_validate_surface_topology(
    entries_json: string,
    config_json: string | undefined,
    surface_id: string | undefined,
    root_pointer: string,
  ): string;
  host_validate_v1_function_call(call_json: string, pointer: string, opts_json: string): string;
  host_validate_v1_component(comp_json: string, opts_json: string): string;
  host_validator_create(catalogs_spec_json: string, default_config_json: string | undefined): number;
  host_validator_has_surface(handle: number, surface_id: string): boolean;
  host_validator_surface_component_ids(handle: number, surface_id: string): string;
  host_validator_prepare_messages(
    handle: number,
    messages_json: string,
    call_config_json: string | undefined,
  ): string;
  host_validator_commit_prepared(prepare_id: number): void;
  host_validator_discard_prepared(prepare_id: number): void;
  host_validator_validate_messages(
    handle: number,
    messages_json: string,
    call_config_json: string | undefined,
  ): string;
  host_validator_free(handle: number): void;
  host_validate_com_aimpact_genui_declaration(raw_json: string, pointer: string): string;
  host_is_exact_data_binding_schema(schema_json: string, catalog_json: string): boolean;
  host_is_exact_visible_when_schema(schema_json: string, catalog_json: string): boolean;
  host_check_model_channel_members(payload_json: string, policy_json: string | undefined): string;
  host_parse_ui_input_path(path: string): string;
  host_parse_host_binding_path(path: string): string;
  host_check_host_bound_syntax(
    comp_json: string,
    host_bound_json: string,
    comp_ptr: string,
  ): string;
  host_check_component_channel_rules(
    comp_json: string,
    catalog_handle: number | undefined,
    comp_name: string | undefined,
    comp_ptr: string,
    policy_json: string | undefined,
    profile_enabled: boolean,
  ): string;
  host_find_nested_function_call(value_json: string, pointer: string): string | undefined;
  host_collect_component_text_fields(
    comp_json: string,
    catalog_handle: number,
    comp_name: string,
    comp_ptr: string,
  ): string;
  host_parse_model_text(text: string, format: string): string;
  host_project_plain_text(document_json: string): string;
  host_text_format_of(component_def_json: string, prop: string): string;
  eval_visible_when(request_json: string): string;
  core_resolve_data_path(path: string, context_path: string): string;
  core_validator_create(
    catalogs_json: string | undefined,
    include_standard: boolean,
    policy_json: string | undefined,
  ): string;
  core_validator_process_batch(
    handle: number,
    messages_json: string,
    mode: string,
    integrity_boundary: boolean,
  ): string;
  core_validator_check_integrity(handle: number): string;
  core_validator_submit(
    handle: number,
    surface_id: string,
    rev: number,
    component_id: string,
    values_json: string,
  ): string;
  core_validator_dismiss(
    handle: number,
    surface_id: string,
    rev: number,
    component_id: string,
  ): string;
  core_validator_surface_summary(handle: number, surface_id: string): string;
  core_validator_free(handle: number): void;
  core_data_model_create(
    initial_json: string | undefined,
    policy_json: string | undefined,
  ): string;
  core_data_model_update(handle: number, path: string, value_json: string): string;
  core_data_model_input_write(handle: number, path: string, value_json: string): string;
  core_data_model_read_path(
    handle: number,
    path: string,
    context_path: string | undefined,
  ): string;
  core_data_model_snapshot(handle: number): string;
  core_data_model_free(handle: number): void;
  core_reader_state_create(): number;
  core_reader_state_get(
    handle: number,
    bot_id: string,
    item_key: string,
    component_id: string,
  ): string;
  core_reader_state_set(
    handle: number,
    bot_id: string,
    item_key: string,
    component_id: string,
    value_json: string,
  ): string;
  core_reader_state_revalidate_components(
    handle: number,
    bot_id: string,
    item_key: string,
    components_json: string,
  ): string;
  core_reader_state_get_ui_draft(
    handle: number,
    bot_id: string,
    item_key: string,
    rev: number,
  ): string;
  core_reader_state_set_ui_draft(
    handle: number,
    bot_id: string,
    item_key: string,
    rev: number,
    ui_json: string,
  ): string;
  core_reader_state_free(handle: number): void;
  host_admit_model_submission(submission_json: string, opts_json: string, callbacks: unknown): string;
  host_classify_component_kind(
    catalogs_spec_json: string,
    catalog_id: string,
    component_name: string,
  ): string | undefined;
  host_validate_presentation_policy(policy_json: string): string;
  host_is_component_allowed_in_presentation(
    catalogs_spec_json: string,
    catalog_id: string,
    component_name: string,
    policy_json: string,
  ): boolean;
  host_check_presentation_components(
    components_json: string,
    catalogs_spec_json: string,
    default_catalog_id: string,
    policy_json: string,
  ): string;
  host_check_surface_structural_limits(
    components_json: string,
    catalogs_spec_json: string,
    default_catalog_id: string,
    policy_json: string,
  ): string;
  host_check_payload_bytes_limit(payload_json: string, policy_json: string, pointer: string): string;
  host_quota_create(turn_id: string): number;
  host_quota_turn_id(handle: number): string;
  host_quota_usage(handle: number, presentation: string): string;
  host_quota_check_create(handle: number, policy_json: string, new_binding_count: number): string;
  host_quota_check_edit(handle: number, policy_json: string, new_binding_count: number): string;
  host_quota_record_create(handle: number, presentation: string, new_binding_count: number): void;
  host_quota_record_edit(handle: number, presentation: string, new_binding_count: number): void;
  host_quota_free(handle: number): void;
  host_project_surface_for_renderer(input_json: string, supported_catalog_ids_json: string): string;
  host_report_number_matches(token_json: string, evidence_json: string): boolean;
  host_number_comparator_create(extra_units_json: string | undefined): number;
  host_number_comparator_extract(
    handle: number,
    text: string,
    cited: boolean,
    callbacks: unknown,
  ): string;
  host_number_comparator_find_unsupported(
    handle: number,
    text: string,
    evidence_json: string,
    cited: boolean,
    callbacks: unknown,
  ): string;
  host_comparator_free(handle: number): void;
  host_collect_mounted_component_ids(
    components_json: string,
    catalogs_spec_json: string,
    default_catalog_id: string,
  ): string;
  host_validate_filter_declarations(
    components_json: string,
    mounted_ids_json: string,
    catalogs_spec_json: string,
    default_catalog_id: string,
    policy_json: string,
  ): string;
  host_check_filter_empty_containers(
    components_json: string,
    catalogs_spec_json: string,
    default_catalog_id: string,
    policy_json: string,
  ): string;
  host_validate_citations_and_evidence_numbers(params_json: string, callbacks: unknown): string;
  host_admit_report_submission(
    submission_json: string,
    opts_json: string,
    callbacks: unknown,
  ): string;
  host_item_create(
    config_json: string,
    submission_json: string,
    ui_initial_json: string | undefined,
    turn_quota_handle: number | undefined,
    callbacks: unknown,
  ): string;
  host_item_restore(config_json: string, record_json: string, callbacks: unknown): string;
  host_item_record(handle: number): string;
  host_item_rev(handle: number): number;
  host_item_edit(
    handle: number,
    base_rev: number,
    submission_json: string,
    ui_initial_json: string | undefined,
    turn_quota_handle: number | undefined,
    adapter_keys_json: string,
    callbacks: unknown,
  ): string;
  host_item_can_retry_block(handle: number, component_id: string): string | undefined;
  host_item_begin_retry(handle: number, component_id: string): string;
  host_item_finish_retry(
    handle: number,
    begin_id: number,
    rerun_result_json: string,
    adapter_keys_json: string,
    callbacks: unknown,
  ): string;
  host_item_drop_retry_begin(begin_id: number): void;
  host_item_read_for_renderer(handle: number, supported_catalog_ids_json: string): string;
  host_item_summary_envelope(handle: number): string;
  host_item_free(handle: number): void;
}

let initialized = false;

/** Synchronously instantiates `gen_ui_wasm` from a pre-compiled `WebAssembly.Module`. */
export function initWasmFromModule(module: unknown): void {
  if (initialized) return;
  wasmBindings.initSync({ module: module as Parameters<typeof wasmBindings.initSync>[0] });
  initialized = true;
}

/** Returns the initialized WASM Host exports, throwing if not yet instantiated. */
export function getWasm(): HostWasmExports {
  if (!initialized) {
    throw new Error(
      "@aimpact-inc/gen-ui-host WASM runtime is not initialized; import via the package entry point",
    );
  }
  return wasmBindings as unknown as HostWasmExports;
}
