//! Native Rust integration tests for `gen-ui-host` covering catalog registration,
//! Host-binding admission, presentations, upgrade projection, text markup, and report lifecycle.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use gen_ui_host::{
    AdmitHooks, AdmitOptions, BindingResolveResult, BlockStatus, CheckTextResult,
    ComponentKindClass, ModelTextFormat, ParsedText, Presentation, PresentationLimits,
    PresentationPolicy, ProjectSurfaceInput, RendererReadEnvelope, SnapshotValidationResult,
    TurnQuotaTracker, ValidationConfig, admit_model_submission, canonical_json,
    classify_component_kind, parse_model_text, project_surface_for_renderer, register_catalog,
    snapshot_digest,
};
use serde_json::{Value, json};

const STANDARD_CATALOG_JSON: &str = include_str!("fixtures/standard.catalog.json");
const FIN_UI_CATALOG_JSON: &str = include_str!("fixtures/fin-ui.catalog.json");

/// Returns the `gen-ui` monorepo root when running inside the workspace checkout, or `None`
/// when running from a standalone unpacked `.crate` tarball (e.g. `cargo package`).
///
/// Inside `<repo>/crates/gen-ui-host` (where `<repo>/Cargo.toml` defines the workspace), this
/// always returns `Some(<repo>)` so fixture drift or missing workspace catalogs fail closed.
fn workspace_repo_root() -> Option<PathBuf> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let crates_dir = manifest_dir.parent()?;
    if crates_dir.file_name().and_then(|s| s.to_str()) != Some("crates") {
        return None;
    }
    let root = crates_dir.parent()?;
    let toml_text = fs::read_to_string(root.join("Cargo.toml")).ok()?;
    if toml_text.contains("[workspace]") && toml_text.contains("crates/gen-ui-host") {
        Some(root.to_path_buf())
    } else {
        None
    }
}

#[test]
fn bundled_test_fixtures_match_workspace_catalogs() {
    let Some(root) = workspace_repo_root() else {
        eprintln!("skipping workspace catalog drift check outside monorepo checkout");
        return;
    };
    let std_workspace = fs::read_to_string(root.join("catalogs/standard/catalog.json"))
        .expect("read workspace catalogs/standard/catalog.json");
    assert_eq!(
        STANDARD_CATALOG_JSON, std_workspace,
        "crates/gen-ui-host/tests/fixtures/standard.catalog.json drifted from catalogs/standard/catalog.json"
    );
    let fin_workspace = fs::read_to_string(root.join("fixtures/catalogs/fin-ui/catalog.json"))
        .expect("read workspace fixtures/catalogs/fin-ui/catalog.json");
    assert_eq!(
        FIN_UI_CATALOG_JSON, fin_workspace,
        "crates/gen-ui-host/tests/fixtures/fin-ui.catalog.json drifted from fixtures/catalogs/fin-ui/catalog.json"
    );
}

#[test]
fn registers_real_standard_and_fin_ui_catalogs() {
    let std_raw: Value = serde_json::from_str(STANDARD_CATALOG_JSON).unwrap();
    let fin_raw: Value = serde_json::from_str(FIN_UI_CATALOG_JSON).unwrap();

    let std_cat = register_catalog(&std_raw, true).expect("standard catalog must register");
    assert_eq!(std_cat.catalog_id, "aimpact-inc/gen-ui/standard/v1");
    assert_eq!(
        std_cat.components["Narrative"]
            .text_format
            .get("text")
            .map(String::as_str),
        Some("markdown-subset")
    );

    let fin_cat = register_catalog(&fin_raw, true).expect("fin-ui catalog must register");
    assert!(fin_cat.components["KpiStrip"].host_bound.is_some());
    let fin_id = fin_cat.catalog_id.clone();

    let mut map = BTreeMap::new();
    map.insert(std_cat.catalog_id.clone(), std_cat);
    map.insert(fin_id.clone(), fin_cat);
    assert_eq!(
        classify_component_kind(&map, &fin_id, "KpiStrip"),
        Some(ComponentKindClass::HostBound)
    );
    assert_eq!(
        classify_component_kind(&map, "aimpact-inc/gen-ui/standard/v1", "Narrative"),
        Some(ComponentKindClass::ModelFilled)
    );
}

#[test]
fn canonical_json_and_snapshot_digest_match_js_utf16_fnv1a64() {
    let v = json!({ "b": 2, "a": 1, "nested": { "z": -0.0, "y": "hello" } });
    assert_eq!(
        canonical_json(&v),
        r#"{"a":1,"b":2,"nested":{"y":"hello","z":0}}"#
    );
    let d1 = snapshot_digest(&v);
    assert!(d1.starts_with("fnv1a64:"));
    assert_eq!(d1.len(), "fnv1a64:".len() + 16);
    assert_eq!(
        d1,
        snapshot_digest(&json!({ "nested": { "y": "hello", "z": 0 }, "a": 1, "b": 2 }))
    );
}

#[test]
fn model_text_parser_enforces_markdown_subset_and_raw_html() {
    let ok = parse_model_text("## Summary\n\nRevenue **125.5M** and `code <tag>`", ModelTextFormat::MarkdownSubset);
    match ok {
        ParsedText::Ok { plain_text, .. } => {
            assert_eq!(plain_text, "Summary\n\nRevenue 125.5M and code <tag>");
        }
        ParsedText::Err(e) => panic!("unexpected error: {e:?}"),
    }

    let bad = parse_model_text("Hello <**br**> world", ModelTextFormat::MarkdownSubset);
    match bad {
        ParsedText::Err(e) => {
            assert_eq!(e.code, "text_markup");
            assert_eq!(e.offset, 6);
        }
        ParsedText::Ok { .. } => panic!("expected raw HTML rejection through emphasis"),
    }
}

#[test]
fn admit_model_submission_and_upgrade_projection_end_to_end() {
    let std_cat = register_catalog(&serde_json::from_str(STANDARD_CATALOG_JSON).unwrap(), true).unwrap();
    let fin_cat = register_catalog(&serde_json::from_str(FIN_UI_CATALOG_JSON).unwrap(), true).unwrap();
    let std_id = std_cat.catalog_id.clone();
    let fin_id = fin_cat.catalog_id.clone();
    let mut catalogs = BTreeMap::new();
    catalogs.insert(std_id.clone(), std_cat);
    catalogs.insert(fin_id.clone(), fin_cat);

    let submission = json!({
        "components": [
            { "id": "root", "component": "Column", "children": ["kpi1"] },
            {
                "id": "kpi1",
                "component": "KpiStrip",
                "@catalogId": fin_id,
                "snapshot": { "@path": "/bindings/b1" },
                "title": "Revenue"
            }
        ],
        "bindings": {
            "b1": { "ref": "kpi" }
        }
    });

    let trusted: BTreeSet<String> = ["fin_source".to_owned()].into_iter().collect();
    let mut resolver = |_entry: &Value, _name: &str| BindingResolveResult::Ok {
        snapshot_root: json!({ "asOf": "2026-12-09", "items": [{ "value": 125.5 }] }),
        source_id: "fin_source".to_owned(),
    };
    let mut validator = |_key: &str, _val: &Value| SnapshotValidationResult::Ok;
    let mut check_text = |_input: &gen_ui_host::CheckTextInput| CheckTextResult::Ok;
    let mut hooks = AdmitHooks {
        resolver: Some(&mut resolver),
        validate_snapshot: Some(&mut validator),
        check_text: Some(&mut check_text),
        ..Default::default()
    };

    let res = admit_model_submission(
        &submission,
        &AdmitOptions {
            default_catalog_id: &std_id,
            catalogs: &catalogs,
            presentation: Presentation::Card,
            profile_enabled: true,
            policy: None,
            trusted_sources: Some(&trusted),
            prior: None,
            validation_config: ValidationConfig::strict(),
        },
        &mut hooks,
    )
    .expect("submission must admit");

    let mut bindings_map = BTreeMap::new();
    for (k, v) in &res.bindings {
        bindings_map.insert(k.clone(), v.snapshot_root.clone());
    }
    let mut status_map = BTreeMap::new();
    status_map.insert("kpi1".to_owned(), BlockStatus::Ready);

    // Renderer supports standard only -> KpiStrip is substituted with UpgradeRequired.
    let supported: BTreeSet<String> = [std_id.clone()].into_iter().collect();
    let projected = project_surface_for_renderer(
        &ProjectSurfaceInput {
            item_id: "item1",
            rev: 1,
            default_catalog_id: &std_id,
            standard_catalog_id: Some(&std_id),
            components: &res.components,
            bindings: &bindings_map,
            host_bound_by_component_id: &res.host_bound_by_component_id,
            status_by_component_id: &status_map,
            ui_initial: &json!({}),
            catalogs: Some(&catalogs),
            layout_components: None,
        },
        &supported,
    );

    match projected {
        RendererReadEnvelope::Surface {
            rev,
            substituted_blocks,
            create_surface,
        } => {
            assert_eq!(rev, 1);
            assert_eq!(substituted_blocks, vec!["kpi1".to_owned()]);
            assert!(!create_surface.create_surface.send_data_model);
            assert!(create_surface.create_surface.data_model.bindings.is_empty());
            assert!(create_surface.create_surface.data_model.status.is_empty());
        }
        other => panic!("expected surface with substituted block, got {other:?}"),
    }
}

#[test]
fn turn_quota_tracker_isolates_card_and_report_buckets() {
    let mut tracker = TurnQuotaTracker::new("t1");
    let card_policy = PresentationPolicy {
        presentation: Presentation::Card,
        limits: PresentationLimits {
            max_items_per_turn: Some(1),
            ..Default::default()
        },
        allowed_components: None,
        report_roles: None,
    };
    let report_policy = PresentationPolicy {
        presentation: Presentation::Report,
        limits: PresentationLimits {
            max_items_per_turn: Some(1),
            ..Default::default()
        },
        allowed_components: None,
        report_roles: None,
    };

    assert!(tracker.check_create(&card_policy, 0).is_none());
    tracker.record_create(Presentation::Card, 1);
    assert!(tracker.check_create(&card_policy, 0).is_some());
    assert!(tracker.check_create(&report_policy, 0).is_none());
}

#[cfg(feature = "report")]
#[test]
fn report_feature_number_comparator_and_host_item_record_restore() {
    use gen_ui_host::{
        EvidenceNumber, EvidenceUnit, HostItemConfig, HostSurfaceItem, NumberCheckOptions,
        NumberComparator, NumberComparatorConfig, NumberTokenUnit, NumberUnitExtension,
        ReportAdmitHooks, default_number_comparator,
    };

    // Generic comparator excludes finance units (bn) while supporting generic M/B/亿/% and Unicode digits.
    let generic = default_number_comparator();
    let bad = generic.find_unsupported_number(
        "Revenue reached 660.3bn",
        &mut NumberCheckOptions {
            evidence: &[EvidenceNumber {
                value: 660_257_000_000.0,
                unit: EvidenceUnit::Plain,
            }],
            cited: true,
            extra_scrubber: None,
            is_exempt: None,
        },
    );
    assert_eq!(bad.map(|t| t.text), Some("660.3".to_owned()));

    let fin = NumberComparator::new(&NumberComparatorConfig {
        extra_units: vec![NumberUnitExtension {
            token: "bn".into(),
            kind: NumberTokenUnit::Scaled,
            scale: Some(1e9),
            whole_word: false,
            letter_boundary: true,
        }],
    });
    assert!(
        fin.find_unsupported_number(
            "Revenue reached 660.3bn and ١٢٥٫٥M",
            &mut NumberCheckOptions {
                evidence: &[
                    EvidenceNumber {
                        value: 660_257_000_000.0,
                        unit: EvidenceUnit::Plain,
                    },
                    EvidenceNumber {
                        value: 125_500_000.0,
                        unit: EvidenceUnit::Plain,
                    },
                ],
                cited: true,
                extra_scrubber: None,
                is_exempt: None,
            },
        )
        .is_none()
    );

    // HostSurfaceItem create -> record -> JSON roundtrip -> restore -> stale_base_rev.
    let std_cat = register_catalog(&serde_json::from_str(STANDARD_CATALOG_JSON).unwrap(), true).unwrap();
    let fin_cat = register_catalog(&serde_json::from_str(FIN_UI_CATALOG_JSON).unwrap(), true).unwrap();
    let std_id = std_cat.catalog_id.clone();
    let fin_id = fin_cat.catalog_id.clone();
    let mut catalogs = BTreeMap::new();
    catalogs.insert(std_id.clone(), std_cat);
    catalogs.insert(fin_id.clone(), fin_cat);

    let cfg = HostItemConfig {
        item_id: "rep_1".to_owned(),
        default_catalog_id: std_id.clone(),
        standard_catalog_id: std_id,
        catalogs,
        policy: PresentationPolicy {
            presentation: Presentation::Report,
            limits: PresentationLimits::default(),
            allowed_components: None,
            report_roles: None,
        },
        profile_enabled: true,
        catalog_policy: None,
        trusted_sources: Some(["fin_src".to_owned()].into_iter().collect()),
        validation_config: ValidationConfig::strict(),
    };

    let sub = json!({
        "components": [
            { "id": "root", "component": "Column", "children": ["kpi1", "n1"] },
            {
                "id": "kpi1",
                "component": "KpiStrip",
                "@catalogId": fin_id,
                "snapshot": { "@path": "/bindings/b1" },
                "title": "Revenue"
            },
            {
                "id": "n1",
                "component": "Narrative",
                "text": "Revenue reached 125.5 million.",
                "citations": ["kpi1"]
            }
        ],
        "bindings": { "b1": { "q": "kpi" } }
    });

    let mut resolver = |_e: &Value, _n: &str| BindingResolveResult::Ok {
        snapshot_root: json!({ "asOf": "2026-12-09", "revenue": 125_500_000 }),
        source_id: "fin_src".to_owned(),
    };
    let mut validate_snap = |_k: &str, _v: &Value| SnapshotValidationResult::Ok;
    let mut derive_status = |_k: &str, _v: &Value, _c: &str, _b: &str| BlockStatus::Ready;
    let mut extract_ev = |_k: &str, _v: &Value| {
        vec![EvidenceNumber {
            value: 125_500_000.0,
            unit: EvidenceUnit::Plain,
        }]
    };
    let mut check_text = |_i: &gen_ui_host::CheckTextInput| CheckTextResult::Ok;

    let mut hooks = ReportAdmitHooks {
        resolver: Some(&mut resolver),
        validate_snapshot: Some(&mut validate_snap),
        derive_status: Some(&mut derive_status),
        extract_evidence: Some(&mut extract_ev),
        check_text: Some(&mut check_text),
        ..Default::default()
    };

    let item = HostSurfaceItem::create(cfg.clone(), &sub, None, None, &mut hooks)
        .expect("HostSurfaceItem::create must succeed");
    assert_eq!(item.rev(), 1);
    let summary = item.summary_envelope();
    assert_eq!(summary.as_of.as_deref(), Some("2026-12-09"));
    assert_eq!(summary.ready_block_count, 1);

    let recorded = serde_json::to_value(item.record()).unwrap();
    let mut restored = HostSurfaceItem::restore(cfg, &recorded, &mut hooks)
        .expect("HostSurfaceItem::restore must succeed");
    assert_eq!(restored.rev(), 1);
    assert_eq!(restored.summary_envelope(), summary);

    // Stale baseRev rejected without mutating rev.
    let stale = restored.edit(0, &sub, None, None, &mut hooks);
    match stale {
        gen_ui_host::EditResult::Err {
            code, current_rev, ..
        } => {
            assert_eq!(code, gen_ui_host::ReportErrorCode::StaleBaseRev);
            assert_eq!(current_rev, 1);
        }
        gen_ui_host::EditResult::Ok { .. } => panic!("expected stale_base_rev"),
    }
}

/// Runs the exact same message batch through BOTH `gen_ui_core::SurfaceValidator` (configured
/// identically to Host: `AdmissionPolicy::a2ui_default()`, `ParseMessageOptions::strict()`,
/// `ValidationMode::TwoStage`, `integrity_boundary: true`) and `gen_ui_host::A2uiV1MessageValidator`,
/// asserting identical accept/reject decisions and returning `(core_ok, host_ok)`.
fn assert_batch_parity(
    raw_catalogs: &[Value],
    messages: &Value,
    expected_ok: bool,
    label: &str,
) {
    let mut core_registry = gen_ui_core::CatalogRegistry::new();
    let mut host_catalogs = BTreeMap::new();
    for raw in raw_catalogs {
        let core_cat = gen_ui_core::register_v1_catalog(raw)
            .unwrap_or_else(|e| panic!("[{label}] core register_v1_catalog failed: {e:?}"));
        let host_cat = gen_ui_host::register_v1_catalog(raw)
            .unwrap_or_else(|e| panic!("[{label}] host register_v1_catalog failed: {e:?}"));
        core_registry.insert(core_cat);
        host_catalogs.insert(host_cat.catalog_id.clone(), host_cat);
    }

    let mut core_validator = gen_ui_core::SurfaceValidator::new(
        core_registry,
        gen_ui_core::ValidationConfig::strict(),
        gen_ui_core::AdmissionPolicy::a2ui_default(),
    )
    .with_parse_options(gen_ui_core::ParseMessageOptions::strict());

    let mut host_validator =
        gen_ui_host::A2uiV1MessageValidator::new(host_catalogs, ValidationConfig::strict());

    let core_res = core_validator
        .prepare_batch_value(
            messages,
            gen_ui_core::ValidationMode::TwoStage,
            true,
            None,
        )
        .and_then(|prep| core_validator.commit_prepared(prep).map_err(|e| vec![e]));
    let host_res = host_validator.validate_messages(messages, None);

    assert_eq!(
        core_res.is_ok(),
        host_res.is_ok(),
        "[{label}] core vs host parity divergence!\ncore={core_res:?}\nhost={host_res:?}"
    );
    assert_eq!(
        core_res.is_ok(),
        expected_ok,
        "[{label}] expected ok={expected_ok}, got core={core_res:?}, host={host_res:?}"
    );
}

fn assert_catalog_registration_parity(raw_catalog: &Value, expected_ok: bool, label: &str) {
    let core_res = gen_ui_core::register_v1_catalog(raw_catalog);
    let host_res = gen_ui_host::register_v1_catalog(raw_catalog);
    assert_eq!(
        core_res.is_ok(),
        host_res.is_ok(),
        "[{label}] catalog registration parity divergence!\ncore={core_res:?}\nhost={host_res:?}"
    );
    assert_eq!(
        core_res.is_ok(),
        expected_ok,
        "[{label}] expected catalog ok={expected_ok}, got core={core_res:?}, host={host_res:?}"
    );
}

#[test]
fn cross_engine_parity_draft2020_keywords_and_formats() {
    let cat_id = "test/parity-keywords/v1";
    let catalog = json!({
        "catalogId": cat_id,
        "protocolVersion": "1.0",
        "components": {
            "Box": {
                "type": "object",
                "properties": {
                    "component": { "const": "Box" },
                    "depObj": {
                        "type": "object",
                        "properties": {
                            "card": { "type": "string" },
                            "billing": { "type": "string" }
                        },
                        "dependentRequired": {
                            "card": ["billing"]
                        },
                        "additionalProperties": false
                    },
                    "tuple": {
                        "type": "array",
                        "prefixItems": [
                            { "type": "string" },
                            { "type": "integer" }
                        ],
                        "items": { "type": "boolean" }
                    },
                    "zeroToTwoBig": {
                        "type": "array",
                        "items": { "type": "integer" },
                        "contains": { "type": "integer", "minimum": 10 },
                        "minContains": 0,
                        "maxContains": 2
                    },
                    "atLeastTwoBig": {
                        "type": "array",
                        "items": { "type": "integer" },
                        "contains": { "type": "integer", "minimum": 10 },
                        "minContains": 2
                    },
                    "defaultContains": {
                        "type": "array",
                        "items": { "type": "integer" },
                        "contains": { "type": "integer", "minimum": 10 }
                    },
                    "even": { "type": "number", "multipleOf": 2 },
                    "tri": { "type": "number", "multipleOf": 3 },
                    "unit": { "type": "number", "multipleOf": 1 },
                    "link": { "type": "string", "format": "uri" },
                    "clock": { "type": "string", "format": "time" },
                    "day": { "type": "string", "format": "date" },
                    "floatBoundStr": { "type": "string", "minLength": 1.0 },
                    "floatBoundArr": { "type": "array", "items": { "type": "string" }, "minItems": 1.0 },
                    "openInner": {
                        "allOf": [
                            {
                                "type": "object",
                                "properties": { "a": { "type": "string" } },
                                "unevaluatedProperties": true
                            }
                        ],
                        "unevaluatedProperties": false
                    }
                },
                "required": ["component"]
            }
        }
    });

    let msg = |props: Value| {
        let mut comp = props.as_object().unwrap().clone();
        comp.insert("id".into(), json!("root"));
        comp.insert("component".into(), json!("Box"));
        json!([{
            "version": "1.0",
            "createSurface": {
                "surfaceId": "s1",
                "catalogId": cat_id,
                "components": [Value::Object(comp)]
            }
        }])
    };

    // 1. dependentRequired
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "depObj": {} })), true, "depReq absent trigger");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "depObj": { "card": "4242", "billing": "123 St" } })), true, "depReq satisfied");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "depObj": { "card": "4242" } })), false, "depReq missing required");

    // dependentSchemas remains rejected at registration by both engines.
    assert_catalog_registration_parity(
        &json!({
            "catalogId": "test/dep-schemas/v1",
            "protocolVersion": "1.0",
            "components": {
                "X": {
                    "type": "object",
                    "properties": { "component": { "const": "X" } },
                    "dependentSchemas": { "a": { "required": ["b"] } }
                }
            }
        }),
        false,
        "dependentSchemas rejected",
    );

    // 2. prefixItems + items offset
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "tuple": ["ok", 42] })), true, "prefixItems exact tuple");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "tuple": ["ok", 42, true, false] })), true, "prefixItems + trailing items");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "tuple": ["ok", "bad"] })), false, "prefixItems slot 1 mismatch");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "tuple": ["ok", 42, "not-bool"] })), false, "items offset slot 2 mismatch");

    // 3. minContains (including 0) / maxContains / contains
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "zeroToTwoBig": [] })), true, "minContains=0 empty array");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "zeroToTwoBig": [1, 2] })), true, "minContains=0 non-matching");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "zeroToTwoBig": [10, 20] })), true, "maxContains=2 exact");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "zeroToTwoBig": [10, 20, 30] })), false, "maxContains=2 exceeded");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "atLeastTwoBig": [10] })), false, "minContains=2 unmet");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "atLeastTwoBig": [10, 11] })), true, "minContains=2 met");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "defaultContains": [] })), false, "default minContains=1 empty");

    // 4. multipleOf precision & registration guards
    // 2^127 = 170141183460469231731687303715884105728.0 (exact power of 2; previously saturated i128::MAX).
    let two_pow_127 = serde_json::Number::from_f64(2f64.powi(127)).unwrap();
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "even": Value::Number(two_pow_127) })), true, "2^127 % 2 == 0");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "tri": 1e20 })), false, "1e20 % 3 != 0");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "unit": 1e-13 })), false, "1e-13 % 1 != 0");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "tri": -6 })), true, "-6 % 3 == 0");

    // Registration rejects fractional (0.5) and zero (0) multipleOf in both engines.
    for (label, bad_mult) in [("multipleOf=0.5", json!(0.5)), ("multipleOf=0", json!(0))] {
        assert_catalog_registration_parity(
            &json!({
                "catalogId": format!("test/bad-mult-{label}/v1"),
                "protocolVersion": "1.0",
                "components": {
                    "N": {
                        "type": "object",
                        "properties": {
                            "component": { "const": "N" },
                            "x": { "type": "number", "multipleOf": bad_mult }
                        },
                        "required": ["component"]
                    }
                }
            }),
            false,
            label,
        );
    }

    // Direct schema evaluation exact base-10 rational fractional multipleOf (0.3 % 0.1 == 0, 0.3 % 0.2 != 0).
    let s_01 = json!({ "type": "number", "multipleOf": 0.1 });
    let s_02 = json!({ "type": "number", "multipleOf": 0.2 });
    assert!(gen_ui_core::validate_value_against_schema(&json!(0.3), &s_01, None, "", None).is_empty());
    assert!(gen_ui_host::validate_value_against_schema(&json!(0.3), &s_01, None, "", None).is_empty());
    assert!(!gen_ui_core::validate_value_against_schema(&json!(0.3), &s_02, None, "", None).is_empty());
    assert!(!gen_ui_host::validate_value_against_schema(&json!(0.3), &s_02, None, "", None).is_empty());

    // 5. IPvFuture URI + invalid IPv6 rejection
    for good_uri in [
        "https://[v1.foo]/",
        "https://[V1.foo]/",
        "https://[v1.a+b]/",
        "https://[::1]:8080/a",
        "https://[::ffff:192.0.2.128]/test",
    ] {
        assert!(gen_ui_core::is_valid_format(good_uri, "uri"));
        assert!(gen_ui_host::is_valid_format(good_uri, "uri"));
        assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "link": good_uri })), true, good_uri);
    }
    for bad_uri in [
        "https://[::1::2]/",
        "https://[---]/",
        "https://[v]/",
        "https://[1:2:3:4:5:6:7:8:9]/",
    ] {
        assert!(!gen_ui_core::is_valid_format(bad_uri, "uri"));
        assert!(!gen_ui_host::is_valid_format(bad_uri, "uri"));
        assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "link": bad_uri })), false, bad_uri);
    }

    // 7a. UTF-8 time ("12:34:€") no-panic & leading '+' date/time rejected
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "clock": "12:34:€" })), false, "utf8 time no panic");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "clock": "+1:+2:+3" })), false, "plus time rejected");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "day": "+026-+5-+1" })), false, "plus date rejected");

    // 7b. Float-encoded integer bounds (1.0)
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "floatBoundStr": "" })), false, "float minLength=1.0 rejects empty");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "floatBoundStr": "a" })), true, "float minLength=1.0 accepts non-empty");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "floatBoundArr": [] })), false, "float minItems=1.0 rejects empty");
    assert_batch_parity(std::slice::from_ref(&catalog), &msg(json!({ "floatBoundArr": ["x"] })), true, "float minItems=1.0 accepts non-empty");

    // 7c. unevaluatedProperties: true annotation inside allOf with outer unevaluatedProperties: false
    assert_batch_parity(
        &[catalog],
        &msg(json!({ "openInner": { "a": "ok", "extra": 123 } })),
        true,
        "unevaluatedProperties: true marks keys evaluated",
    );
}

#[test]
fn cross_engine_parity_two_stage_refs_allowed_callers_local_defs_and_host_bound_prefix_items() {
    let cat_id = "test/parity-topology/v1";
    let catalog = json!({
        "catalogId": cat_id,
        "protocolVersion": "1.0",
        "components": {
            "Box": {
                "type": "object",
                "$defs": {
                    "LocalChild": { "$ref": "common_types.json#/$defs/Child" },
                    "LocalTitle": { "type": "string", "minLength": 2 }
                },
                "properties": {
                    "component": { "const": "Box" },
                    "child": { "$ref": "#/$defs/LocalChild" },
                    "title": { "$ref": "#/$defs/LocalTitle" }
                },
                "required": ["component"]
            },
            "Leaf": {
                "type": "object",
                "properties": {
                    "component": { "const": "Leaf" },
                    "label": { "$ref": "common_types.json#/$defs/DynamicString" }
                },
                "required": ["component"]
            }
        },
        "functions": {
            "defaultCallerFn": {
                "type": "object",
                "properties": {
                    "@call": { "const": "defaultCallerFn" },
                    "args": {
                        "type": "object",
                        "properties": { "v": { "type": "string" } },
                        "additionalProperties": false
                    }
                },
                "required": ["@call"],
                "additionalProperties": false,
                "returnType": "string"
            },
            "bothCallersFn": {
                "type": "object",
                "properties": {
                    "@call": { "const": "bothCallersFn" },
                    "args": { "type": "object", "additionalProperties": false }
                },
                "required": ["@call"],
                "additionalProperties": false,
                "returnType": "string",
                "allowedCallers": "rendererOrAgent"
            }
        }
    });

    // 6. Same-batch forward references & out-of-order root + batch-boundary dangling ref rejection
    assert_batch_parity(
        std::slice::from_ref(&catalog),
        &json!([
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "s_fwd",
                    "catalogId": cat_id,
                    "components": [{ "id": "root", "component": "Box", "child": "c1", "title": "hi" }]
                }
            },
            {
                "version": "1.0",
                "updateComponents": {
                    "surfaceId": "s_fwd",
                    "components": [{ "id": "c1", "component": "Leaf", "label": "ok" }]
                }
            }
        ]),
        true,
        "same-batch forward reference",
    );

    assert_batch_parity(
        std::slice::from_ref(&catalog),
        &json!([
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "s_ooo",
                    "catalogId": cat_id,
                    "components": [{ "id": "leaf", "component": "Leaf", "label": "ok" }]
                }
            },
            {
                "version": "1.0",
                "updateComponents": {
                    "surfaceId": "s_ooo",
                    "components": [{ "id": "root", "component": "Box", "child": "leaf", "title": "hi" }]
                }
            }
        ]),
        true,
        "same-batch out-of-order root",
    );

    assert_batch_parity(
        std::slice::from_ref(&catalog),
        &json!([
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "s_dangle",
                    "catalogId": cat_id,
                    "components": [{ "id": "root", "component": "Box", "child": "missing_id", "title": "hi" }]
                }
            }
        ]),
        false,
        "dangling ref rejected at batch boundary",
    );

    assert_batch_parity(
        std::slice::from_ref(&catalog),
        &json!([
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "s_local_def_fail",
                    "catalogId": cat_id,
                    "components": [{ "id": "root", "component": "Box", "title": "x" }]
                }
            }
        ]),
        false,
        "component-local $defs minLength=2 enforced",
    );

    // 7d. allowedCallers defaults to RendererOnly (rejected for Agent callRendererFunction, accepted for Renderer)
    assert_batch_parity(
        std::slice::from_ref(&catalog),
        &json!([
            {
                "version": "1.0",
                "callRendererFunction": {
                    "functionCallId": "fc1",
                    "callFunction": { "@call": "defaultCallerFn", "catalogId": cat_id, "args": { "v": "a" } }
                }
            }
        ]),
        false,
        "default allowedCallers=RendererOnly rejects Agent callRendererFunction",
    );

    assert_batch_parity(
        std::slice::from_ref(&catalog),
        &json!([
            {
                "version": "1.0",
                "callRendererFunction": {
                    "functionCallId": "fc2",
                    "callFunction": { "@call": "bothCallersFn", "catalogId": cat_id, "args": {} }
                }
            }
        ]),
        true,
        "allowedCallers=rendererOrAgent accepts Agent callRendererFunction",
    );

    assert_batch_parity(
        &[catalog],
        &json!([
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "s_fn",
                    "catalogId": cat_id,
                    "components": [{
                        "id": "root",
                        "component": "Leaf",
                        "label": { "@call": "defaultCallerFn", "args": { "v": "hi" } }
                    }]
                }
            }
        ]),
        true,
        "default allowedCallers=RendererOnly accepts Renderer expression call",
    );

    // requiresUserActivation: true requires allowedCallers: rendererOnly in both engines.
    assert_catalog_registration_parity(
        &json!({
            "catalogId": "test/user-activation-invariant/v1",
            "protocolVersion": "1.0",
            "functions": {
                "badAct": {
                    "type": "object",
                    "properties": { "@call": { "const": "badAct" } },
                    "required": ["@call"],
                    "returnType": "void",
                    "allowedCallers": "rendererOrAgent",
                    "requiresUserActivation": true
                }
            }
        }),
        false,
        "requiresUserActivation => RendererOnly",
    );

    // Host-bound registration walks prefixItems for numeric schemas and boolean schemas.
    let hb_numeric_prefix = json!({
        "catalogId": "test/hb-prefix-num/v1",
        "protocolVersion": "1.0",
        "components": {
            "Metric": {
                "type": "object",
                "metadata": {
                    "extensions": {
                        "com_aimpact_genui": {
                            "hostBound": true,
                            "dataProp": "snapshot",
                            "evidence": ["/val"],
                            "citable": true
                        }
                    }
                },
                "properties": {
                    "component": { "const": "Metric" },
                    "snapshot": { "$ref": "common_types.json#/$defs/DataBinding" },
                    "badTuple": {
                        "type": "array",
                        "prefixItems": [{ "type": "number" }]
                    }
                },
                "required": ["component", "snapshot"],
                "additionalProperties": false
            }
        }
    });
    let hb_err = register_catalog(&hb_numeric_prefix, true).unwrap_err();
    assert!(
        hb_err
            .iter()
            .any(|e| e.code == gen_ui_host::AdmissionErrorCode::RegistrationNumericProp),
        "expected RegistrationNumericProp on Host-bound prefixItems numeric schema, got {hb_err:?}"
    );

    let hb_bool_prefix = json!({
        "catalogId": "test/hb-prefix-bool/v1",
        "protocolVersion": "1.0",
        "components": {
            "Metric": {
                "type": "object",
                "metadata": {
                    "extensions": {
                        "com_aimpact_genui": {
                            "hostBound": true,
                            "dataProp": "snapshot",
                            "evidence": ["/val"],
                            "citable": true
                        }
                    }
                },
                "properties": {
                    "component": { "const": "Metric" },
                    "snapshot": { "$ref": "common_types.json#/$defs/DataBinding" },
                    "badTuple": {
                        "type": "array",
                        "prefixItems": [true]
                    }
                },
                "required": ["component", "snapshot"],
                "additionalProperties": false
            }
        }
    });
    let hb_bool_err = register_catalog(&hb_bool_prefix, true).unwrap_err();
    assert!(
        hb_bool_err
            .iter()
            .any(|e| e.code == gen_ui_host::AdmissionErrorCode::RegistrationPropType),
        "expected RegistrationPropType on Host-bound prefixItems boolean schema, got {hb_bool_err:?}"
    );

    // Regression (#54): Host-bound auxiliary array prop with prefixItems + items: {type: "string"}
    // must reject both object schemas and DataBinding $ref smuggling.
    let hb_smuggled_binding = json!({
        "catalogId": "test/hb-prefix-smuggle-binding/v1",
        "protocolVersion": "1.0",
        "components": {
            "Metric": {
                "type": "object",
                "metadata": {
                    "extensions": {
                        "com_aimpact_genui": {
                            "hostBound": true,
                            "dataProp": "snapshot",
                            "evidence": ["/val"],
                            "citable": true
                        }
                    }
                },
                "properties": {
                    "component": { "const": "Metric" },
                    "snapshot": { "$ref": "common_types.json#/$defs/DataBinding" },
                    "tags": {
                        "type": "array",
                        "prefixItems": [{ "$ref": "common_types.json#/$defs/DataBinding" }],
                        "items": { "type": "string" }
                    }
                },
                "required": ["component", "snapshot"],
                "additionalProperties": false
            }
        }
    });
    let smuggle_binding_err = register_catalog(&hb_smuggled_binding, true).unwrap_err();
    assert!(
        smuggle_binding_err
            .iter()
            .any(|e| e.code == gen_ui_host::AdmissionErrorCode::RegistrationPropType
                && e.pointer == "/components/Metric/properties/tags"),
        "expected RegistrationPropType rejecting DataBinding prefixItems smuggling, got {smuggle_binding_err:?}"
    );

    let hb_smuggled_object = json!({
        "catalogId": "test/hb-prefix-smuggle-object/v1",
        "protocolVersion": "1.0",
        "components": {
            "Metric": {
                "type": "object",
                "metadata": {
                    "extensions": {
                        "com_aimpact_genui": {
                            "hostBound": true,
                            "dataProp": "snapshot",
                            "evidence": ["/val"],
                            "citable": true
                        }
                    }
                },
                "properties": {
                    "component": { "const": "Metric" },
                    "snapshot": { "$ref": "common_types.json#/$defs/DataBinding" },
                    "tags": {
                        "type": "array",
                        "prefixItems": [{ "type": "object", "additionalProperties": false }],
                        "items": { "type": "string" }
                    }
                },
                "required": ["component", "snapshot"],
                "additionalProperties": false
            }
        }
    });
    let smuggle_obj_err = register_catalog(&hb_smuggled_object, true).unwrap_err();
    assert!(
        smuggle_obj_err
            .iter()
            .any(|e| e.code == gen_ui_host::AdmissionErrorCode::RegistrationPropType
                && e.pointer == "/components/Metric/properties/tags"),
        "expected RegistrationPropType rejecting object prefixItems smuggling, got {smuggle_obj_err:?}"
    );

    // Regression (#54): visibleWhen.in with prefixItems must be rejected.
    let hb_visible_when_prefix = json!({
        "catalogId": "test/hb-vw-prefix/v1",
        "protocolVersion": "1.0",
        "components": {
            "Metric": {
                "type": "object",
                "metadata": {
                    "extensions": {
                        "com_aimpact_genui": {
                            "hostBound": true,
                            "dataProp": "snapshot",
                            "evidence": ["/val"],
                            "citable": true
                        }
                    }
                },
                "properties": {
                    "component": { "const": "Metric" },
                    "snapshot": { "$ref": "common_types.json#/$defs/DataBinding" },
                    "visibleWhen": {
                        "type": "object",
                        "properties": {
                            "filter": { "type": "string" },
                            "in": {
                                "type": "array",
                                "prefixItems": [{ "type": "object", "additionalProperties": false }],
                                "items": { "type": "string" },
                                "minItems": 1
                            }
                        },
                        "required": ["filter", "in"],
                        "additionalProperties": false
                    }
                },
                "required": ["component", "snapshot"],
                "additionalProperties": false
            }
        }
    });
    let vw_prefix_err = register_catalog(&hb_visible_when_prefix, true).unwrap_err();
    assert!(
        vw_prefix_err
            .iter()
            .any(|e| e.code == gen_ui_host::AdmissionErrorCode::RegistrationPropType
                && e.pointer == "/components/Metric/properties/visibleWhen"),
        "expected RegistrationPropType rejecting visibleWhen.in prefixItems, got {vw_prefix_err:?}"
    );

    // Regression (#54): component-local $defs alias containing allOf must not evade ref_chain_has_all_of.
    let hb_local_def_allof = json!({
        "catalogId": "test/hb-local-def-allof/v1",
        "protocolVersion": "1.0",
        "components": {
            "Metric": {
                "type": "object",
                "$defs": {
                    "LocalAllOfStr": {
                        "allOf": [{ "type": "string" }]
                    }
                },
                "metadata": {
                    "extensions": {
                        "com_aimpact_genui": {
                            "hostBound": true,
                            "dataProp": "snapshot",
                            "evidence": ["/val"],
                            "citable": true
                        }
                    }
                },
                "properties": {
                    "component": { "const": "Metric" },
                    "snapshot": { "$ref": "common_types.json#/$defs/DataBinding" },
                    "label": { "$ref": "#/$defs/LocalAllOfStr" }
                },
                "required": ["component", "snapshot"],
                "additionalProperties": false
            }
        }
    });
    let local_allof_err = register_catalog(&hb_local_def_allof, true).unwrap_err();
    assert!(
        local_allof_err
            .iter()
            .any(|e| e.code == gen_ui_host::AdmissionErrorCode::RegistrationPropType
                && e.pointer == "/components/Metric/properties/label"),
        "expected RegistrationPropType rejecting component-local $defs allOf alias, got {local_allof_err:?}"
    );
}

