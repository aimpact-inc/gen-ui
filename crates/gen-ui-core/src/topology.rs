//! A2UI v1.0 surface component topology validation and `AdmissionPolicy` structural checks.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::catalog::{ComponentChildRefs, RegisteredComponent};
use crate::error::{CoreError, ErrorCode};
use crate::pointer::{MAX_GLOBAL_DEPTH, join_index, join_pointer};
use crate::policy::{AdmissionPolicy, ValidationConfig};
use crate::protocol::{COMPONENT_CHECKABLE_ENVELOPE_KEYS, ComponentInstance};
use crate::schema::{collect_effective_properties, resolve_schema_ref};

/// Component types treated as user inputs for `AdmissionPolicy` form-containment rules.
pub const INPUT_COMPONENT_TYPES: &[&str] = &[
    "TextField",
    "ChoicePicker",
    "CheckBox",
    "Slider",
    "DateTimeInput",
];

/// One child component reference extracted from a component instance using its catalog schema.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedChildRef {
    pub child_id: String,
    pub pointer: String,
    pub field_path: String,
    pub via_template: bool,
    pub template_path: Option<String>,
    pub template_path_pointer: Option<String>,
}

/// A component staged or committed in a surface topology graph.
#[derive(Debug, Clone)]
pub struct TopologyEntry<'a> {
    pub comp: &'a ComponentInstance,
    pub pointer: String,
    pub def: Option<&'a RegisteredComponent>,
    pub catalog_doc: Option<&'a Value>,
}

/// Extracts every child component reference declared by `comp` according to `child_refs`.
#[must_use]
pub fn extract_component_children(
    comp: &ComponentInstance,
    child_refs: &ComponentChildRefs,
    comp_pointer: &str,
) -> Vec<ExtractedChildRef> {
    let mut refs = Vec::new();

    for key in &child_refs.single_refs {
        if let Some(child_id) = comp.get(key).and_then(Value::as_str) {
            refs.push(ExtractedChildRef {
                child_id: child_id.to_owned(),
                pointer: join_pointer(comp_pointer, key),
                field_path: key.clone(),
                via_template: false,
                template_path: None,
                template_path_pointer: None,
            });
        }
    }

    for key in &child_refs.list_refs {
        let Some(val) = comp.get(key) else {
            continue;
        };
        let prop_ptr = join_pointer(comp_pointer, key);
        let nested_keys = child_refs.nested_refs.get(key);

        if let Some(arr) = val.as_array() {
            for (idx, item) in arr.iter().enumerate() {
                let item_ptr = join_index(&prop_ptr, idx);
                if let Some(child_id) = item.as_str() {
                    refs.push(ExtractedChildRef {
                        child_id: child_id.to_owned(),
                        pointer: item_ptr,
                        field_path: format!("{key}[{idx}]"),
                        via_template: false,
                        template_path: None,
                        template_path_pointer: None,
                    });
                } else if let (Some(nkeys), Some(item_obj)) = (nested_keys, item.as_object()) {
                    for sub_key in nkeys {
                        let Some(sub_val) = item_obj.get(sub_key) else {
                            continue;
                        };
                        let sub_ptr = join_pointer(&item_ptr, sub_key);
                        if let Some(child_id) = sub_val.as_str() {
                            refs.push(ExtractedChildRef {
                                child_id: child_id.to_owned(),
                                pointer: sub_ptr,
                                field_path: format!("{key}[{idx}].{sub_key}"),
                                via_template: false,
                                template_path: None,
                                template_path_pointer: None,
                            });
                        } else if let Some(sub_arr) = sub_val.as_array() {
                            for (j, elem) in sub_arr.iter().enumerate() {
                                if let Some(child_id) = elem.as_str() {
                                    refs.push(ExtractedChildRef {
                                        child_id: child_id.to_owned(),
                                        pointer: join_index(&sub_ptr, j),
                                        field_path: format!("{key}[{idx}].{sub_key}[{j}]"),
                                        via_template: false,
                                        template_path: None,
                                        template_path_pointer: None,
                                    });
                                }
                            }
                        } else if let Some(sub_obj) = sub_val.as_object()
                            && let (Some(comp_id), Some(tpl_path)) = (
                                sub_obj.get("componentId").and_then(Value::as_str),
                                sub_obj.get("path").and_then(Value::as_str),
                            )
                        {
                            refs.push(ExtractedChildRef {
                                child_id: comp_id.to_owned(),
                                pointer: join_pointer(&sub_ptr, "componentId"),
                                field_path: format!("{key}[{idx}].{sub_key}.componentId"),
                                via_template: true,
                                template_path: Some(tpl_path.to_owned()),
                                template_path_pointer: Some(join_pointer(&sub_ptr, "path")),
                            });
                        }
                    }
                }
            }
        } else if let Some(obj) = val.as_object()
            && let (Some(comp_id), Some(tpl_path)) = (
                obj.get("componentId").and_then(Value::as_str),
                obj.get("path").and_then(Value::as_str),
            )
        {
            refs.push(ExtractedChildRef {
                child_id: comp_id.to_owned(),
                pointer: join_pointer(&prop_ptr, "componentId"),
                field_path: format!("{key}.componentId"),
                via_template: true,
                template_path: Some(tpl_path.to_owned()),
                template_path_pointer: Some(join_pointer(&prop_ptr, "path")),
            });
        }
    }

    refs
}

/// Computes the UTF-8 byte sum of model-supplied non-enum string property values in one component.
///
/// Matches the cross-language metric contract in `conformance/vectors/README.md`:
/// excludes envelope keys (`id`, `component`, `@catalogId`, `@metadata`, `@accessibility`, `@checks`),
/// child reference IDs, `@path` / template `path`, `visibleWhen`, and schema `enum` / `const` fields,
/// while including `action.event.name` and all model-written labels/prose/options/cells.
#[must_use]
pub fn count_component_text_bytes(
    comp: &ComponentInstance,
    def: Option<&RegisteredComponent>,
    catalog_doc: Option<&Value>,
) -> usize {
    let effective_props = def.map(|d| collect_effective_properties(&d.schema, catalog_doc));
    let mut total = 0usize;

    for (key, val) in &comp.raw {
        if COMPONENT_CHECKABLE_ENVELOPE_KEYS.contains(&key.as_str())
            || key == "component"
            || key == "visibleWhen"
        {
            continue;
        }
        if let Some(d) = def {
            if d.child_refs.single_refs.contains(key) || d.data_binding_props.contains(key) {
                continue;
            }
            if d.child_refs.list_refs.contains(key) && !d.child_refs.nested_refs.contains_key(key) {
                continue;
            }
        }

        let prop_schema = effective_props
            .as_ref()
            .and_then(|m| m.get(key))
            .and_then(|frags| frags.first().copied());
        let nested_skip = def.and_then(|d| d.child_refs.nested_refs.get(key));

        total += count_value_text_bytes(val, prop_schema, catalog_doc, nested_skip, 0);
    }

    total
}

fn count_value_text_bytes(
    val: &Value,
    schema: Option<&Value>,
    catalog_doc: Option<&Value>,
    nested_child_skip: Option<&BTreeSet<String>>,
    depth: usize,
) -> usize {
    if depth > 40 {
        return 0;
    }
    let resolved_schema = schema.and_then(|s| resolve_schema_node(s, catalog_doc));
    if let Some(s) = resolved_schema {
        if s.get("enum").is_some() || s.get("const").is_some() {
            return 0;
        }
        if let Some(r) = s.get("$ref").and_then(Value::as_str)
            && (r.ends_with("/Child")
                || r.ends_with("/ComponentId")
                || r.ends_with("/ChildList")
                || r.ends_with("/DataBinding")
                || r.ends_with("/VisibleWhen"))
        {
            return 0;
        }
    }

    match val {
        Value::String(s) => s.len(),
        Value::Array(arr) => {
            let item_schema = resolved_schema.and_then(|s| s.get("items"));
            arr.iter()
                .map(|item| {
                    count_value_text_bytes(
                        item,
                        item_schema,
                        catalog_doc,
                        nested_child_skip,
                        depth + 1,
                    )
                })
                .sum()
        }
        Value::Object(map) => {
            if map.contains_key("@path") {
                return 0;
            }
            if map.contains_key("@call") {
                return map.get("args").map_or(0, |a| {
                    count_value_text_bytes(a, None, catalog_doc, None, depth + 1)
                });
            }
            let props = resolved_schema.and_then(|s| find_object_properties(s, catalog_doc, map));
            let mut sum = 0usize;
            for (k, v) in map {
                if nested_child_skip.is_some_and(|sk| sk.contains(k)) {
                    continue;
                }
                let child_schema = props.as_ref().and_then(|p| p.get(k).copied());
                sum += count_value_text_bytes(v, child_schema, catalog_doc, None, depth + 1);
            }
            sum
        }
        _ => 0,
    }
}

fn resolve_schema_node<'a>(schema: &'a Value, catalog: Option<&'a Value>) -> Option<&'a Value> {
    let mut cur = schema;
    let mut hops = 0;
    while let Some(r) = cur.get("$ref").and_then(Value::as_str) {
        if r.ends_with("/Child")
            || r.ends_with("/ComponentId")
            || r.ends_with("/ChildList")
            || r.ends_with("/DataBinding")
            || r.ends_with("/VisibleWhen")
        {
            return Some(cur);
        }
        if hops > 16 {
            return Some(cur);
        }
        hops += 1;
        match resolve_schema_ref(r, catalog, None) {
            Some(next) => cur = next,
            None => return Some(cur),
        }
    }
    Some(cur)
}

fn find_object_properties<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    value: &serde_json::Map<String, Value>,
) -> Option<BTreeMap<String, &'a Value>> {
    let mut out = BTreeMap::new();
    if let Some(props) = schema.get("properties").and_then(Value::as_object) {
        for (k, v) in props {
            out.insert(k.clone(), v);
        }
    }
    for combiner in ["oneOf", "anyOf", "allOf"] {
        if let Some(branches) = schema.get(combiner).and_then(Value::as_array) {
            for b in branches {
                let resolved = resolve_schema_node(b, catalog).unwrap_or(b);
                if let Some(props) = resolved.get("properties").and_then(Value::as_object) {
                    let branch_matches = value.keys().any(|k| props.contains_key(k));
                    if combiner == "allOf" || branch_matches {
                        for (k, v) in props {
                            out.entry(k.clone()).or_insert(v);
                        }
                    }
                }
            }
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

/// Validates surface component topology (A2UI v1.0 integrity + `AdmissionPolicy` structural rules).
#[must_use]
pub fn validate_surface_topology(
    entries_by_id: &BTreeMap<String, TopologyEntry<'_>>,
    config: ValidationConfig,
    policy: &AdmissionPolicy,
    surface_id: Option<&str>,
    root_pointer: &str,
    enforce_policy_bounds: bool,
) -> Vec<CoreError> {
    let mut errors = Vec::new();
    if entries_by_id.is_empty() {
        return errors;
    }

    if enforce_policy_bounds {
        if let Some(max_comps) = policy.max_components
            && entries_by_id.len() > max_comps
        {
            errors.push(
                CoreError::policy(
                    ErrorCode::MaxComponentsExceeded,
                    root_pointer,
                    format!(
                        "Surface has {} components; AdmissionPolicy limit is {max_comps}",
                        entries_by_id.len()
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        }

        if let Some(max_bytes) = policy.max_text_bytes {
            let total_bytes: usize = entries_by_id
                .values()
                .map(|entry| count_component_text_bytes(entry.comp, entry.def, entry.catalog_doc))
                .sum();
            if total_bytes > max_bytes {
                errors.push(
                    CoreError::policy(
                        ErrorCode::MaxTextBytesExceeded,
                        root_pointer,
                        format!(
                            "Surface holds {total_bytes} bytes of model text; AdmissionPolicy limit is {max_bytes}"
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
        }
    }

    let has_root = entries_by_id.contains_key("root");
    if !has_root && !config.allow_missing_root {
        errors.push(
            CoreError::validation(
                ErrorCode::MissingRoot,
                root_pointer,
                "Missing root component: surface must contain a component with id \"root\"",
            )
            .with_opt_surface_id(surface_id),
        );
    }

    let mut children_map: BTreeMap<&str, Vec<ExtractedChildRef>> = BTreeMap::new();
    let mut parent_seen: BTreeMap<String, &str> = BTreeMap::new();

    for (id, entry) in entries_by_id {
        let refs = entry
            .def
            .map(|d| extract_component_children(entry.comp, &d.child_refs, &entry.pointer))
            .unwrap_or_default();

        if id == "root"
            && let Some(allowed_parents) = entry.def.and_then(|d| d.allowed_parents.as_ref())
            && !allowed_parents.iter().any(|p| p == "Surface")
        {
            errors.push(
                CoreError::validation(
                    ErrorCode::UnallowedParent,
                    &entry.pointer,
                    format!(
                        "Component \"{}\" (root) is not allowed inside parent \"Surface\"",
                        entry.comp.component
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        }

        let mut seen_in_this_parent: BTreeSet<&str> = BTreeSet::new();

        for child_ref in &refs {
            if child_ref.child_id == *id {
                errors.push(
                    CoreError::validation(
                        ErrorCode::SelfReference,
                        &child_ref.pointer,
                        format!("Self-reference detected: component '{id}' references itself"),
                    )
                    .with_opt_surface_id(surface_id),
                );
                continue;
            }

            if enforce_policy_bounds && !policy.allow_shared_children {
                if !seen_in_this_parent.insert(child_ref.child_id.as_str()) {
                    errors.push(
                        CoreError::policy(
                            ErrorCode::DuplicateChildInParent,
                            &child_ref.pointer,
                            format!(
                                "Component '{id}' references child '{}' more than once while allow_shared_children is false",
                                child_ref.child_id
                            ),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                } else if let Some(prev_parent) =
                    parent_seen.insert(child_ref.child_id.clone(), id.as_str())
                    && prev_parent != id.as_str()
                {
                    errors.push(
                        CoreError::policy(
                            ErrorCode::SharedChildForbidden,
                            &child_ref.pointer,
                            format!(
                                "Component '{}' is shared across parents '{prev_parent}' and '{id}' while allow_shared_children is false",
                                child_ref.child_id
                            ),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                }
            }

            let Some(target) = entries_by_id.get(&child_ref.child_id) else {
                if !config.allow_dangling_references {
                    errors.push(
                        CoreError::validation(
                            ErrorCode::DanglingReference,
                            &child_ref.pointer,
                            format!(
                                "Dangling reference: component '{id}' references non-existent component '{}' in field '{}'",
                                child_ref.child_id, child_ref.field_path
                            ),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                }
                continue;
            };

            if let Some(allowed_children) = entry.def.and_then(|d| d.allowed_children.as_ref())
                && !allowed_children.iter().any(|c| c == &target.comp.component)
            {
                errors.push(
                    CoreError::validation(
                        ErrorCode::UnallowedChild,
                        &child_ref.pointer,
                        format!(
                            "Component '{}' ({id}) does not allow child component '{}' ({})",
                            entry.comp.component, target.comp.component, child_ref.child_id
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
            if let Some(allowed_parents) = target.def.and_then(|d| d.allowed_parents.as_ref())
                && !allowed_parents.iter().any(|p| p == &entry.comp.component)
            {
                errors.push(
                    CoreError::validation(
                        ErrorCode::UnallowedParent,
                        &child_ref.pointer,
                        format!(
                            "Component '{}' ({}) is not allowed inside parent '{}' ({id})",
                            target.comp.component, child_ref.child_id, entry.comp.component
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
        }

        children_map.insert(id.as_str(), refs);
    }

    // Iterative cycle detection across all components (also catches cycles during deferred Phase 1).
    let mut visit_state: BTreeMap<&str, u8> = BTreeMap::new(); // 1 = visiting, 2 = visited
    let mut start_order: Vec<&str> = Vec::with_capacity(entries_by_id.len());
    if has_root {
        start_order.push("root");
    }
    for id in entries_by_id.keys() {
        if id != "root" {
            start_order.push(id.as_str());
        }
    }

    for start_id in start_order {
        if visit_state.contains_key(start_id) {
            continue;
        }
        let mut stack: Vec<(&str, usize)> = vec![(start_id, 0)];
        visit_state.insert(start_id, 1);

        while let Some((node_id, next_idx)) = stack.last_mut() {
            let current = *node_id;
            let refs = children_map.get(current).map(Vec::as_slice).unwrap_or(&[]);
            if *next_idx >= refs.len() {
                visit_state.insert(current, 2);
                stack.pop();
                continue;
            }
            let child_ref = &refs[*next_idx];
            *next_idx += 1;
            let child_id = child_ref.child_id.as_str();
            if !entries_by_id.contains_key(child_id) {
                continue;
            }
            match visit_state.get(child_id).copied() {
                Some(1) => {
                    errors.push(
                        CoreError::validation(
                            ErrorCode::CircularReference,
                            &child_ref.pointer,
                            format!(
                                "Circular component reference detected: '{current}' -> '{child_id}'"
                            ),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                    return errors;
                }
                Some(2) => {}
                _ => {
                    visit_state.insert(child_id, 1);
                    stack.push((child_id, 0));
                }
            }
        }
    }

    if !errors.is_empty() {
        return errors;
    }

    // Iterative depth check + reachability + form constraints from `root` (graph verified acyclic).
    if has_root {
        let mut reachable: BTreeSet<&str> = BTreeSet::new();
        let mut best_edge_depth: BTreeMap<&str, usize> = BTreeMap::new();
        let mut depth_stack: Vec<(&str, usize)> = vec![("root", 0)];

        while let Some((id, edge_depth)) = depth_stack.pop() {
            reachable.insert(id);
            if edge_depth > MAX_GLOBAL_DEPTH {
                let entry = &entries_by_id[id];
                errors.push(
                    CoreError::recursion(
                        &entry.pointer,
                        format!(
                            "Global recursion limit exceeded: component depth > {MAX_GLOBAL_DEPTH}"
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
                return errors;
            }
            if enforce_policy_bounds
                && let Some(policy_max_levels) = policy.max_depth
                && edge_depth + 1 > policy_max_levels
            {
                let entry = &entries_by_id[id];
                errors.push(
                    CoreError::policy(
                        ErrorCode::PolicyMaxDepthExceeded,
                        &entry.pointer,
                        format!(
                            "Component '{id}' is nested at level {}; AdmissionPolicy max_depth is {policy_max_levels}",
                            edge_depth + 1
                        ),
                    )
                    .with_opt_surface_id(surface_id),
                );
                return errors;
            }

            if best_edge_depth
                .get(id)
                .is_some_and(|&prev| prev >= edge_depth)
            {
                continue;
            }
            best_edge_depth.insert(id, edge_depth);

            if let Some(refs) = children_map.get(id) {
                for r in refs.iter().rev() {
                    if entries_by_id.contains_key(&r.child_id) {
                        depth_stack.push((r.child_id.as_str(), edge_depth + 1));
                    }
                }
            }
        }

        if !config.allow_orphan_components {
            for (id, entry) in entries_by_id {
                if !reachable.contains(id.as_str()) {
                    errors.push(
                        CoreError::validation(
                            ErrorCode::OrphanComponent,
                            &entry.pointer,
                            format!("Component '{id}' is not reachable from 'root'"),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                }
            }
        }

        if enforce_policy_bounds
            && (policy.require_inputs_in_form
                || policy.forbid_nested_forms
                || policy.require_unique_input_paths)
        {
            check_form_constraints(
                entries_by_id,
                &children_map,
                policy,
                surface_id,
                &mut errors,
            );
        }
    }

    errors
}

fn check_form_constraints(
    entries_by_id: &BTreeMap<String, TopologyEntry<'_>>,
    children_map: &BTreeMap<&str, Vec<ExtractedChildRef>>,
    policy: &AdmissionPolicy,
    surface_id: Option<&str>,
    errors: &mut Vec<CoreError>,
) {
    let mut input_paths: BTreeSet<String> = BTreeSet::new();
    let mut visited_states: BTreeSet<(&str, bool)> = BTreeSet::new();
    let mut stack: Vec<(&str, bool)> = vec![("root", false)];

    while let Some((id, in_form)) = stack.pop() {
        if !visited_states.insert((id, in_form)) {
            continue;
        }
        let Some(entry) = entries_by_id.get(id) else {
            continue;
        };
        let comp_type = entry.comp.component.as_str();
        let is_input = INPUT_COMPONENT_TYPES.contains(&comp_type);
        let is_form = comp_type == "Form";

        if is_input {
            if policy.require_inputs_in_form && !in_form {
                errors.push(
                    CoreError::policy(
                        ErrorCode::InputOutsideForm,
                        &entry.pointer,
                        format!("Input component '{comp_type}' ('{id}') must be inside a Form"),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
            if policy.require_unique_input_paths
                && let Some(path) = entry
                    .comp
                    .get("value")
                    .and_then(|v| v.get("@path"))
                    .and_then(Value::as_str)
                && !input_paths.insert(path.to_owned())
            {
                errors.push(
                    CoreError::policy(
                        ErrorCode::DuplicateInputPath,
                        join_pointer(&entry.pointer, "value/@path"),
                        format!("Input value path '{path}' appears more than once in surface"),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
        }

        if is_form && in_form && policy.forbid_nested_forms {
            errors.push(
                CoreError::policy(
                    ErrorCode::NestedFormForbidden,
                    &entry.pointer,
                    format!("Form '{id}' cannot be nested inside another Form"),
                )
                .with_opt_surface_id(surface_id),
            );
        }

        let next_in_form = in_form || is_form;
        if let Some(refs) = children_map.get(id) {
            for r in refs.iter().rev() {
                if entries_by_id.contains_key(&r.child_id) {
                    stack.push((r.child_id.as_str(), next_in_form));
                }
            }
        }
    }
}
