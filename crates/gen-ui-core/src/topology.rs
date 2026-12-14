//! A2UI v1.0 surface component topology validation and `AdmissionPolicy` structural checks.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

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

impl<'a> TopologyEntry<'a> {
    /// Projects this entry into a zero-copy [`TopologyNode`].
    #[must_use]
    pub fn as_node(&'a self) -> TopologyNode<'a> {
        TopologyNode {
            comp: &self.comp.raw,
            pointer: &self.pointer,
            child_refs: self.def.map(|d| &d.child_refs),
            allowed_parents: self.def.and_then(|d| d.allowed_parents.as_deref()),
            allowed_children: self.def.and_then(|d| d.allowed_children.as_deref()),
            def: self.def,
            catalog_doc: self.catalog_doc,
        }
    }
}

/// Zero-copy borrowed view of one component in a surface topology graph.
///
/// Enables both `gen-ui-core` (via [`TopologyEntry::as_node`]) and downstream callers storing raw
/// JSON object maps (e.g. `gen-ui-host`) to share one graph walker with zero cloning.
#[derive(Debug, Clone, Copy)]
pub struct TopologyNode<'a> {
    pub comp: &'a Map<String, Value>,
    pub pointer: &'a str,
    pub child_refs: Option<&'a ComponentChildRefs>,
    pub allowed_parents: Option<&'a [String]>,
    pub allowed_children: Option<&'a [String]>,
    pub def: Option<&'a RegisteredComponent>,
    pub catalog_doc: Option<&'a Value>,
}

/// Extracts every child component reference declared by a raw component JSON object map
/// according to `child_refs`.
#[must_use]
pub fn extract_component_children_from_map(
    comp: &Map<String, Value>,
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

/// Extracts every child component reference declared by `comp` according to `child_refs`.
#[must_use]
pub fn extract_component_children(
    comp: &ComponentInstance,
    child_refs: &ComponentChildRefs,
    comp_pointer: &str,
) -> Vec<ExtractedChildRef> {
    extract_component_children_from_map(&comp.raw, child_refs, comp_pointer)
}

/// Collects all component IDs reachable from `start_id` via schema-declared child references,
/// optionally excluding top-level field names listed in `exclude_fields`.
#[must_use]
pub fn collect_reachable_component_ids(
    entries_by_id: &BTreeMap<String, TopologyNode<'_>>,
    start_id: &str,
    exclude_fields: Option<&BTreeSet<String>>,
) -> BTreeSet<String> {
    let mut reachable = BTreeSet::new();
    let mut stack = if entries_by_id.contains_key(start_id) {
        vec![start_id.to_owned()]
    } else {
        Vec::new()
    };
    while let Some(id) = stack.pop() {
        if !reachable.insert(id.clone()) {
            continue;
        }
        let Some(node) = entries_by_id.get(&id) else {
            continue;
        };
        let Some(child_refs) = node.child_refs else {
            continue;
        };
        for r in extract_component_children_from_map(node.comp, child_refs, node.pointer) {
            if let Some(excl) = exclude_fields {
                let top_field = r.field_path.split(['[', '.']).next().unwrap_or("");
                if excl.contains(top_field) {
                    continue;
                }
            }
            stack.push(r.child_id);
        }
    }
    reachable
}

/// Collects all component IDs reachable from any `ChildList` template in the surface.
#[must_use]
pub fn collect_template_reachable_ids(
    entries_by_id: &BTreeMap<String, TopologyNode<'_>>,
) -> BTreeSet<String> {
    let mut roots = Vec::new();
    for node in entries_by_id.values() {
        let Some(child_refs) = node.child_refs else {
            continue;
        };
        for r in extract_component_children_from_map(node.comp, child_refs, node.pointer) {
            if r.via_template {
                roots.push(r.child_id);
            }
        }
    }
    let mut reachable = BTreeSet::new();
    let mut stack = roots;
    while let Some(id) = stack.pop() {
        if !reachable.insert(id.clone()) {
            continue;
        }
        let Some(node) = entries_by_id.get(&id) else {
            continue;
        };
        let Some(child_refs) = node.child_refs else {
            continue;
        };
        for r in extract_component_children_from_map(node.comp, child_refs, node.pointer) {
            stack.push(r.child_id);
        }
    }
    reachable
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
    count_component_text_bytes_from_map(&comp.raw, def, catalog_doc)
}

/// Computes the UTF-8 byte sum of model-supplied non-enum string property values from a raw
/// component JSON object map.
#[must_use]
pub fn count_component_text_bytes_from_map(
    comp: &Map<String, Value>,
    def: Option<&RegisteredComponent>,
    catalog_doc: Option<&Value>,
) -> usize {
    let root_schema = def.map(|d| &d.schema);
    let effective_props = def.map(|d| collect_effective_properties(&d.schema, catalog_doc));
    let mut total = 0usize;

    for (key, val) in comp {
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

        total +=
            count_value_text_bytes(val, prop_schema, catalog_doc, root_schema, nested_skip, 0);
    }

    total
}

fn count_value_text_bytes(
    val: &Value,
    schema: Option<&Value>,
    catalog_doc: Option<&Value>,
    root_schema: Option<&Value>,
    nested_child_skip: Option<&BTreeSet<String>>,
    depth: usize,
) -> usize {
    if depth > 40 {
        return 0;
    }
    let resolved_schema = schema.and_then(|s| resolve_schema_node(s, catalog_doc, root_schema));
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
            let prefix_schemas = resolved_schema
                .and_then(|s| s.get("prefixItems"))
                .and_then(Value::as_array);
            let item_schema = resolved_schema.and_then(|s| s.get("items"));
            arr.iter()
                .enumerate()
                .map(|(i, item)| {
                    let elem_schema = prefix_schemas.and_then(|ps| ps.get(i)).or(item_schema);
                    count_value_text_bytes(
                        item,
                        elem_schema,
                        catalog_doc,
                        root_schema,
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
                    count_value_text_bytes(a, None, catalog_doc, root_schema, None, depth + 1)
                });
            }
            let props = resolved_schema
                .and_then(|s| find_object_properties(s, catalog_doc, root_schema, map));
            let mut sum = 0usize;
            for (k, v) in map {
                if nested_child_skip.is_some_and(|sk| sk.contains(k)) {
                    continue;
                }
                let child_schema = props.as_ref().and_then(|p| p.get(k).copied());
                sum += count_value_text_bytes(
                    v,
                    child_schema,
                    catalog_doc,
                    root_schema,
                    None,
                    depth + 1,
                );
            }
            sum
        }
        _ => 0,
    }
}

fn resolve_schema_node<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    root_schema: Option<&'a Value>,
) -> Option<&'a Value> {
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
        match resolve_schema_ref(r, catalog, root_schema) {
            Some(next) => cur = next,
            None => return Some(cur),
        }
    }
    Some(cur)
}

fn find_object_properties<'a>(
    schema: &'a Value,
    catalog: Option<&'a Value>,
    root_schema: Option<&'a Value>,
    value: &Map<String, Value>,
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
                let resolved = resolve_schema_node(b, catalog, root_schema).unwrap_or(b);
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
    let nodes: BTreeMap<String, TopologyNode<'_>> = entries_by_id
        .iter()
        .map(|(k, v)| (k.clone(), v.as_node()))
        .collect();
    validate_surface_topology_nodes(
        &nodes,
        config,
        policy,
        surface_id,
        root_pointer,
        enforce_policy_bounds,
    )
}

/// Zero-copy topology validator accepting borrowed [`TopologyNode`] views.
#[must_use]
pub fn validate_surface_topology_nodes(
    entries_by_id: &BTreeMap<String, TopologyNode<'_>>,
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
                .map(|node| {
                    count_component_text_bytes_from_map(node.comp, node.def, node.catalog_doc)
                })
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

    for (id, node) in entries_by_id {
        let refs = node
            .child_refs
            .map(|cr| extract_component_children_from_map(node.comp, cr, node.pointer))
            .unwrap_or_default();

        let comp_name = node
            .comp
            .get("component")
            .and_then(Value::as_str)
            .unwrap_or("");

        if id == "root"
            && let Some(allowed_parents) = node.allowed_parents
            && !allowed_parents.iter().any(|p| p == "Surface")
        {
            errors.push(
                CoreError::validation(
                    ErrorCode::UnallowedParent,
                    node.pointer,
                    format!(
                        "Component \"{comp_name}\" (root) is not allowed inside parent \"Surface\""
                    ),
                )
                .with_opt_surface_id(surface_id),
            );
        }

        let mut seen_in_this_parent: BTreeSet<String> = BTreeSet::new();
        let mut non_self_refs: Vec<ExtractedChildRef> = Vec::with_capacity(refs.len());

        for child_ref in refs {
            if child_ref.child_id == *id {
                errors.push(
                    CoreError::validation(
                        ErrorCode::SelfReference,
                        &child_ref.pointer,
                        format!("Self-reference detected: component '{id}' references itself"),
                    )
                    .with_opt_surface_id(surface_id),
                );
                // Do not insert self-reference edges into `children_map` so cycle DFS does not
                // emit a duplicate `CircularReference` after `SelfReference`.
                continue;
            }

            if enforce_policy_bounds && !policy.allow_shared_children {
                if !seen_in_this_parent.insert(child_ref.child_id.clone()) {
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

            if let Some(target) = entries_by_id.get(&child_ref.child_id) {
                let target_type = target
                    .comp
                    .get("component")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let Some(allowed_children) = node.allowed_children
                    && !allowed_children.iter().any(|c| c == target_type)
                {
                    errors.push(
                        CoreError::validation(
                            ErrorCode::UnallowedChild,
                            &child_ref.pointer,
                            format!(
                                "Component '{comp_name}' ({id}) does not allow child component '{target_type}' ({})",
                                child_ref.child_id
                            ),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                }
                if let Some(allowed_parents) = target.allowed_parents
                    && !allowed_parents.iter().any(|p| p == comp_name)
                {
                    errors.push(
                        CoreError::validation(
                            ErrorCode::UnallowedParent,
                            &child_ref.pointer,
                            format!(
                                "Component '{target_type}' ({}) is not allowed inside parent '{comp_name}' ({id})",
                                child_ref.child_id
                            ),
                        )
                        .with_opt_surface_id(surface_id),
                    );
                }
            } else if !config.allow_dangling_references {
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

            non_self_refs.push(child_ref);
        }

        children_map.insert(id.as_str(), non_self_refs);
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
                                "Circular component reference detected: '{current}' -> '{child_id}' (Circular reference detected)"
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
                let node = &entries_by_id[id];
                errors.push(
                    CoreError::recursion(
                        node.pointer,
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
                let node = &entries_by_id[id];
                errors.push(
                    CoreError::policy(
                        ErrorCode::PolicyMaxDepthExceeded,
                        node.pointer,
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
            for (id, node) in entries_by_id {
                if !reachable.contains(id.as_str()) {
                    errors.push(
                        CoreError::validation(
                            ErrorCode::OrphanComponent,
                            node.pointer,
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
    entries_by_id: &BTreeMap<String, TopologyNode<'_>>,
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
        let Some(node) = entries_by_id.get(id) else {
            continue;
        };
        let comp_type = node
            .comp
            .get("component")
            .and_then(Value::as_str)
            .unwrap_or("");
        let is_input = INPUT_COMPONENT_TYPES.contains(&comp_type);
        let is_form = comp_type == "Form";

        if is_input {
            if policy.require_inputs_in_form && !in_form {
                errors.push(
                    CoreError::policy(
                        ErrorCode::InputOutsideForm,
                        node.pointer,
                        format!("Input component '{comp_type}' ('{id}') must be inside a Form"),
                    )
                    .with_opt_surface_id(surface_id),
                );
            }
            if policy.require_unique_input_paths
                && let Some(path) = node
                    .comp
                    .get("value")
                    .and_then(|v| v.get("@path"))
                    .and_then(Value::as_str)
                && !input_paths.insert(path.to_owned())
            {
                errors.push(
                    CoreError::policy(
                        ErrorCode::DuplicateInputPath,
                        join_pointer(node.pointer, "value/@path"),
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
                    node.pointer,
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::catalog::register_v1_catalog;

    fn sample_catalog() -> crate::catalog::RegisteredCatalog {
        register_v1_catalog(&json!({
            "catalogId": "example.org/topo/v1",
            "protocolVersion": "1.0",
            "components": {
                "Box": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "Box" },
                        "child": { "$ref": "common_types.json#/$defs/Child" },
                        "children": { "$ref": "common_types.json#/$defs/ChildList" },
                        "sidebar": { "$ref": "common_types.json#/$defs/Child" }
                    },
                    "required": ["component"]
                },
                "Tuple": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "Tuple" },
                        "cells": {
                            "type": "array",
                            "prefixItems": [
                                { "type": "string", "enum": ["tagA", "tagB"] },
                                { "type": "string" }
                            ],
                            "items": { "type": "string" }
                        }
                    },
                    "required": ["component"]
                }
            }
        }))
        .expect("catalog registers")
    }

    #[test]
    fn self_reference_emits_only_self_reference_without_duplicate_cycle() {
        let cat = sample_catalog();
        let def = &cat.components["Box"];
        let root_val = json!({"id": "root", "component": "Box", "child": "root"});
        let root_map = root_val.as_object().unwrap();

        let mut nodes = BTreeMap::new();
        nodes.insert(
            "root".to_owned(),
            TopologyNode {
                comp: root_map,
                pointer: "/components/0",
                child_refs: Some(&def.child_refs),
                allowed_parents: None,
                allowed_children: None,
                def: Some(def),
                catalog_doc: Some(&cat.definition),
            },
        );

        let errs = validate_surface_topology_nodes(
            &nodes,
            ValidationConfig::strict(),
            &AdmissionPolicy::a2ui_default(),
            Some("s1"),
            "/components",
            true,
        );
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].code, ErrorCode::SelfReference);
    }

    #[test]
    fn circular_reference_includes_upstream_diagnostic_substring() {
        let cat = sample_catalog();
        let def = &cat.components["Box"];
        let a_val = json!({"id": "root", "component": "Box", "child": "b"});
        let b_val = json!({"id": "b", "component": "Box", "child": "root"});

        let mut nodes = BTreeMap::new();
        nodes.insert(
            "root".to_owned(),
            TopologyNode {
                comp: a_val.as_object().unwrap(),
                pointer: "/components/0",
                child_refs: Some(&def.child_refs),
                allowed_parents: None,
                allowed_children: None,
                def: Some(def),
                catalog_doc: Some(&cat.definition),
            },
        );
        nodes.insert(
            "b".to_owned(),
            TopologyNode {
                comp: b_val.as_object().unwrap(),
                pointer: "/components/1",
                child_refs: Some(&def.child_refs),
                allowed_parents: None,
                allowed_children: None,
                def: Some(def),
                catalog_doc: Some(&cat.definition),
            },
        );

        let errs = validate_surface_topology_nodes(
            &nodes,
            ValidationConfig::strict(),
            &AdmissionPolicy::a2ui_default(),
            Some("s1"),
            "/components",
            true,
        );
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].code, ErrorCode::CircularReference);
        assert!(errs[0].message.contains("(Circular reference detected)"));
    }

    #[test]
    fn reachable_and_template_reachable_helpers() {
        let cat = sample_catalog();
        let def = &cat.components["Box"];
        let root_val = json!({
            "id": "root",
            "component": "Box",
            "children": {"componentId": "tpl_item", "path": "/items"},
            "sidebar": "side"
        });
        let tpl_val = json!({"id": "tpl_item", "component": "Box", "child": "tpl_leaf"});
        let leaf_val = json!({"id": "tpl_leaf", "component": "Box"});
        let side_val = json!({"id": "side", "component": "Box"});

        fn make_node<'a>(
            val: &'a Value,
            ptr: &'a str,
            def: &'a RegisteredComponent,
            cat_doc: &'a Value,
        ) -> TopologyNode<'a> {
            TopologyNode {
                comp: val.as_object().unwrap(),
                pointer: ptr,
                child_refs: Some(&def.child_refs),
                allowed_parents: None,
                allowed_children: None,
                def: Some(def),
                catalog_doc: Some(cat_doc),
            }
        }

        let mut nodes = BTreeMap::new();
        nodes.insert(
            "root".to_owned(),
            make_node(&root_val, "/components/0", def, &cat.definition),
        );
        nodes.insert(
            "tpl_item".to_owned(),
            make_node(&tpl_val, "/components/1", def, &cat.definition),
        );
        nodes.insert(
            "tpl_leaf".to_owned(),
            make_node(&leaf_val, "/components/2", def, &cat.definition),
        );
        nodes.insert(
            "side".to_owned(),
            make_node(&side_val, "/components/3", def, &cat.definition),
        );

        let all = collect_reachable_component_ids(&nodes, "root", None);
        assert_eq!(
            all,
            ["root", "side", "tpl_item", "tpl_leaf"]
                .into_iter()
                .map(str::to_owned)
                .collect()
        );

        let excl: BTreeSet<String> = ["sidebar".to_owned()].into_iter().collect();
        let no_side = collect_reachable_component_ids(&nodes, "root", Some(&excl));
        assert!(!no_side.contains("side"));
        assert!(no_side.contains("tpl_leaf"));

        let tpl_only = collect_template_reachable_ids(&nodes);
        assert_eq!(
            tpl_only,
            ["tpl_item", "tpl_leaf"]
                .into_iter()
                .map(str::to_owned)
                .collect()
        );
    }

    #[test]
    fn count_text_bytes_walks_prefix_items() {
        let cat = sample_catalog();
        let def = &cat.components["Tuple"];
        let comp = ComponentInstance::from_object(
            json!({"id": "t1", "component": "Tuple", "cells": ["tagA", "hello", "world"]})
                .as_object()
                .unwrap(),
            "/components/0",
        )
        .unwrap();
        // index 0 ("tagA") is an enum -> 0 bytes; index 1 ("hello") = 5; index 2 ("world") = 5.
        assert_eq!(
            count_component_text_bytes(&comp, Some(def), Some(&cat.definition)),
            10
        );
    }
}
