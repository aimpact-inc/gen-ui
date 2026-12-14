//! Native Rust conformance runner for `conformance/vectors/*.json` and real standard-catalog integration tests.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use gen_ui_core::{
    AdmissionPolicy, CatalogRegistry, CoreError, DataBinding, DataModel, ErrorCode, EvalContext,
    FilterSelection, ReaderStateStore, SurfaceValidator, ValidationConfig, ValidationMode,
    VisibleWhen, collect_filters, default_child_ids, enumerate_selections, eval_format_string,
    is_visible, json_deep_equal, parse_data_binding, read_binding, selection_of,
    validate_visible_when, visible_ids, write_binding,
};
use serde_json::{Map, Value, json};

/// Returns the `gen-ui` monorepo root when running inside the workspace checkout, or `None`
/// when running from a standalone unpacked `.crate` tarball (e.g. `cargo package`).
///
/// Inside `<repo>/crates/gen-ui-core` (where `<repo>/Cargo.toml` defines the workspace), this
/// always returns `Some(<repo>)` so missing `conformance/vectors` or `catalogs/standard` fixtures
/// still fail closed instead of silently skipping.
fn workspace_repo_root() -> Option<PathBuf> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let crates_dir = manifest_dir.parent()?;
    if crates_dir.file_name().and_then(|s| s.to_str()) != Some("crates") {
        return None;
    }
    let root = crates_dir.parent()?;
    let toml_text = fs::read_to_string(root.join("Cargo.toml")).ok()?;
    if toml_text.contains("[workspace]") && toml_text.contains("crates/gen-ui-core") {
        Some(root.to_path_buf())
    } else {
        None
    }
}

fn load_json(path: &Path) -> Value {
    let raw = fs::read_to_string(path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
    serde_json::from_str(&raw)
        .unwrap_or_else(|e| panic!("failed to parse JSON {}: {e}", path.display()))
}

fn map_error_kind(err: &CoreError) -> &'static str {
    match err.code {
        ErrorCode::SchemaInvalid | ErrorCode::LegacyBindingSyntax => "schema_invalid",
        ErrorCode::UnknownComponent => "unknown_component",
        ErrorCode::CatalogNotInstalled => "unknown_catalog",
        ErrorCode::DuplicateComponentId => "duplicate_component_id",
        ErrorCode::MissingRoot => "missing_root",
        ErrorCode::DanglingReference => "dangling_reference",
        ErrorCode::SelfReference | ErrorCode::CircularReference => "cycle_detected",
        ErrorCode::OrphanComponent => "orphan_component",
        ErrorCode::MaxDepthExceeded => "recursion_limit",
        ErrorCode::PolicyMaxDepthExceeded => "policy_max_depth",
        ErrorCode::SurfaceAlreadyExists | ErrorCode::SurfaceNotFound => "surface_lifecycle",
        ErrorCode::UnallowedParent | ErrorCode::UnallowedChild => "composition_violation",
        ErrorCode::InvalidPointer | ErrorCode::ForbiddenPathSegment => "invalid_pointer",
        ErrorCode::DataModelError => "data_model_error",
        ErrorCode::SharedChildForbidden | ErrorCode::DuplicateChildInParent => {
            "policy_shared_child"
        }
        ErrorCode::MaxComponentsExceeded => "policy_max_components",
        ErrorCode::MaxTextBytesExceeded => "policy_max_text_bytes",
        ErrorCode::MaxMessagesExceeded => "policy_max_components",
        ErrorCode::ComponentNotAllowed => "policy_disallowed_component",
        ErrorCode::MediaOrUrlForbidden => "policy_media_or_url_disallowed",
        ErrorCode::PrefillForbidden => "policy_prefill_disallowed",
        ErrorCode::WritePathForbidden => "policy_write_path_disallowed",
        ErrorCode::InputOutsideForm
        | ErrorCode::NestedFormForbidden
        | ErrorCode::DuplicateInputPath => "policy_form_constraint",
        ErrorCode::SubmitLocked => "policy_one_shot_locked",
        ErrorCode::StaleRevision => "policy_stale_revision",
        ErrorCode::ExpressionError => "schema_invalid",
    }
}

fn load_catalog_by_key(root: &Path, key: &str) -> Value {
    match key {
        "standard" => load_json(&root.join("catalogs/standard/catalog.json")),
        "fin-ui" => load_json(&root.join("fixtures/catalogs/fin-ui/catalog.json")),
        "basic" => {
            let upstream =
                root.join("node_modules/.gen-ui-upstream/a2ui/catalogs/basic/v1/catalog.json");
            if upstream.exists() {
                load_json(&upstream)
            } else {
                panic!(
                    "basic catalog missing at {}; run `npm run s0:setup` first",
                    upstream.display()
                );
            }
        }
        other => panic!("unknown catalog key '{other}'"),
    }
}

fn build_policy(
    profiles: &Map<String, Value>,
    spec: Option<&Value>,
) -> Result<AdmissionPolicy, CoreError> {
    let Some(spec) = spec else {
        return Ok(AdmissionPolicy::a2ui_default());
    };
    let profile_name = spec["profile"]
        .as_str()
        .expect("PolicySpec.profile must be a string");
    let base_val = profiles
        .get(profile_name)
        .unwrap_or_else(|| panic!("unknown profile '{profile_name}' in policies.json"));
    let base: AdmissionPolicy = serde_json::from_value(base_val.clone())
        .unwrap_or_else(|e| panic!("invalid profile '{profile_name}': {e}"));
    if let Some(overrides) = spec.get("overrides").and_then(Value::as_object) {
        base.with_overrides(overrides)
    } else {
        Ok(base)
    }
}

fn assert_outcome(
    vector_id: &str,
    step_idx: usize,
    expect: &Value,
    actual: Result<Option<u64>, Vec<CoreError>>,
) {
    let expect_ok = expect["ok"].as_bool().expect("expect.ok must be bool");
    match (expect_ok, actual) {
        (true, Ok(rev_opt)) => {
            if let Some(expected_rev) = expect.get("rev").and_then(Value::as_u64) {
                assert_eq!(
                    rev_opt,
                    Some(expected_rev),
                    "vector {vector_id} step {step_idx}: rev mismatch"
                );
            }
        }
        (true, Err(errs)) => {
            panic!("vector {vector_id} step {step_idx}: expected ok=true, got errors: {errs:#?}");
        }
        (false, Ok(rev)) => {
            let want = expect["error_kind"].as_str().unwrap_or("<missing>");
            panic!(
                "vector {vector_id} step {step_idx}: expected error_kind='{want}', got ok=true (rev={rev:?})"
            );
        }
        (false, Err(errs)) => {
            let want = expect["error_kind"]
                .as_str()
                .expect("expect.error_kind must be string");
            let actual_kinds: Vec<&str> = errs.iter().map(map_error_kind).collect();
            assert!(
                actual_kinds.contains(&want),
                "vector {vector_id} step {step_idx}: expected error_kind='{want}', got kinds={actual_kinds:?} (errors={errs:#?})"
            );
        }
    }
}

fn run_vector(root: &Path, profiles: &Map<String, Value>, vec: &Value) {
    let id = vec["id"].as_str().expect("vector.id");
    let kind = vec["kind"].as_str().expect("vector.kind");

    match kind {
        "validation_batch" => {
            let mut registry = CatalogRegistry::new();
            for cat_key in vec["catalogs"].as_array().expect("catalogs") {
                let doc = load_catalog_by_key(root, cat_key.as_str().expect("catalog key"));
                registry.register_json(&doc).expect("register catalog");
            }
            let mode = match vec["mode"].as_str().expect("mode") {
                "two_stage" => ValidationMode::TwoStage,
                "single_message_strict" => ValidationMode::SingleMessageStrict,
                other => panic!("vector {id}: unknown mode '{other}'"),
            };
            let policy_res = build_policy(profiles, vec.get("policy"));
            let steps = vec["steps"].as_array().expect("steps");
            let policy = match policy_res {
                Ok(p) => p,
                Err(err) => {
                    // Policy override itself rejected fail-closed (e.g. undeclared unknown field).
                    assert_outcome(id, 0, &steps[0]["expect"], Err(vec![err]));
                    return;
                }
            };
            let mut validator = SurfaceValidator::new(registry, ValidationConfig::strict(), policy);
            for (i, step) in steps.iter().enumerate() {
                let messages = step["messages"].as_array().expect("step.messages");
                let boundary = step["integrity_boundary"]
                    .as_bool()
                    .expect("step.integrity_boundary");
                let res = validator.process_batch(messages, mode, boundary).map(Some);
                assert_outcome(id, i, &step["expect"], res);
            }
        }
        "data_model_binding" => {
            let policy = build_policy(profiles, vec.get("policy"))
                .unwrap_or_else(|e| panic!("vector {id}: policy build failed: {e}"));
            let initial = vec["initial_data_model"]
                .as_object()
                .expect("initial_data_model")
                .clone();
            let mut model = DataModel::from_object(initial);

            for (i, step) in vec["steps"].as_array().expect("steps").iter().enumerate() {
                let op = step["op"].as_str().expect("step.op");
                match op {
                    "update_data_model" => {
                        let path = step["path"].as_str().expect("path");
                        let val = step["value"].clone();
                        let res = if !policy.allow_update_data_model {
                            Err(vec![CoreError::policy(
                                ErrorCode::PrefillForbidden,
                                path,
                                "updateDataModel disallowed by AdmissionPolicy",
                            )])
                        } else {
                            model
                                .set(path, val, false)
                                .map(|()| None)
                                .map_err(|e| vec![e])
                        };
                        assert_outcome(id, i, &step["expect"], res);
                    }
                    "input_write" => {
                        let path = step["path"].as_str().expect("path");
                        let val = step["value"].clone();
                        let res = parse_data_binding(&json!({ "@path": path }), "")
                            .and_then(|binding| {
                                write_binding(&mut model, &binding, "/", val, &policy)
                            })
                            .map(|_| None)
                            .map_err(|e| vec![e]);
                        assert_outcome(id, i, &step["expect"], res);
                    }
                    "read_path" => {
                        let path = step["path"].as_str().expect("path");
                        let ctx_path = step
                            .get("context_path")
                            .and_then(Value::as_str)
                            .unwrap_or("/");
                        let binding = DataBinding {
                            path: path.to_owned(),
                        };
                        let res = read_binding(&model, &binding, ctx_path);
                        if let Some(exp_err) = step.get("expect_error") {
                            let err = res.expect_err(&format!(
                                "vector {id} step {i}: expected read_path error"
                            ));
                            let want = exp_err["error_kind"].as_str().expect("error_kind");
                            assert_eq!(
                                map_error_kind(&err),
                                want,
                                "vector {id} step {i}: read_path error mismatch ({err})"
                            );
                        } else if step.get("expect_absent").and_then(Value::as_bool) == Some(true) {
                            let val = res.unwrap_or_else(|e| {
                                panic!("vector {id} step {i}: unexpected error {e}")
                            });
                            assert!(
                                val.is_none(),
                                "vector {id} step {i}: expected absent, got {val:?}"
                            );
                        } else {
                            let val = res
                                .unwrap_or_else(|e| {
                                    panic!("vector {id} step {i}: unexpected error {e}")
                                })
                                .unwrap_or_else(|| {
                                    panic!("vector {id} step {i}: expected value at '{path}', got absent")
                                });
                            assert!(
                                json_deep_equal(val, &step["expect_value"]),
                                "vector {id} step {i}: read_path mismatch: got {val}, expected {}",
                                step["expect_value"]
                            );
                        }
                    }
                    "expect_data_model" => {
                        assert!(
                            json_deep_equal(model.root(), &step["expected"]),
                            "vector {id} step {i}: data model mismatch:\nactual:   {}\nexpected: {}",
                            model.root(),
                            step["expected"]
                        );
                    }
                    other => panic!("vector {id}: unknown data_model op '{other}'"),
                }
            }
        }
        "visible_when_select" => {
            let op = vec["operation"].as_str().expect("operation");
            match op {
                "is_visible" => {
                    let vw: Option<VisibleWhen> = vec
                        .get("visible_when")
                        .filter(|v| !v.is_null())
                        .map(|v| serde_json::from_value(v.clone()).expect("valid VisibleWhen"));
                    let sel: FilterSelection = vec
                        .get("selection")
                        .map(|v| serde_json::from_value(v.clone()).expect("selection"))
                        .unwrap_or_default();
                    let expected = vec["expect_bool"].as_bool().expect("expect_bool");
                    assert_eq!(
                        is_visible(vw.as_ref(), &sel),
                        expected,
                        "vector {id}: is_visible mismatch"
                    );
                }
                "visible_ids" => {
                    let comps = vec["components"].as_array().expect("components");
                    let sel: FilterSelection =
                        serde_json::from_value(vec["selection"].clone()).expect("selection");
                    let root_id = vec.get("root_id").and_then(Value::as_str).unwrap_or("root");
                    let actual = visible_ids(comps, &sel, default_child_ids, root_id);
                    let expected: BTreeSet<String> = vec["expect_ids"]
                        .as_array()
                        .expect("expect_ids")
                        .iter()
                        .map(|v| v.as_str().unwrap().to_owned())
                        .collect();
                    assert_eq!(actual, expected, "vector {id}: visible_ids mismatch");
                }
                "collect_filters" => {
                    let comps = vec["components"].as_array().expect("components");
                    let actual = serde_json::to_value(collect_filters(comps)).unwrap();
                    assert!(
                        json_deep_equal(&actual, &vec["expect_filters"]),
                        "vector {id}: collect_filters mismatch:\nactual:   {actual}\nexpected: {}",
                        vec["expect_filters"]
                    );
                }
                "selection_of" => {
                    let comps = vec["components"].as_array().expect("components");
                    let stored: BTreeMap<String, Value> = vec
                        .get("stored")
                        .map(|v| serde_json::from_value(v.clone()).expect("stored"))
                        .unwrap_or_default();
                    let actual = selection_of(comps, |cid| stored.get(cid));
                    let expected: FilterSelection =
                        serde_json::from_value(vec["expect_selection"].clone())
                            .expect("expect_selection");
                    assert_eq!(actual, expected, "vector {id}: selection_of mismatch");
                }
                "enumerate_selections" => {
                    let comps = vec["components"].as_array().expect("components");
                    let filters = collect_filters(comps);
                    let actual = enumerate_selections(&filters);
                    let expected: Vec<FilterSelection> =
                        serde_json::from_value(vec["expect_selections"].clone())
                            .expect("expect_selections");
                    assert_eq!(
                        actual, expected,
                        "vector {id}: enumerate_selections mismatch"
                    );
                }
                "validate_schema" => {
                    let raw = vec.get("visible_when").unwrap_or(&Value::Null);
                    let res = validate_visible_when(raw, "/visibleWhen").map(|_| None);
                    assert_outcome(id, 0, &vec["expect"], res);
                }
                other => panic!("vector {id}: unknown visible_when op '{other}'"),
            }
        }
        "reader_state" => {
            let mut store = ReaderStateStore::new();
            for (i, step) in vec["steps"].as_array().expect("steps").iter().enumerate() {
                let op = step["op"].as_str().expect("op");
                let bot_id = step["bot_id"].as_str().expect("bot_id");
                let item_key = step["item_key"].as_str().expect("item_key");
                match op {
                    "set_component" => {
                        let cid = step["component_id"].as_str().expect("component_id");
                        store.set(bot_id, item_key, cid, step["value"].clone());
                    }
                    "get_component" => {
                        let cid = step["component_id"].as_str().expect("component_id");
                        let actual = store.get(bot_id, item_key, cid);
                        if step.get("expect_absent").and_then(Value::as_bool) == Some(true) {
                            assert!(
                                actual.is_none(),
                                "vector {id} step {i}: expected absent component state, got {actual:?}"
                            );
                        } else {
                            let val = actual.unwrap_or_else(|| {
                                panic!("vector {id} step {i}: expected stored component state")
                            });
                            assert!(
                                json_deep_equal(val, &step["expect_value"]),
                                "vector {id} step {i}: get_component mismatch: got {val}, expected {}",
                                step["expect_value"]
                            );
                        }
                    }
                    "revalidate_rev" => {
                        let comps = step["components"].as_array().expect("components");
                        store.revalidate_components(bot_id, item_key, comps);
                    }
                    "set_ui_draft" => {
                        let rev = step["rev"].as_u64().expect("rev");
                        store.set_ui_draft(bot_id, item_key, rev, step["ui"].clone());
                    }
                    "get_ui_draft" => {
                        let rev = step["rev"].as_u64().expect("rev");
                        let actual = store.ui_draft(bot_id, item_key, rev);
                        if step.get("expect_absent").and_then(Value::as_bool) == Some(true) {
                            assert!(
                                actual.is_none(),
                                "vector {id} step {i}: expected absent ui draft, got {actual:?}"
                            );
                        } else {
                            let val = actual.unwrap_or_else(|| {
                                panic!("vector {id} step {i}: expected stored ui draft")
                            });
                            assert!(
                                json_deep_equal(val, &step["expect_value"]),
                                "vector {id} step {i}: get_ui_draft mismatch: got {val}, expected {}",
                                step["expect_value"]
                            );
                        }
                    }
                    other => panic!("vector {id}: unknown reader_state op '{other}'"),
                }
            }
        }
        "policy_submit_session" => {
            let mut registry = CatalogRegistry::new();
            for cat_key in vec["catalogs"].as_array().expect("catalogs") {
                let doc = load_catalog_by_key(root, cat_key.as_str().expect("catalog key"));
                registry.register_json(&doc).expect("register catalog");
            }
            let policy = build_policy(profiles, vec.get("policy"))
                .unwrap_or_else(|e| panic!("vector {id}: policy error: {e}"));
            let mut validator = SurfaceValidator::new(registry, ValidationConfig::strict(), policy);
            for (i, step) in vec["steps"].as_array().expect("steps").iter().enumerate() {
                let op = step["op"].as_str().expect("op");
                match op {
                    "present" => {
                        let messages = step["messages"].as_array().expect("messages");
                        let res = validator
                            .process_batch(messages, ValidationMode::TwoStage, true)
                            .map(Some);
                        assert_outcome(id, i, &step["expect"], res);
                    }
                    "submit" => {
                        let sid = step["surface_id"].as_str().expect("surface_id");
                        let rev = step["rev"].as_u64().expect("rev");
                        let cid = step["component_id"].as_str().expect("component_id");
                        let values = step["values"].as_object().expect("values");
                        let res = validator.submit(sid, rev, cid, values).map(|()| None);
                        assert_outcome(id, i, &step["expect"], res);
                    }
                    "dismiss" => {
                        let sid = step["surface_id"].as_str().expect("surface_id");
                        let rev = step["rev"].as_u64().expect("rev");
                        let cid = step["component_id"].as_str().expect("component_id");
                        let res = validator.dismiss(sid, rev, cid).map(|()| None);
                        assert_outcome(id, i, &step["expect"], res);
                    }
                    other => panic!("vector {id}: unknown policy_submit_session op '{other}'"),
                }
            }
        }
        other => panic!("vector {id}: unknown vector kind '{other}'"),
    }
}

#[test]
fn real_standard_catalog_full_workload_and_policies() {
    let Some(root) = workspace_repo_root() else {
        eprintln!(
            "[gen-ui-core] Skipping real_standard_catalog_full_workload_and_policies outside workspace repo"
        );
        return;
    };
    let std_doc = load_json(&root.join("catalogs/standard/catalog.json"));
    let mut registry = CatalogRegistry::new();
    let catalog = registry
        .register_json(&std_doc)
        .expect("real standard catalog must register");
    assert_eq!(catalog.catalog_id, "aimpact-inc/gen-ui/standard/v1");
    assert_eq!(catalog.components.len(), 24);

    // 1. Two-stage validation: forward ref in message 1 resolved in message 2.
    let mut validator = SurfaceValidator::new(
        registry.clone(),
        ValidationConfig::strict(),
        AdmissionPolicy::a2ui_default(),
    );
    let batch = vec![
        json!({
            "version": "1.0",
            "createSurface": {
                "surfaceId": "s1",
                "catalogId": "aimpact-inc/gen-ui/standard/v1",
                "components": [
                    { "id": "root", "component": "Column", "children": ["f1", "body"] }
                ]
            }
        }),
        json!({
            "version": "1.0",
            "updateComponents": {
                "surfaceId": "s1",
                "components": [
                    {
                        "id": "f1",
                        "component": "FilterBar",
                        "filterId": "view",
                        "label": "View",
                        "defaultValue": "summary",
                        "options": [
                            { "label": "Summary", "value": "summary" },
                            { "label": "Detail", "value": "detail" }
                        ]
                    },
                    {
                        "id": "body",
                        "component": "Form",
                        "title": "Settings",
                        "children": ["email_in", "choice_in"],
                        "submitLabel": "Save",
                        "action": { "event": { "name": "save_settings" } },
                        "visibleWhen": { "filter": "view", "in": ["summary", "detail"] }
                    },
                    {
                        "id": "email_in",
                        "component": "TextField",
                        "label": "Email",
                        "value": { "@path": "/ui/email" }
                    },
                    {
                        "id": "choice_in",
                        "component": "ChoicePicker",
                        "label": "Mode",
                        "options": [
                            { "label": "Fast", "value": "fast" },
                            { "label": "Safe", "value": "safe" }
                        ],
                        "value": { "@path": "/ui/mode" }
                    }
                ]
            }
        }),
    ];
    let rev = validator
        .process_batch(&batch, ValidationMode::TwoStage, true)
        .expect("two-stage forward ref batch must pass");
    assert_eq!(rev, 1);

    // 2. Shared child allowed in default_a2ui, rejected in excelrs_strict.
    let shared_batch = vec![json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": "shared",
            "catalogId": "aimpact-inc/gen-ui/standard/v1",
            "components": [
                { "id": "root", "component": "Column", "children": ["c1", "c2"] },
                { "id": "c1", "component": "Card", "child": "leaf" },
                { "id": "c2", "component": "Card", "child": "leaf" },
                { "id": "leaf", "component": "Text", "text": "Shared leaf" }
            ]
        }
    })];
    assert!(
        validator
            .process_batch(&shared_batch, ValidationMode::TwoStage, true)
            .is_ok()
    );

    let mut strict = SurfaceValidator::new(
        registry.clone(),
        ValidationConfig::strict(),
        AdmissionPolicy::excelrs_strict(),
    );
    let errs = strict
        .process_batch(&shared_batch, ValidationMode::TwoStage, true)
        .unwrap_err();
    assert_eq!(map_error_kind(&errs[0]), "policy_shared_child");

    // 3. Expression formatting with DataModel.
    let mut dm = DataModel::new();
    let binding = parse_data_binding(&json!({ "@path": "/ui/user/name" }), "").unwrap();
    write_binding(
        &mut dm,
        &binding,
        "/",
        json!("Grace"),
        &AdmissionPolicy::host_bound_genui(),
    )
    .unwrap();
    let ctx = EvalContext {
        data_model: &dm,
        context_path: "/",
        index: None,
    };
    assert_eq!(
        eval_format_string("Hi ${/ui/user/name}", &ctx).unwrap(),
        "Hi Grace"
    );
}

#[test]
fn rejected_submit_is_atomic_and_does_not_burn_one_shot_lock() {
    let Some(root) = workspace_repo_root() else {
        eprintln!(
            "[gen-ui-core] Skipping rejected_submit_is_atomic_and_does_not_burn_one_shot_lock outside workspace repo"
        );
        return;
    };
    let std_doc = load_json(&root.join("catalogs/standard/catalog.json"));
    let mut registry = CatalogRegistry::new();
    registry
        .register_json(&std_doc)
        .expect("standard catalog registers");

    let mut policy = AdmissionPolicy::excelrs_strict();
    policy.writable_path_prefixes = Some(vec!["/ui/".to_owned()]);
    let mut validator = SurfaceValidator::new(registry, ValidationConfig::strict(), policy);

    let batch = vec![json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": "atomic_form",
            "catalogId": "aimpact-inc/gen-ui/standard/v1",
            "components": [
                {
                    "id": "root",
                    "component": "Form",
                    "children": ["in1"],
                    "submitLabel": "Go",
                    "action": { "event": { "name": "go" } }
                },
                {
                    "id": "in1",
                    "component": "TextField",
                    "label": "Name",
                    "value": { "@path": "/ui/name" }
                }
            ]
        }
    })];
    let rev = validator
        .process_batch(&batch, ValidationMode::TwoStage, true)
        .expect("form surface admitted");

    // Submit with one valid path and one forbidden path: must fail atomically without
    // leaving `/ui/name` written or burning the one-shot lock.
    let mut bad_values = Map::new();
    bad_values.insert("/ui/name".to_owned(), json!("partial"));
    bad_values.insert("/bindings/forbidden".to_owned(), json!("nope"));
    let errs = validator
        .submit("atomic_form", rev, "root", &bad_values)
        .unwrap_err();
    assert_eq!(errs[0].code, ErrorCode::WritePathForbidden);
    assert_eq!(
        validator
            .surface("atomic_form")
            .unwrap()
            .data_model
            .get("/ui/name")
            .unwrap(),
        None
    );

    let prepared_before_submit = validator
        .prepare_batch(&[], ValidationMode::TwoStage, true, None)
        .expect("empty batch prepares");

    // Subsequent valid submit must still succeed and then lock.
    let mut good_values = Map::new();
    good_values.insert("/ui/name".to_owned(), json!("Ada"));
    validator
        .submit("atomic_form", rev, "root", &good_values)
        .expect("valid retry after rejected submit must succeed");
    assert_eq!(
        validator
            .surface("atomic_form")
            .unwrap()
            .data_model
            .get("/ui/name")
            .unwrap(),
        Some(&json!("Ada"))
    );

    // The snapshot from before the submit must not undo it or reopen the lock.
    let stale = validator
        .commit_prepared(prepared_before_submit)
        .unwrap_err();
    assert_eq!(stale.code, ErrorCode::StaleRevision);

    let locked = validator
        .submit("atomic_form", rev, "root", &good_values)
        .unwrap_err();
    assert_eq!(locked[0].code, ErrorCode::SubmitLocked);
}

#[test]
fn run_all_p0_conformance_vectors() {
    let Some(root) = workspace_repo_root() else {
        eprintln!(
            "[gen-ui-core] Skipping run_all_p0_conformance_vectors outside workspace repo"
        );
        return;
    };
    let vectors_dir = root.join("conformance/vectors");
    assert!(
        vectors_dir.exists(),
        "conformance/vectors directory missing at {}",
        vectors_dir.display()
    );

    let policies_doc = load_json(&vectors_dir.join("policies.json"));
    let profiles = policies_doc["profiles"]
        .as_object()
        .expect("policies.json must have profiles object");

    let suite_files = [
        "two-stage-validation.json",
        "topology-children.json",
        "data-model-binding.json",
        "visible-when-select.json",
        "reader-state.json",
        "admission-policy.json",
    ];

    let mut total_vectors = 0usize;
    for file in suite_files {
        let suite_path = vectors_dir.join(file);
        let suite_doc = load_json(&suite_path);
        assert_eq!(
            suite_doc["schema_version"].as_str(),
            Some("gen-ui.conformance-vectors/v1"),
            "unexpected schema_version in {file}"
        );
        let vectors = suite_doc["vectors"].as_array().expect("suite.vectors");
        assert!(!vectors.is_empty(), "empty vector suite {file}");
        for vec in vectors {
            run_vector(&root, profiles, vec);
            total_vectors += 1;
        }
    }

    assert!(
        total_vectors > 0,
        "expected P0 conformance vectors to execute"
    );
    eprintln!(
        "[gen-ui-core] Executed {total_vectors} P0 conformance vectors across 6 suites: 100% passed"
    );
}
