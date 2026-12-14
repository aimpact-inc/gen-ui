//! Authoritative Host item state machine (`HostSurfaceItem`) and fail-closed `HostItemRecord` v1
//! serialization/restoration (ADR-068 D2, D3.6, D3.7, D4, D6, D7).

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::pointer::{join_index, join_pointer, unescape_pointer_token};
use gen_ui_core::policy::ValidationConfig;
use serde_json::{Map, Value, json};

use crate::admission::{
    ComponentInstance, RegisteredCatalog, cmp_utf16, component_id, snapshot_digest,
};
use crate::host_binding::{
    CatalogPolicy, HostBoundIdentity, Presentation, SnapshotProjectionResult, admit_snapshot_value,
    lookup_component_catalog, snapshot_validator_key,
};
use crate::presentation::{PresentationPolicy, TurnQuotaTracker, resolve_report_role_sets};
use crate::report::admit::{
    QuotaMode, ReportAdmitHooks, ReportAdmitOptions, ReportAdmitSuccess, admit_report_submission,
};
use crate::report::citations::collect_mounted_component_ids;
use crate::report::{
    BlockAttemptRecord, EditResult, EvidenceNumber, EvidenceUnit, HostItemRecord,
    PriorReportSurfaceState, ReportBindingRecord, ReportError, ReportErrorCode, RerunResult,
    RetryErrorCode, RetryResult, SurfaceSummaryEnvelope,
};
use crate::upgrade::{
    BlockStatus, DEFAULT_STANDARD_CATALOG_ID, ProjectSurfaceInput, RendererReadEnvelope,
    project_surface_for_renderer,
};

const MAX_PERSISTED_DEPTH: usize = 64;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

const RECORD_KEYS: &[&str] = &[
    "recordVersion",
    "itemId",
    "presentation",
    "defaultCatalogId",
    "rev",
    "editsUsed",
    "turnsOpened",
    "modelCalls",
    "components",
    "bindings",
    "hostBoundByComponentId",
    "retiredHostBoundIds",
    "statusByComponentId",
    "uiInitial",
];
const BINDING_KEYS: &[&str] = &[
    "bindingName",
    "componentType",
    "catalogId",
    "sourceId",
    "snapshotRoot",
    "digest",
    "status",
    "attempts",
    "evidence",
];
const ATTEMPT_KEYS: &[&str] = &["attemptId", "status"];
const ATTEMPT_OPTIONAL_KEYS: &[&str] = &["digest", "failureCode"];
const EVIDENCE_KEYS: &[&str] = &["value", "unit"];
const IDENTITY_KEYS: &[&str] = &["component", "catalogId", "bindingName"];

fn is_snapshot_digest_format(s: &str) -> bool {
    let Some(hex) = s.strip_prefix("fnv1a64:") else {
        return false;
    };
    hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn check_persisted_depth(root: &Value, root_pointer: &str) -> Result<(), (String, String)> {
    let mut stack: Vec<(&Value, String, usize)> = vec![(root, root_pointer.to_owned(), 1)];
    while let Some((val, ptr, depth)) = stack.pop() {
        match val {
            Value::Null | Value::Bool(_) | Value::String(_) => {}
            Value::Number(n) => {
                if !n.as_f64().is_some_and(f64::is_finite) {
                    return Err((ptr, "must be a finite number".to_owned()));
                }
            }
            Value::Array(arr) => {
                if depth > MAX_PERSISTED_DEPTH {
                    return Err((
                        ptr,
                        format!("nests deeper than {MAX_PERSISTED_DEPTH} levels"),
                    ));
                }
                for (i, item) in arr.iter().enumerate().rev() {
                    stack.push((item, join_index(&ptr, i), depth + 1));
                }
            }
            Value::Object(map) => {
                if depth > MAX_PERSISTED_DEPTH {
                    return Err((
                        ptr,
                        format!("nests deeper than {MAX_PERSISTED_DEPTH} levels"),
                    ));
                }
                let entries: Vec<(&String, &Value)> = map.iter().collect();
                for (k, v) in entries.into_iter().rev() {
                    stack.push((v, join_pointer(&ptr, k), depth + 1));
                }
            }
        }
    }
    Ok(())
}

fn parse_block_status(s: &str) -> Option<BlockStatus> {
    match s {
        "ready" => Some(BlockStatus::Ready),
        "partial" => Some(BlockStatus::Partial),
        "empty" => Some(BlockStatus::Empty),
        "degraded" => Some(BlockStatus::Degraded),
        "failed" => Some(BlockStatus::Failed),
        _ => None,
    }
}

fn parse_presentation(s: &str) -> Option<Presentation> {
    match s {
        "card" => Some(Presentation::Card),
        "report" => Some(Presentation::Report),
        _ => None,
    }
}

fn parse_evidence_unit(s: &str) -> Option<EvidenceUnit> {
    match s {
        "plain" => Some(EvidenceUnit::Plain),
        "percent" => Some(EvidenceUnit::Percent),
        "ratio" => Some(EvidenceUnit::Ratio),
        _ => None,
    }
}

fn parse_safe_u64(v: &Value, min: u64) -> Option<u64> {
    if let Some(u) = v.as_u64() {
        (u >= min && u <= MAX_SAFE_INTEGER).then_some(u)
    } else if let Some(i) = v.as_i64() {
        (i >= 0 && (i as u64) >= min && (i as u64) <= MAX_SAFE_INTEGER).then_some(i as u64)
    } else if let Some(f) = v.as_f64() {
        (f.is_finite()
            && f.fract() == 0.0
            && f >= (min as f64)
            && f <= (MAX_SAFE_INTEGER as f64))
            .then_some(f as u64)
    } else {
        None
    }
}

fn validate_evidence_rows(
    val: &Value,
    pointer: &str,
) -> Result<Vec<EvidenceNumber>, (String, String)> {
    check_persisted_depth(val, pointer)?;
    let Some(arr) = val.as_array() else {
        return Err((pointer.to_owned(), "must be an array".to_owned()));
    };
    let mut out = Vec::with_capacity(arr.len());
    for (index, row) in arr.iter().enumerate() {
        let at = join_index(pointer, index);
        let Some(obj) = row.as_object() else {
            return Err((at, "must be an object".to_owned()));
        };
        for k in obj.keys() {
            if !EVIDENCE_KEYS.contains(&k.as_str()) {
                return Err((join_pointer(&at, k), "is not an evidence member".to_owned()));
            }
        }
        let Some(num) = obj.get("value").and_then(Value::as_f64).filter(|f| f.is_finite()) else {
            return Err((join_pointer(&at, "value"), "must be a finite number".to_owned()));
        };
        let Some(unit) = obj
            .get("unit")
            .and_then(Value::as_str)
            .and_then(parse_evidence_unit)
        else {
            return Err((
                join_pointer(&at, "unit"),
                "must be one of plain, percent, ratio".to_owned(),
            ));
        };
        out.push(EvidenceNumber {
            value: if num == 0.0 { 0.0 } else { num },
            unit,
        });
    }
    Ok(out)
}

fn record_fail(errors: &mut Vec<ReportError>, pointer: &str, message: &str) {
    let disp = if pointer.is_empty() { "/" } else { pointer };
    errors.push(ReportError::new(
        ReportErrorCode::SchemaInvalid,
        pointer,
        format!("HostItemRecord {disp} {message}"),
    ));
}

fn check_closed_object<'a>(
    value: &'a Value,
    pointer: &str,
    required: &[&str],
    optional: &[&str],
    errors: &mut Vec<ReportError>,
) -> Option<&'a Map<String, Value>> {
    let Some(obj) = value.as_object() else {
        record_fail(errors, pointer, "must be an object");
        return None;
    };
    let before = errors.len();
    for &key in required {
        if !obj.contains_key(key) {
            record_fail(errors, &join_pointer(pointer, key), "is required");
        }
    }
    for key in obj.keys() {
        if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            record_fail(
                errors,
                &join_pointer(pointer, key),
                "is not a recordVersion 1 member",
            );
        }
    }
    if errors.len() == before {
        Some(obj)
    } else {
        None
    }
}

/// Closed `recordVersion: 1` shape & internal consistency check.
pub fn parse_host_item_record(raw: &Value) -> Result<HostItemRecord, Vec<ReportError>> {
    let mut errors = Vec::new();
    let Some(obj) = check_closed_object(raw, "", RECORD_KEYS, &[], &mut errors) else {
        return Err(errors);
    };

    if parse_safe_u64(&obj["recordVersion"], 1) != Some(1) {
        record_fail(&mut errors, "/recordVersion", "must be 1");
    }
    let item_id = match obj["itemId"].as_str() {
        Some(s) => s.to_owned(),
        None => {
            record_fail(&mut errors, "/itemId", "must be a string");
            String::new()
        }
    };
    let presentation = match obj["presentation"]
        .as_str()
        .and_then(parse_presentation)
    {
        Some(p) => p,
        None => {
            record_fail(&mut errors, "/presentation", "must be one of card, report");
            Presentation::Card
        }
    };
    let default_catalog_id = match obj["defaultCatalogId"].as_str() {
        Some(s) => s.to_owned(),
        None => {
            record_fail(&mut errors, "/defaultCatalogId", "must be a string");
            String::new()
        }
    };
    let rev = match parse_safe_u64(&obj["rev"], 1) {
        Some(n) => n,
        None => {
            record_fail(&mut errors, "/rev", "must be an integer >= 1");
            0
        }
    };
    let edits_used = match parse_safe_u64(&obj["editsUsed"], 0) {
        Some(n) => n,
        None => {
            record_fail(&mut errors, "/editsUsed", "must be an integer >= 0");
            0
        }
    };
    let turns_opened = match parse_safe_u64(&obj["turnsOpened"], 0) {
        Some(n) => n,
        None => {
            record_fail(&mut errors, "/turnsOpened", "must be an integer >= 0");
            0
        }
    };
    let model_calls = match parse_safe_u64(&obj["modelCalls"], 0) {
        Some(n) => n,
        None => {
            record_fail(&mut errors, "/modelCalls", "must be an integer >= 0");
            0
        }
    };

    let mut components = Vec::new();
    match obj["components"].as_array() {
        Some(arr) => {
            for (idx, c) in arr.iter().enumerate() {
                if !c.is_object() {
                    record_fail(&mut errors, &join_index("/components", idx), "must be an object");
                } else {
                    components.push(c.clone());
                }
            }
        }
        None => record_fail(&mut errors, "/components", "must be an array"),
    }

    let mut bindings = BTreeMap::new();
    match obj["bindings"].as_object() {
        Some(bmap) => {
            for (name, bval) in bmap {
                let bptr = join_pointer("/bindings", name);
                let Some(bobj) = check_closed_object(bval, &bptr, BINDING_KEYS, &[], &mut errors) else {
                    continue;
                };
                if bobj["bindingName"].as_str() != Some(name.as_str()) {
                    record_fail(&mut errors, &join_pointer(&bptr, "bindingName"), "must equal its key");
                }
                let component_type = match bobj["componentType"].as_str() {
                    Some(s) => s.to_owned(),
                    None => {
                        record_fail(&mut errors, &join_pointer(&bptr, "componentType"), "must be a string");
                        String::new()
                    }
                };
                let catalog_id = match bobj["catalogId"].as_str() {
                    Some(s) => s.to_owned(),
                    None => {
                        record_fail(&mut errors, &join_pointer(&bptr, "catalogId"), "must be a string");
                        String::new()
                    }
                };
                let source_id = match bobj["sourceId"].as_str() {
                    Some(s) => s.to_owned(),
                    None => {
                        record_fail(&mut errors, &join_pointer(&bptr, "sourceId"), "must be a string");
                        String::new()
                    }
                };
                let digest = match bobj["digest"].as_str() {
                    Some(s) => s.to_owned(),
                    None => {
                        record_fail(&mut errors, &join_pointer(&bptr, "digest"), "must be a string");
                        String::new()
                    }
                };
                let status = match bobj["status"].as_str().and_then(parse_block_status) {
                    Some(s) => s,
                    None => {
                        record_fail(
                            &mut errors,
                            &join_pointer(&bptr, "status"),
                            "must be one of ready, partial, empty, degraded, failed",
                        );
                        BlockStatus::Failed
                    }
                };

                let attempts_ptr = join_pointer(&bptr, "attempts");
                let mut parsed_attempts = Vec::new();
                if let Some(a_arr) = bobj["attempts"].as_array() {
                    let mut all_objects = true;
                    for (idx, aval) in a_arr.iter().enumerate() {
                        let aptr = join_index(&attempts_ptr, idx);
                        let Some(aobj) = check_closed_object(
                            aval,
                            &aptr,
                            ATTEMPT_KEYS,
                            ATTEMPT_OPTIONAL_KEYS,
                            &mut errors,
                        ) else {
                            if !aval.is_object() {
                                all_objects = false;
                            }
                            continue;
                        };
                        let aid = match aobj["attemptId"].as_str() {
                            Some(s) => s.to_owned(),
                            None => {
                                record_fail(&mut errors, &join_pointer(&aptr, "attemptId"), "must be a string");
                                String::new()
                            }
                        };
                        let astatus = match aobj["status"].as_str().and_then(parse_block_status) {
                            Some(s) => s,
                            None => {
                                record_fail(
                                    &mut errors,
                                    &join_pointer(&aptr, "status"),
                                    "must be one of ready, partial, empty, degraded, failed",
                                );
                                BlockStatus::Failed
                            }
                        };
                        let mut adigest = None;
                        if let Some(dv) = aobj.get("digest") {
                            match dv.as_str() {
                                Some(s) => adigest = Some(s.to_owned()),
                                None => record_fail(&mut errors, &join_pointer(&aptr, "digest"), "must be a string"),
                            }
                        }
                        let mut afailure = None;
                        if let Some(fv) = aobj.get("failureCode") {
                            match fv.as_str() {
                                Some(s) => afailure = Some(s.to_owned()),
                                None => record_fail(&mut errors, &join_pointer(&aptr, "failureCode"), "must be a string"),
                            }
                        }
                        parsed_attempts.push(BlockAttemptRecord {
                            attempt_id: aid,
                            status: astatus,
                            digest: adigest,
                            failure_code: afailure,
                        });
                    }

                    // Check attempt history invariants when every attempt is an object.
                    if all_objects {
                        if a_arr.is_empty() {
                            record_fail(&mut errors, &attempts_ptr, "must hold at least the initial attempt");
                        } else {
                            let mut last_pinned: Option<(usize, Option<&str>)> = None;
                            for (idx, aval) in a_arr.iter().enumerate() {
                                let aobj = aval.as_object().unwrap();
                                let at = join_index(&attempts_ptr, idx);
                                let expected_id = format!("a{}", idx + 1);
                                if aobj.get("attemptId").and_then(Value::as_str) != Some(expected_id.as_str()) {
                                    record_fail(
                                        &mut errors,
                                        &join_pointer(&at, "attemptId"),
                                        &format!("must be \"{expected_id}\""),
                                    );
                                }
                                let pinned = aobj.contains_key("digest");
                                let has_fc = aobj.contains_key("failureCode");
                                if pinned == has_fc {
                                    record_fail(&mut errors, &at, "must hold exactly one of digest and failureCode");
                                } else if !pinned && aobj.get("status").and_then(Value::as_str) != Some("failed") {
                                    record_fail(
                                        &mut errors,
                                        &join_pointer(&at, "status"),
                                        "must be failed on an attempt with a failureCode",
                                    );
                                }
                                if idx == 0 && !pinned {
                                    record_fail(&mut errors, &join_pointer(&at, "digest"), "is required on the initial attempt");
                                }
                                if pinned {
                                    let dstr = aobj.get("digest").and_then(Value::as_str);
                                    if !dstr.is_some_and(is_snapshot_digest_format) {
                                        record_fail(&mut errors, &join_pointer(&at, "digest"), "must be a snapshotDigest value");
                                    }
                                    last_pinned = Some((idx, dstr));
                                }
                                if idx > 0
                                    && a_arr[idx - 1]
                                        .as_object()
                                        .and_then(|p| p.get("status"))
                                        .and_then(Value::as_str)
                                        == Some("ready")
                                {
                                    record_fail(&mut errors, &at, "must not follow a ready attempt");
                                }
                            }
                            let last_idx = a_arr.len() - 1;
                            if a_arr[last_idx].as_object().and_then(|l| l.get("status"))
                                != bobj.get("status")
                            {
                                record_fail(
                                    &mut errors,
                                    &join_pointer(&join_index(&attempts_ptr, last_idx), "status"),
                                    "must equal the binding status",
                                );
                            }
                            if let Some((p_idx, p_digest)) = last_pinned
                                && p_digest != bobj.get("digest").and_then(Value::as_str)
                            {
                                record_fail(
                                    &mut errors,
                                    &join_pointer(&join_index(&attempts_ptr, p_idx), "digest"),
                                    "must equal the binding digest",
                                );
                            }
                            if bobj.get("status").and_then(Value::as_str) != Some("ready")
                                && bobj
                                    .get("evidence")
                                    .and_then(Value::as_array)
                                    .is_some_and(|e| !e.is_empty())
                            {
                                record_fail(
                                    &mut errors,
                                    &join_pointer(&bptr, "evidence"),
                                    "must be empty unless the binding is ready",
                                );
                            }
                        }
                    }
                } else {
                    record_fail(&mut errors, &attempts_ptr, "must be an array");
                }

                let evidence = match validate_evidence_rows(&bobj["evidence"], &join_pointer(&bptr, "evidence")) {
                    Ok(rows) => rows,
                    Err((eptr, prob)) => {
                        record_fail(&mut errors, &eptr, &prob);
                        Vec::new()
                    }
                };

                bindings.insert(
                    name.clone(),
                    ReportBindingRecord {
                        binding_name: name.clone(),
                        component_type,
                        catalog_id,
                        source_id,
                        snapshot_root: bobj["snapshotRoot"].clone(),
                        digest,
                        status,
                        attempts: parsed_attempts,
                        evidence,
                    },
                );
            }
        }
        None => record_fail(&mut errors, "/bindings", "must be an object"),
    }

    let mut host_bound_by_component_id = BTreeMap::new();
    match obj["hostBoundByComponentId"].as_object() {
        Some(hmap) => {
            for (cid, ival) in hmap {
                let iptr = join_pointer("/hostBoundByComponentId", cid);
                let Some(iobj) = check_closed_object(ival, &iptr, IDENTITY_KEYS, &[], &mut errors) else {
                    continue;
                };
                let component = match iobj["component"].as_str() {
                    Some(s) => s.to_owned(),
                    None => {
                        record_fail(&mut errors, &join_pointer(&iptr, "component"), "must be a string");
                        String::new()
                    }
                };
                let catalog_id = match iobj["catalogId"].as_str() {
                    Some(s) => s.to_owned(),
                    None => {
                        record_fail(&mut errors, &join_pointer(&iptr, "catalogId"), "must be a string");
                        String::new()
                    }
                };
                let binding_name = match iobj["bindingName"].as_str() {
                    Some(s) => s.to_owned(),
                    None => {
                        record_fail(&mut errors, &join_pointer(&iptr, "bindingName"), "must be a string");
                        String::new()
                    }
                };
                host_bound_by_component_id.insert(
                    cid.clone(),
                    HostBoundIdentity {
                        component,
                        catalog_id,
                        binding_name,
                    },
                );
            }
        }
        None => record_fail(&mut errors, "/hostBoundByComponentId", "must be an object"),
    }

    let mut retired_host_bound_ids = Vec::new();
    match obj["retiredHostBoundIds"].as_array() {
        Some(arr) => {
            let mut all_strings = true;
            for (idx, item) in arr.iter().enumerate() {
                match item.as_str() {
                    Some(s) => retired_host_bound_ids.push(s.to_owned()),
                    None => {
                        all_strings = false;
                        record_fail(
                            &mut errors,
                            &join_index("/retiredHostBoundIds", idx),
                            "must be a string",
                        );
                    }
                }
            }
            if all_strings {
                for idx in 1..retired_host_bound_ids.len() {
                    if cmp_utf16(&retired_host_bound_ids[idx - 1], &retired_host_bound_ids[idx])
                        != std::cmp::Ordering::Less
                    {
                        record_fail(
                            &mut errors,
                            &join_index("/retiredHostBoundIds", idx),
                            "must be sorted ascending without duplicates",
                        );
                    }
                }
            }
        }
        None => record_fail(&mut errors, "/retiredHostBoundIds", "must be an array"),
    }

    let mut status_by_component_id = BTreeMap::new();
    match obj["statusByComponentId"].as_object() {
        Some(smap) => {
            for (cid, sval) in smap {
                match sval.as_str().and_then(parse_block_status) {
                    Some(st) => {
                        status_by_component_id.insert(cid.clone(), st);
                    }
                    None => record_fail(
                        &mut errors,
                        &join_pointer("/statusByComponentId", cid),
                        "must be one of ready, partial, empty, degraded, failed",
                    ),
                }
            }
        }
        None => record_fail(&mut errors, "/statusByComponentId", "must be an object"),
    }

    if !obj["uiInitial"].is_object() {
        record_fail(&mut errors, "/uiInitial", "must be an object");
    }

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(HostItemRecord {
        record_version: 1,
        item_id,
        presentation,
        default_catalog_id,
        rev,
        edits_used,
        turns_opened,
        model_calls,
        components,
        bindings,
        host_bound_by_component_id,
        retired_host_bound_ids,
        status_by_component_id,
        ui_initial: obj["uiInitial"].clone(),
    })
}

fn get_json_pointer_value<'a>(root: &'a Value, pointer: &str) -> Option<&'a Value> {
    if pointer.is_empty() {
        return Some(root);
    }
    let rest = pointer.strip_prefix('/')?;
    let mut current = root;
    for raw_seg in rest.split('/') {
        let seg = unescape_pointer_token(raw_seg).ok()?;
        match current {
            Value::Array(arr) => {
                if seg.is_empty() || (seg.len() > 1 && seg.starts_with('0')) {
                    return None;
                }
                let idx: usize = seg.parse().ok()?;
                current = arr.get(idx)?;
            }
            Value::Object(map) => {
                current = map.get(&seg)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

#[derive(Debug, Clone)]
pub struct HostItemConfig {
    pub item_id: String,
    pub default_catalog_id: String,
    pub standard_catalog_id: String,
    pub catalogs: BTreeMap<String, RegisteredCatalog>,
    pub policy: PresentationPolicy,
    pub profile_enabled: bool,
    pub catalog_policy: Option<CatalogPolicy>,
    pub trusted_sources: Option<BTreeSet<String>>,
    pub validation_config: ValidationConfig,
}

#[derive(Debug, Clone)]
pub struct RetryBeginInfo {
    pub component_id: String,
    pub component: String,
    pub catalog_id: String,
    pub binding_name: String,
    pub attempt_id: String,
    pub original_identity: HostBoundIdentity,
}

#[derive(Debug, Clone)]
pub struct RetryCommitOutcome {
    pub result: RetryResult,
}

/// Authoritative in-memory Host item state machine.
#[derive(Debug, Clone)]
pub struct HostSurfaceItem {
    config: HostItemConfig,
    rev: u64,
    edits_used: u64,
    turns_opened: u64,
    model_calls: u64,
    components: Vec<ComponentInstance>,
    bindings: BTreeMap<String, ReportBindingRecord>,
    host_bound_by_component_id: BTreeMap<String, HostBoundIdentity>,
    retired_host_bound_ids: BTreeSet<String>,
    status_by_component_id: BTreeMap<String, BlockStatus>,
    ui_initial: Value,
}

impl HostSurfaceItem {
    #[must_use]
    pub fn config(&self) -> &HostItemConfig {
        &self.config
    }

    #[must_use]
    pub fn rev(&self) -> u64 {
        self.rev
    }

    #[must_use]
    pub fn edits_used(&self) -> u64 {
        self.edits_used
    }

    #[must_use]
    pub fn prior_state(&self) -> PriorReportSurfaceState {
        PriorReportSurfaceState {
            components: self.components.clone(),
            bindings: self.bindings.clone(),
            host_bound_identities: self.host_bound_by_component_id.clone(),
            retired_host_bound_ids: self.retired_host_bound_ids.clone(),
        }
    }

    /// Creates a new `HostSurfaceItem` (rev = 1) after full 7-stage admission.
    pub fn create(
        config: HostItemConfig,
        submission: &Value,
        ui_initial: Option<&Value>,
        turn_quota: Option<&mut TurnQuotaTracker>,
        hooks: &mut ReportAdmitHooks<'_>,
    ) -> Result<Self, Vec<ReportError>> {
        let ui_val = ui_initial.cloned().unwrap_or_else(|| json!({}));
        if let Err((ptr, prob)) = check_persisted_depth(&ui_val, "/uiInitial") {
            let disp = if ptr.is_empty() { "/" } else { &ptr };
            return Err(vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                ptr.clone(),
                format!("{disp} {prob}"),
            )]);
        }
        if !ui_val.is_object() {
            return Err(vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/uiInitial",
                "/uiInitial must be an object",
            )]);
        }
        if let Some(comps) = submission
            .as_object()
            .and_then(|o| o.get("components"))
            .and_then(Value::as_array)
        {
            for (idx, c) in comps.iter().enumerate() {
                if let Err((ptr, prob)) = check_persisted_depth(c, &join_index("/components", idx)) {
                    let disp = if ptr.is_empty() { "/" } else { &ptr };
                    return Err(vec![ReportError::new(
                        ReportErrorCode::SchemaInvalid,
                        ptr.clone(),
                        format!("{disp} {prob}"),
                    )]);
                }
            }
        }

        let admitted = admit_report_submission(
            submission,
            &ReportAdmitOptions {
                default_catalog_id: &config.default_catalog_id,
                catalogs: &config.catalogs,
                policy: &config.policy,
                profile_enabled: config.profile_enabled,
                catalog_policy: config.catalog_policy.as_ref(),
                trusted_sources: config.trusted_sources.as_ref(),
                prior: None,
                validation_config: config.validation_config,
                turn_quota: turn_quota.as_deref(),
                quota_mode: QuotaMode::Create,
            },
            hooks,
        )?;

        if admitted.components.is_empty() {
            return Err(vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/components",
                "Admission kept no component; an item needs at least one recognized component",
            )]);
        }

        let presentation = config.policy.presentation;
        let item = Self {
            config,
            rev: 1,
            edits_used: 0,
            turns_opened: 1,
            model_calls: 1,
            components: admitted.components,
            bindings: admitted.bindings,
            host_bound_by_component_id: admitted.host_bound_by_component_id,
            retired_host_bound_ids: BTreeSet::new(),
            status_by_component_id: admitted.status_by_component_id,
            ui_initial: ui_val,
        };

        if let Some(tq) = turn_quota {
            tq.record_create(presentation, admitted.new_binding_count);
        }

        Ok(item)
    }

    /// Rebuilds an item from a `record()` (fail-closed, zero resolver calls, zero Turn quota).
    pub fn restore(
        config: HostItemConfig,
        record: &Value,
        hooks: &mut ReportAdmitHooks<'_>,
    ) -> Result<Self, Vec<ReportError>> {
        let rec = parse_host_item_record(record)?;
        if let Err((ptr, prob)) = check_persisted_depth(&rec.ui_initial, "/uiInitial") {
            let disp = if ptr.is_empty() { "/" } else { &ptr };
            return Err(vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                ptr.clone(),
                format!("{disp} {prob}"),
            )]);
        }
        for (idx, c) in rec.components.iter().enumerate() {
            if let Err((ptr, prob)) = check_persisted_depth(c, &join_index("/components", idx)) {
                let disp = if ptr.is_empty() { "/" } else { &ptr };
                return Err(vec![ReportError::new(
                    ReportErrorCode::SchemaInvalid,
                    ptr.clone(),
                    format!("{disp} {prob}"),
                )]);
            }
        }

        let mut config_errors = Vec::new();
        if rec.item_id != config.item_id {
            config_errors.push(ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/itemId",
                format!(
                    "Recorded itemId \"{}\" does not match the item config (\"{}\")",
                    rec.item_id, config.item_id
                ),
            ));
        }
        if rec.presentation != config.policy.presentation {
            config_errors.push(ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/presentation",
                format!(
                    "Recorded presentation \"{}\" does not match the item config (\"{}\")",
                    rec.presentation.as_str(),
                    config.policy.presentation.as_str()
                ),
            ));
        }
        if rec.default_catalog_id != config.default_catalog_id {
            config_errors.push(ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/defaultCatalogId",
                format!(
                    "Recorded defaultCatalogId \"{}\" does not match the item config (\"{}\")",
                    rec.default_catalog_id, config.default_catalog_id
                ),
            ));
        }
        if !config_errors.is_empty() {
            return Err(config_errors);
        }

        let mut catalog_errors = Vec::new();
        for (idx, c) in rec.components.iter().enumerate() {
            let comp = c.as_object().unwrap();
            let ptr = join_index("/components", idx);
            if let Err(err) =
                lookup_component_catalog(comp, &ptr, &config.catalogs, &config.default_catalog_id)
            {
                catalog_errors.push(err.into());
            }
        }
        if !catalog_errors.is_empty() {
            return Err(catalog_errors);
        }

        let owner_by_binding: BTreeMap<&str, &HostBoundIdentity> = rec
            .host_bound_by_component_id
            .values()
            .map(|ident| (ident.binding_name.as_str(), ident))
            .collect();
        let mut binding_errors = Vec::new();
        let mut recorded_bindings = BTreeMap::new();
        for (name, binding) in &rec.bindings {
            let bptr = join_pointer("/bindings", name);
            if let Err((ptr, prob)) =
                check_persisted_depth(&binding.snapshot_root, &join_pointer(&bptr, "snapshotRoot"))
            {
                let disp = if ptr.is_empty() { "/" } else { &ptr };
                binding_errors.push(ReportError::new(
                    ReportErrorCode::SnapshotInvalid,
                    ptr.clone(),
                    format!("{disp} {prob}"),
                ));
                continue;
            }
            if binding.digest != snapshot_digest(&binding.snapshot_root) {
                binding_errors.push(ReportError::new(
                    ReportErrorCode::SnapshotInvalid,
                    join_pointer(&bptr, "digest"),
                    format!("Binding \"{name}\" digest does not match its recorded snapshotRoot"),
                ));
                continue;
            }
            if let Some(owner) = owner_by_binding.get(name.as_str())
                && (owner.component != binding.component_type
                    || owner.catalog_id != binding.catalog_id)
            {
                let field = if owner.component != binding.component_type {
                    "componentType"
                } else {
                    "catalogId"
                };
                binding_errors.push(ReportError::new(
                    ReportErrorCode::SchemaInvalid,
                    join_pointer(&bptr, field),
                    format!(
                        "Binding \"{name}\" type {}#{} differs from its owner {}#{}",
                        binding.catalog_id, binding.component_type, owner.catalog_id, owner.component
                    ),
                ));
                continue;
            }
            if !config
                .trusted_sources
                .as_ref()
                .is_some_and(|s| s.contains(&binding.source_id))
            {
                binding_errors.push(ReportError::new(
                    ReportErrorCode::SourceUntrusted,
                    join_pointer(&bptr, "sourceId"),
                    format!(
                        "Source \"{}\" is not in the application's trust policy",
                        binding.source_id
                    ),
                ));
                continue;
            }
            let key = snapshot_validator_key(&binding.catalog_id, &binding.component_type);
            let has_adapter =
                hooks.has_adapter.is_none_or(|f| f(&key)) && hooks.validate_snapshot.is_some();
            if !has_adapter {
                binding_errors.push(ReportError::new(
                    ReportErrorCode::SnapshotInvalid,
                    &bptr,
                    format!("No domain adapter registered for {key}"),
                ));
                continue;
            }
            let valid = hooks.validate_snapshot.as_deref_mut().unwrap()(&key, &binding.snapshot_root);
            if let crate::host_binding::SnapshotValidationResult::Err { error } = valid {
                binding_errors.push(ReportError::new(
                    ReportErrorCode::SnapshotInvalid,
                    join_pointer(&bptr, "snapshotRoot"),
                    error.unwrap_or_else(|| {
                        format!("Recorded snapshot failed closed validation for {key}")
                    }),
                ));
                continue;
            }
            recorded_bindings.insert(name.clone(), binding.clone());
        }
        if !binding_errors.is_empty() {
            return Err(binding_errors);
        }

        let prior = PriorReportSurfaceState {
            components: rec
                .components
                .iter()
                .filter_map(|v| v.as_object().cloned())
                .collect(),
            bindings: recorded_bindings.clone(),
            host_bound_identities: rec.host_bound_by_component_id.clone(),
            retired_host_bound_ids: rec.retired_host_bound_ids.iter().cloned().collect(),
        };

        let readmit_sub = json!({
            "components": rec.components,
            "bindings": {},
        });

        let saved_resolver = hooks.resolver.take();
        let admit_res = admit_report_submission(
            &readmit_sub,
            &ReportAdmitOptions {
                default_catalog_id: &config.default_catalog_id,
                catalogs: &config.catalogs,
                policy: &config.policy,
                profile_enabled: config.profile_enabled,
                catalog_policy: config.catalog_policy.as_ref(),
                trusted_sources: config.trusted_sources.as_ref(),
                prior: Some(&prior),
                validation_config: config.validation_config,
                turn_quota: None,
                quota_mode: QuotaMode::Create,
            },
            hooks,
        );
        hooks.resolver = saved_resolver;
        let admitted = admit_res?;

        let admitted_ids: BTreeSet<&str> = admitted
            .components
            .iter()
            .filter_map(|c| component_id(c))
            .collect();
        for (idx, c) in rec.components.iter().enumerate() {
            let cid = c.as_object().and_then(|o| o.get("id")).and_then(Value::as_str);
            if !cid.is_some_and(|id| admitted_ids.contains(id)) {
                return Err(vec![ReportError::new(
                    ReportErrorCode::SchemaInvalid,
                    join_index("/components", idx),
                    "Recorded component is not admitted under the current config",
                )]);
            }
        }

        if admitted.host_bound_by_component_id != rec.host_bound_by_component_id {
            return Err(vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/hostBoundByComponentId",
                "Recorded Host-bound identities do not match the admitted components",
            )]);
        }
        if admitted.bindings.len() != recorded_bindings.len() {
            return Err(vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/bindings",
                "Record holds bindings that no Host-bound component references",
            )]);
        }
        if admitted.status_by_component_id != rec.status_by_component_id {
            return Err(vec![ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/statusByComponentId",
                "Recorded block statuses do not match the recorded binding statuses",
            )]);
        }

        Ok(Self {
            config,
            rev: rec.rev,
            edits_used: rec.edits_used,
            turns_opened: rec.turns_opened,
            model_calls: rec.model_calls,
            components: admitted.components,
            bindings: admitted.bindings,
            host_bound_by_component_id: admitted.host_bound_by_component_id,
            retired_host_bound_ids: rec.retired_host_bound_ids.into_iter().collect(),
            status_by_component_id: admitted.status_by_component_id,
            ui_initial: rec.ui_initial,
        })
    }

    /// Exports the JSON-serializable `HostItemRecord` v1 snapshot.
    #[must_use]
    pub fn record(&self) -> HostItemRecord {
        let mut retired: Vec<String> = self.retired_host_bound_ids.iter().cloned().collect();
        retired.sort_by(|a, b| cmp_utf16(a, b));
        HostItemRecord {
            record_version: 1,
            item_id: self.config.item_id.clone(),
            presentation: self.config.policy.presentation,
            default_catalog_id: self.config.default_catalog_id.clone(),
            rev: self.rev,
            edits_used: self.edits_used,
            turns_opened: self.turns_opened,
            model_calls: self.model_calls,
            components: self
                .components
                .iter()
                .cloned()
                .map(Value::Object)
                .collect(),
            bindings: self.bindings.clone(),
            host_bound_by_component_id: self.host_bound_by_component_id.clone(),
            retired_host_bound_ids: retired,
            status_by_component_id: self.status_by_component_id.clone(),
            ui_initial: self.ui_initial.clone(),
        }
    }

    /// Pure pre-check before running an edit's admission callbacks.
    pub fn precheck_edit(
        &self,
        base_rev: u64,
        submission: &Value,
        ui_initial: Option<&Value>,
        turn_quota: Option<&TurnQuotaTracker>,
    ) -> Result<Value, EditResult> {
        if base_rev != self.rev {
            return Err(EditResult::Err {
                ok: false,
                code: ReportErrorCode::StaleBaseRev,
                current_rev: self.rev,
                errors: vec![ReportError::new(
                    ReportErrorCode::StaleBaseRev,
                    "/baseRev",
                    format!("Stale baseRev {base_rev}; current rev is {}", self.rev),
                )],
            });
        }
        let limits = &self.config.policy.limits;
        if let Some(max_edits) = limits.max_edits_per_item
            && (self.edits_used as usize) >= max_edits
        {
            return Err(EditResult::Err {
                ok: false,
                code: ReportErrorCode::QuotaExceeded,
                current_rev: self.rev,
                errors: vec![ReportError::new(
                    ReportErrorCode::QuotaExceeded,
                    "",
                    format!("Item edit quota ({max_edits}) exhausted"),
                )],
            });
        }
        if let Some(max_revs) = limits.max_revs_per_item
            && (self.rev as usize) >= max_revs
        {
            return Err(EditResult::Err {
                ok: false,
                code: ReportErrorCode::QuotaExceeded,
                current_rev: self.rev,
                errors: vec![ReportError::new(
                    ReportErrorCode::QuotaExceeded,
                    "",
                    format!("Item revision quota ({max_revs}) exhausted"),
                )],
            });
        }
        if let Some(tq) = turn_quota
            && let Some(err) = tq.check_edit(&self.config.policy, 0)
        {
            let rerr: ReportError = err.into();
            return Err(EditResult::Err {
                ok: false,
                code: rerr.code,
                current_rev: self.rev,
                errors: vec![rerr],
            });
        }
        if let Some(comps) = submission
            .as_object()
            .and_then(|o| o.get("components"))
            .and_then(Value::as_array)
        {
            for (idx, c) in comps.iter().enumerate() {
                if let Err((ptr, prob)) = check_persisted_depth(c, &join_index("/components", idx)) {
                    let disp = if ptr.is_empty() { "/" } else { &ptr };
                    let err = ReportError::new(
                        ReportErrorCode::SchemaInvalid,
                        ptr.clone(),
                        format!("{disp} {prob}"),
                    );
                    return Err(EditResult::Err {
                        ok: false,
                        code: err.code,
                        current_rev: self.rev,
                        errors: vec![err],
                    });
                }
            }
        }
        let ui_val = ui_initial.cloned().unwrap_or_else(|| json!({}));
        if let Err((ptr, prob)) = check_persisted_depth(&ui_val, "/uiInitial") {
            let disp = if ptr.is_empty() { "/" } else { &ptr };
            let err = ReportError::new(
                ReportErrorCode::SchemaInvalid,
                ptr.clone(),
                format!("{disp} {prob}"),
            );
            return Err(EditResult::Err {
                ok: false,
                code: err.code,
                current_rev: self.rev,
                errors: vec![err],
            });
        }
        if !ui_val.is_object() {
            let err = ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/uiInitial",
                "/uiInitial must be an object",
            );
            return Err(EditResult::Err {
                ok: false,
                code: err.code,
                current_rev: self.rev,
                errors: vec![err],
            });
        }
        Ok(ui_val)
    }

    /// Commits a validated edit admission result onto `self`.
    pub fn commit_admitted_edit(
        &mut self,
        admitted: ReportAdmitSuccess,
        ui_initial: Value,
        turn_quota: Option<&mut TurnQuotaTracker>,
    ) -> EditResult {
        if admitted.components.is_empty() {
            let err = ReportError::new(
                ReportErrorCode::SchemaInvalid,
                "/components",
                "Admission kept no component; an item needs at least one recognized component",
            );
            return EditResult::Err {
                ok: false,
                code: err.code,
                current_rev: self.rev,
                errors: vec![err],
            };
        }

        for prev_id in self.host_bound_by_component_id.keys() {
            if !admitted.host_bound_by_component_id.contains_key(prev_id) {
                self.retired_host_bound_ids.insert(prev_id.clone());
            }
        }

        self.components = admitted.components;
        self.bindings = admitted.bindings;
        self.host_bound_by_component_id = admitted.host_bound_by_component_id;
        self.status_by_component_id = admitted.status_by_component_id;
        self.ui_initial = ui_initial;
        self.rev += 1;
        self.edits_used += 1;

        if let Some(tq) = turn_quota {
            tq.record_edit(self.config.policy.presentation, admitted.new_binding_count);
        }

        EditResult::Ok {
            ok: true,
            rev: self.rev,
            edits_used: self.edits_used,
        }
    }

    /// Synchronous native Rust edit method.
    pub fn edit(
        &mut self,
        base_rev: u64,
        submission: &Value,
        ui_initial: Option<&Value>,
        turn_quota: Option<&mut TurnQuotaTracker>,
        hooks: &mut ReportAdmitHooks<'_>,
    ) -> EditResult {
        let ui_val = match self.precheck_edit(base_rev, submission, ui_initial, turn_quota.as_deref()) {
            Ok(v) => v,
            Err(res) => return res,
        };
        let prior = self.prior_state();
        let admitted = admit_report_submission(
            submission,
            &ReportAdmitOptions {
                default_catalog_id: &self.config.default_catalog_id,
                catalogs: &self.config.catalogs,
                policy: &self.config.policy,
                profile_enabled: self.config.profile_enabled,
                catalog_policy: self.config.catalog_policy.as_ref(),
                trusted_sources: self.config.trusted_sources.as_ref(),
                prior: Some(&prior),
                validation_config: self.config.validation_config,
                turn_quota: turn_quota.as_deref(),
                quota_mode: QuotaMode::Edit,
            },
            hooks,
        );
        match admitted {
            Ok(ok) => self.commit_admitted_edit(ok, ui_val, turn_quota),
            Err(errors) => EditResult::Err {
                ok: false,
                code: errors[0].code,
                current_rev: self.rev,
                errors,
            },
        }
    }

    /// Pure pre-check answering whether a block is eligible for retry.
    #[must_use]
    pub fn can_retry_block(&self, component_id: &str) -> Option<RetryErrorCode> {
        let identity = self.host_bound_by_component_id.get(component_id)?;
        let binding = self.bindings.get(&identity.binding_name)?;
        if let Some(max_attempts) = self.config.policy.limits.max_attempts_per_block
            && binding.attempts.len() >= max_attempts
        {
            return Some(RetryErrorCode::AttemptLimit);
        }
        if binding.status == BlockStatus::Ready {
            return Some(RetryErrorCode::BlockReady);
        }
        None
    }

    /// Variant that explicitly returns `Some(UnknownBlock)` when the block does not exist.
    #[must_use]
    pub fn check_can_retry_block(&self, component_id: &str) -> Option<RetryErrorCode> {
        let Some(identity) = self.host_bound_by_component_id.get(component_id) else {
            return Some(RetryErrorCode::UnknownBlock);
        };
        let Some(binding) = self.bindings.get(&identity.binding_name) else {
            return Some(RetryErrorCode::UnknownBlock);
        };
        if let Some(max_attempts) = self.config.policy.limits.max_attempts_per_block
            && binding.attempts.len() >= max_attempts
        {
            return Some(RetryErrorCode::AttemptLimit);
        }
        if binding.status == BlockStatus::Ready {
            return Some(RetryErrorCode::BlockReady);
        }
        None
    }

    #[must_use]
    pub fn retry_failure(&self, code: RetryErrorCode, component_id: &str) -> RetryResult {
        let max_attempts = self.config.policy.limits.max_attempts_per_block;
        let message = match code {
            RetryErrorCode::UnknownBlock => format!(
                "No Host-bound block \"{component_id}\" exists on item \"{}\"",
                self.config.item_id
            ),
            RetryErrorCode::AttemptLimit => format!(
                "Block \"{component_id}\" reached attempt limit ({})",
                max_attempts.map_or_else(|| "undefined".to_owned(), |n| n.to_string())
            ),
            RetryErrorCode::BlockReady => {
                format!("Block \"{component_id}\" is already ready and does not need retry")
            }
            other => format!(
                "Retry rejected ({}) for block \"{component_id}\"",
                other.as_str()
            ),
        };
        RetryResult::Err {
            ok: false,
            code: code.as_str().to_owned(),
            current_rev: self.rev,
            message,
        }
    }

    /// Phase 1 of retry: validates eligibility and captures the block identity & attempt id.
    pub fn begin_retry(&self, component_id: &str) -> Result<RetryBeginInfo, RetryResult> {
        if let Some(code) = self.check_can_retry_block(component_id) {
            return Err(self.retry_failure(code, component_id));
        }
        let ident = &self.host_bound_by_component_id[component_id];
        let binding = &self.bindings[&ident.binding_name];
        Ok(RetryBeginInfo {
            component_id: component_id.to_owned(),
            component: ident.component.clone(),
            catalog_id: ident.catalog_id.clone(),
            binding_name: ident.binding_name.clone(),
            attempt_id: format!("a{}", binding.attempts.len() + 1),
            original_identity: ident.clone(),
        })
    }

    /// Prepares the candidate updated binding after `rerun` resolves (without holding `&mut self`
    /// across app callbacks, enabling JS reentrancy detection via `resumed_rev`).
    pub fn prepare_retry_candidate(
        &self,
        begin: &RetryBeginInfo,
        rerun_result: &RerunResult,
        hooks: &mut ReportAdmitHooks<'_>,
    ) -> Result<ReportBindingRecord, RetryResult> {
        let Some(live_ident) = self.host_bound_by_component_id.get(&begin.component_id) else {
            return Err(RetryResult::Err {
                ok: false,
                code: "block_replaced".to_owned(),
                current_rev: self.rev,
                message: format!(
                    "Block \"{}\" was deleted or replaced while retry {} was in flight; result discarded",
                    begin.component_id, begin.attempt_id
                ),
            });
        };
        if live_ident != &begin.original_identity {
            return Err(RetryResult::Err {
                ok: false,
                code: "block_replaced".to_owned(),
                current_rev: self.rev,
                message: format!(
                    "Block \"{}\" was deleted or replaced while retry {} was in flight; result discarded",
                    begin.component_id, begin.attempt_id
                ),
            });
        }
        let Some(live_binding) = self.bindings.get(&live_ident.binding_name) else {
            return Err(RetryResult::Err {
                ok: false,
                code: "block_replaced".to_owned(),
                current_rev: self.rev,
                message: format!(
                    "Binding \"{}\" disappeared while retry {} was in flight",
                    live_ident.binding_name, begin.attempt_id
                ),
            });
        };
        if let Some(max_attempts) = self.config.policy.limits.max_attempts_per_block
            && live_binding.attempts.len() >= max_attempts
        {
            return Err(self.retry_failure(RetryErrorCode::AttemptLimit, &begin.component_id));
        }
        if live_binding.status == BlockStatus::Ready {
            return Err(self.retry_failure(RetryErrorCode::BlockReady, &begin.component_id));
        }

        match rerun_result {
            RerunResult::Unavailable { reason } => Err(RetryResult::Err {
                ok: false,
                code: "binding_unavailable".to_owned(),
                current_rev: self.rev,
                message: reason.clone().unwrap_or_else(|| {
                    format!(
                        "Block \"{}\" binding \"{}\" cannot be fetched again",
                        begin.component_id, live_ident.binding_name
                    )
                }),
            }),
            RerunResult::Failed { failure_code } => {
                let mut attempts = live_binding.attempts.clone();
                attempts.push(BlockAttemptRecord {
                    attempt_id: begin.attempt_id.clone(),
                    status: BlockStatus::Failed,
                    digest: None,
                    failure_code: Some(failure_code.clone()),
                });
                Ok(ReportBindingRecord {
                    status: BlockStatus::Failed,
                    evidence: Vec::new(),
                    attempts,
                    ..live_binding.clone()
                })
            }
            RerunResult::Snapshot {
                snapshot_root,
                source_id,
            } => {
                if !self
                    .config
                    .trusted_sources
                    .as_ref()
                    .is_some_and(|s| s.contains(source_id))
                {
                    return Err(RetryResult::Err {
                        ok: false,
                        code: "source_untrusted".to_owned(),
                        current_rev: self.rev,
                        message: format!("Retry source \"{source_id}\" is not trusted"),
                    });
                }
                let key = snapshot_validator_key(&live_ident.catalog_id, &live_ident.component);
                let has_adapter = hooks.has_adapter.is_none_or(|f| f(&key))
                    && hooks.validate_snapshot.is_some()
                    && hooks.derive_status.is_some()
                    && hooks.extract_evidence.is_some();
                if !has_adapter {
                    return Err(RetryResult::Err {
                        ok: false,
                        code: "snapshot_invalid".to_owned(),
                        current_rev: self.rev,
                        message: format!("No snapshot validator registered for {key}"),
                    });
                }

                let validate_fn = hooks.validate_snapshot.as_deref_mut().unwrap();
                let admitted = match hooks.project_snapshot.as_deref_mut() {
                    Some(proj_fn) => admit_snapshot_value(
                        |v| validate_fn(&key, v),
                        snapshot_root,
                        Some(|v: &Value| proj_fn(v)),
                    ),
                    None => admit_snapshot_value(
                        |v| validate_fn(&key, v),
                        snapshot_root,
                        None::<fn(&Value) -> SnapshotProjectionResult>,
                    ),
                };
                let snapshot = match admitted {
                    Ok(v) => v,
                    Err(err) => {
                        return Err(RetryResult::Err {
                            ok: false,
                            code: "snapshot_invalid".to_owned(),
                            current_rev: self.rev,
                            message: err.unwrap_or_else(|| {
                                "Retry snapshot failed closed validation".to_owned()
                            }),
                        });
                    }
                };
                if let Err((ptr, prob)) = check_persisted_depth(&snapshot, "") {
                    let disp = if ptr.is_empty() { "/" } else { &ptr };
                    return Err(RetryResult::Err {
                        ok: false,
                        code: "snapshot_invalid".to_owned(),
                        current_rev: self.rev,
                        message: format!("Snapshot {disp} {prob}"),
                    });
                }

                let next_status = hooks.derive_status.as_deref_mut().unwrap()(
                    &key,
                    &snapshot,
                    &begin.component_id,
                    &live_ident.binding_name,
                );
                let next_digest = snapshot_digest(&snapshot);
                let rows = if next_status == BlockStatus::Ready {
                    hooks.extract_evidence.as_deref_mut().unwrap()(&key, &snapshot)
                } else {
                    Vec::new()
                };
                let next_evidence = match hooks.project_evidence.as_deref_mut() {
                    Some(proj) => match proj(&rows) {
                        crate::report::EvidenceProjectionResult::Ok { value } => value,
                        crate::report::EvidenceProjectionResult::Err { error } => {
                            return Err(RetryResult::Err {
                                ok: false,
                                code: "snapshot_invalid".to_owned(),
                                current_rev: self.rev,
                                message: format!("Retry evidence at {error}"),
                            });
                        }
                    },
                    None => rows,
                };

                let mut attempts = live_binding.attempts.clone();
                attempts.push(BlockAttemptRecord {
                    attempt_id: begin.attempt_id.clone(),
                    status: next_status,
                    digest: Some(next_digest.clone()),
                    failure_code: None,
                });
                Ok(ReportBindingRecord {
                    source_id: source_id.clone(),
                    snapshot_root: snapshot,
                    digest: next_digest,
                    status: next_status,
                    evidence: next_evidence,
                    attempts,
                    ..live_binding.clone()
                })
            }
        }
    }

    /// Re-admits a retry candidate binding against committed state (no resolver, no quota).
    pub fn validate_retry_candidate(
        &self,
        candidate: &ReportBindingRecord,
        hooks: &mut ReportAdmitHooks<'_>,
    ) -> Result<(), ReportError> {
        let mut bindings = self.bindings.clone();
        bindings.insert(candidate.binding_name.clone(), candidate.clone());
        let prior = PriorReportSurfaceState {
            components: self.components.clone(),
            bindings,
            host_bound_identities: self.host_bound_by_component_id.clone(),
            retired_host_bound_ids: self.retired_host_bound_ids.clone(),
        };
        let sub = json!({
            "components": self.components.iter().cloned().map(Value::Object).collect::<Vec<_>>(),
            "bindings": {},
        });
        let saved_resolver = hooks.resolver.take();
        let res = admit_report_submission(
            &sub,
            &ReportAdmitOptions {
                default_catalog_id: &self.config.default_catalog_id,
                catalogs: &self.config.catalogs,
                policy: &self.config.policy,
                profile_enabled: self.config.profile_enabled,
                catalog_policy: self.config.catalog_policy.as_ref(),
                trusted_sources: self.config.trusted_sources.as_ref(),
                prior: Some(&prior),
                validation_config: self.config.validation_config,
                turn_quota: None,
                quota_mode: QuotaMode::Create,
            },
            hooks,
        );
        hooks.resolver = saved_resolver;
        res.map(|_| ()).map_err(|mut errs| errs.remove(0))
    }

    /// Commits an already-validated retry candidate onto `self` (checking `resumed_rev` staleness).
    pub fn commit_retry_candidate(
        &mut self,
        component_id: &str,
        attempt_id: &str,
        candidate: ReportBindingRecord,
        resumed_rev: u64,
    ) -> RetryResult {
        if self.rev != resumed_rev {
            return RetryResult::Err {
                ok: false,
                code: "block_replaced".to_owned(),
                current_rev: self.rev,
                message: format!(
                    "Retry {} discarded: an edit committed rev {} after the rerun resumed at rev {resumed_rev}",
                    candidate.binding_name, self.rev
                ),
            };
        }
        let status = candidate.status;
        self.bindings
            .insert(candidate.binding_name.clone(), candidate);
        self.status_by_component_id
            .insert(component_id.to_owned(), status);
        self.rev += 1;
        RetryResult::Ok {
            ok: true,
            rev: self.rev,
            attempt_id: attempt_id.to_owned(),
            status,
        }
    }

    /// Projects the current committed revision for a renderer's declared `supported_catalog_ids`.
    #[must_use]
    pub fn read_for_renderer(
        &self,
        supported_catalog_ids: &BTreeSet<String>,
    ) -> RendererReadEnvelope {
        let roles = resolve_report_role_sets(self.config.policy.report_roles.as_ref());
        let bindings_map: BTreeMap<String, Value> = self
            .bindings
            .iter()
            .map(|(k, v)| (k.clone(), v.snapshot_root.clone()))
            .collect();
        project_surface_for_renderer(
            &ProjectSurfaceInput {
                item_id: &self.config.item_id,
                rev: self.rev,
                default_catalog_id: &self.config.default_catalog_id,
                standard_catalog_id: Some(&self.config.standard_catalog_id),
                components: &self.components,
                bindings: &bindings_map,
                host_bound_by_component_id: &self.host_bound_by_component_id,
                status_by_component_id: &self.status_by_component_id,
                ui_initial: &self.ui_initial,
                catalogs: Some(&self.config.catalogs),
                layout_components: Some(&roles.layout),
            },
            supported_catalog_ids,
        )
    }

    /// Builds a compact summary envelope for transcript/list projections (ADR-068 D2).
    #[must_use]
    pub fn summary_envelope(&self) -> SurfaceSummaryEnvelope {
        let mounted_ids = collect_mounted_component_ids(
            &self.components,
            &self.config.catalogs,
            &self.config.default_catalog_id,
        );
        let mut block_count = 0usize;
        let mut ready_block_count = 0usize;
        let mut as_of_values: Vec<String> = Vec::new();

        for (comp_id, ident) in &self.host_bound_by_component_id {
            if !mounted_ids.contains(comp_id) {
                continue;
            }
            block_count += 1;
            if let Some(rec) = self.bindings.get(&ident.binding_name)
                && rec.status == BlockStatus::Ready
            {
                ready_block_count += 1;
                let as_of_ptr = self
                    .config
                    .catalogs
                    .get(&ident.catalog_id)
                    .and_then(|c| c.components.get(&ident.component))
                    .and_then(|d| d.host_bound.as_ref())
                    .and_then(|hb| hb.as_of.as_deref());
                if let Some(ptr) = as_of_ptr
                    && let Some(val) = get_json_pointer_value(&rec.snapshot_root, ptr)
                        .and_then(Value::as_str)
                    && !val.is_empty()
                    && val.encode_utf16().count() <= 64
                {
                    as_of_values.push(val.to_owned());
                }
            }
        }

        as_of_values.sort_by(|a, b| cmp_utf16(a, b));
        let mut sorted_bindings: Vec<(&String, &ReportBindingRecord)> =
            self.bindings.iter().collect();
        sorted_bindings.sort_by(|(a, _), (b, _)| cmp_utf16(a, b));

        let digest_payload = json!({
            "rev": self.rev,
            "components": self.components.iter().cloned().map(Value::Object).collect::<Vec<_>>(),
            "bindings": sorted_bindings.into_iter().map(|(name, rec)| {
                json!({
                    "name": name,
                    "digest": rec.digest,
                    "status": rec.status,
                })
            }).collect::<Vec<_>>(),
        });

        SurfaceSummaryEnvelope {
            item_id: self.config.item_id.clone(),
            presentation: self.config.policy.presentation,
            rev: self.rev,
            digest: snapshot_digest(&digest_payload),
            block_count,
            ready_block_count,
            degraded_block_count: block_count - ready_block_count,
            as_of: as_of_values.into_iter().next(),
        }
    }
}

/// Default standard catalog id constant re-exported for `HostItemConfig` construction.
pub const DEFAULT_HOST_STANDARD_CATALOG_ID: &str = DEFAULT_STANDARD_CATALOG_ID;
