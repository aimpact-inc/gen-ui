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
