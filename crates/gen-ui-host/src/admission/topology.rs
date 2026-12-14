//! Schema-driven child reference extraction and surface topology validation.

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::catalog::ComponentChildRefs;
use gen_ui_core::pointer::{MAX_GLOBAL_DEPTH, join_index, join_pointer};
use gen_ui_core::policy::ValidationConfig;
use gen_ui_core::schema::{COMMON_TYPES_ABS_PREFIX, COMMON_TYPES_PREFIX};
use serde_json::Value;

use crate::admission::schema::{collect_effective_properties, resolve_schema_ref};
use crate::admission::{ComponentInstance, RegisteredComponent, component_type};
use crate::error::{A2uiErrorCategory, A2uiMessageValidationError, AdmissionErrorCode};

fn is_single_child_ref(r: &str) -> bool {
    r == format!("{COMMON_TYPES_PREFIX}Child")
        || r == format!("{COMMON_TYPES_PREFIX}ComponentId")
        || r == format!("{COMMON_TYPES_ABS_PREFIX}Child")
        || r == format!("{COMMON_TYPES_ABS_PREFIX}ComponentId")
}

fn is_list_child_ref(r: &str) -> bool {
    r == format!("{COMMON_TYPES_PREFIX}ChildList")
        || r == format!("{COMMON_TYPES_ABS_PREFIX}ChildList")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChildRefKind {
    Single,
    List,
}

fn resolve_child_ref_kind(schema: &Value, catalog: Option<&Value>) -> Option<ChildRefKind> {
    let mut current = Some(schema);
    let mut seen_refs = BTreeSet::new();
    while let Some(node) = current {
        let ref_str = node.as_object()?.get("$ref")?.as_str()?;
        if is_single_child_ref(ref_str) {
            return Some(ChildRefKind::Single);
        }
        if is_list_child_ref(ref_str) {
            return Some(ChildRefKind::List);
        }
        if !seen_refs.insert(ref_str.to_owned()) {
            return None;
        }
        current = resolve_schema_ref(ref_str, catalog, None);
    }
    None
}

fn resolve_schema_chain<'a>(schema: &'a Value, catalog: Option<&'a Value>) -> Option<&'a Value> {
    let mut current = Some(schema);
    let mut seen_refs = BTreeSet::new();
    while let Some(node) = current {
        let obj = node.as_object()?;
        if let Some(ref_str) = obj.get("$ref").and_then(Value::as_str) {
            if is_single_child_ref(ref_str) || is_list_child_ref(ref_str) {
                return Some(node);
            }
            if !seen_refs.insert(ref_str.to_owned()) {
                return None;
            }
            current = resolve_schema_ref(ref_str, catalog, None);
        } else {
            return Some(node);
        }
    }
    None
}

fn is_component_id_array_schema(schema: &Value, catalog: Option<&Value>) -> bool {
    let Some(resolved) = resolve_schema_chain(schema, catalog) else {
        return false;
    };
    let Some(obj) = resolved.as_object() else {
        return false;
    };
    if obj.get("type").and_then(Value::as_str) == Some("array")
        && let Some(items) = obj.get("items")
        && items.is_object()
    {
        return resolve_child_ref_kind(items, catalog) == Some(ChildRefKind::Single);
    }
    false
}

enum ChildPropShape {
    Single,
    List,
    Nested(BTreeSet<String>),
}

fn merge_child_prop_shape(
    shape: Option<ChildPropShape>,
    next: Option<ChildPropShape>,
) -> Option<ChildPropShape> {
    match (shape, next) {
        (s, None) => s,
        (None, n) => n,
        (Some(ChildPropShape::Nested(mut a)), Some(ChildPropShape::Nested(b))) => {
            a.extend(b);
            Some(ChildPropShape::Nested(a))
        }
        (Some(s), Some(_)) => Some(s),
    }
}

fn find_nested_child_ref_keys(schema: &Value, catalog: Option<&Value>) -> Option<BTreeSet<String>> {
    let resolved = resolve_schema_chain(schema, catalog)?;
    let obj = resolved.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("array") {
        return None;
    }
    let items = obj.get("items").filter(|v| v.is_object())?;
    let item_schema = resolve_schema_chain(items, catalog)?;
    let (props, _) = collect_effective_properties(item_schema, catalog);
    let mut nested = BTreeSet::new();
    for (k, frags) in props {
        if child_prop_shape(&frags, catalog, false).is_some() {
            nested.insert(k);
        }
    }
    if nested.is_empty() {
        None
    } else {
        Some(nested)
    }
}

fn fragment_shape(
    fragment: &Value,
    catalog: Option<&Value>,
    allow_nested: bool,
) -> Option<ChildPropShape> {
    let kind = resolve_child_ref_kind(fragment, catalog);
    let mut shape = match kind {
        Some(ChildRefKind::Single) => Some(ChildPropShape::Single),
        Some(ChildRefKind::List) => Some(ChildPropShape::List),
        None if is_component_id_array_schema(fragment, catalog) => Some(ChildPropShape::List),
        None if allow_nested => {
            find_nested_child_ref_keys(fragment, catalog).map(ChildPropShape::Nested)
        }
        None => None,
    };
    if let Some(Value::Array(branches)) = fragment.as_object().and_then(|o| o.get("allOf")) {
        for branch in branches {
            if branch.is_object() {
                shape = merge_child_prop_shape(shape, fragment_shape(branch, catalog, allow_nested));
            }
        }
    }
    shape
}

fn child_prop_shape(
    fragments: &[&Value],
    catalog: Option<&Value>,
    allow_nested: bool,
) -> Option<ChildPropShape> {
    let mut shape = None;
    for fragment in fragments {
        shape = merge_child_prop_shape(shape, fragment_shape(fragment, catalog, allow_nested));
    }
    shape
}

/// Extracts schema-declared child reference properties from a component schema once at registration.
#[must_use]
pub fn extract_component_child_refs(
    schema: &Value,
    catalog: Option<&Value>,
) -> ComponentChildRefs {
    let mut single_refs = BTreeSet::new();
    let mut list_refs = BTreeSet::new();
    let mut nested_refs = BTreeMap::new();
    if !schema.is_object() {
        return ComponentChildRefs {
            single_refs,
            list_refs,
            nested_refs,
        };
    }
    let (props, _) = collect_effective_properties(schema, catalog);
    for (prop_name, frags) in props {
        if prop_name == "id" || prop_name == "component" {
            continue;
        }
        match child_prop_shape(&frags, catalog, true) {
            Some(ChildPropShape::Single) => {
                single_refs.insert(prop_name);
            }
            Some(ChildPropShape::List) => {
                list_refs.insert(prop_name);
            }
            Some(ChildPropShape::Nested(keys)) => {
                list_refs.insert(prop_name.clone());
                nested_refs.insert(prop_name, keys);
            }
            None => {}
        }
    }
    ComponentChildRefs {
        single_refs,
        list_refs,
        nested_refs,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedChildRef {
    pub child_id: String,
    pub pointer: String,
    pub field_path: String,
    pub via_template: bool,
    pub template_path: Option<String>,
    pub template_path_pointer: Option<String>,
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
        if let Some(Value::String(child_id)) = comp.get(key) {
            refs.push(ExtractedChildRef {
                child_id: child_id.clone(),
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
                            && let (Some(cid), Some(path)) = (
                                sub_obj.get("componentId").and_then(Value::as_str),
                                sub_obj.get("path").and_then(Value::as_str),
                            )
                        {
                            refs.push(ExtractedChildRef {
                                child_id: cid.to_owned(),
                                pointer: join_pointer(&sub_ptr, "componentId"),
                                field_path: format!("{key}[{idx}].{sub_key}.componentId"),
                                via_template: true,
                                template_path: Some(path.to_owned()),
                                template_path_pointer: Some(join_pointer(&sub_ptr, "path")),
                            });
                        }
                    }
                }
            }
        } else if let Some(obj) = val.as_object()
            && let (Some(cid), Some(path)) = (
                obj.get("componentId").and_then(Value::as_str),
                obj.get("path").and_then(Value::as_str),
            )
        {
            refs.push(ExtractedChildRef {
                child_id: cid.to_owned(),
                pointer: join_pointer(&prop_ptr, "componentId"),
                field_path: format!("{key}.componentId"),
                via_template: true,
                template_path: Some(path.to_owned()),
                template_path_pointer: Some(join_pointer(&prop_ptr, "path")),
            });
        }
    }

    refs
}

/// Entry in a surface topology map.
#[derive(Debug, Clone)]
pub struct TopologyEntry {
    pub comp: ComponentInstance,
    pub pointer: String,
    pub def: Option<RegisteredComponent>,
}

/// Collects all component IDs reachable from `start_id` via schema-declared child references.
#[must_use]
pub fn collect_reachable_component_ids(
    entries_by_id: &BTreeMap<String, TopologyEntry>,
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
        let Some(entry) = entries_by_id.get(&id) else {
            continue;
        };
        let Some(def) = &entry.def else {
            continue;
        };
        for r in extract_component_children(&entry.comp, &def.child_refs, &entry.pointer) {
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
    entries_by_id: &BTreeMap<String, TopologyEntry>,
) -> BTreeSet<String> {
    let mut roots = Vec::new();
    for entry in entries_by_id.values() {
        let Some(def) = &entry.def else {
            continue;
        };
        for r in extract_component_children(&entry.comp, &def.child_refs, &entry.pointer) {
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
        let Some(entry) = entries_by_id.get(&id) else {
            continue;
        };
        let Some(def) = &entry.def else {
            continue;
        };
        for r in extract_component_children(&entry.comp, &def.child_refs, &entry.pointer) {
            stack.push(r.child_id);
        }
    }
    reachable
}

/// Validates A2UI v1.0 surface component topology (root, self-ref, dangling ref, allowedParents/Children,
/// cycles, max depth <= 50, orphan reachability).
#[must_use]
pub fn validate_surface_topology(
    entries_by_id: &BTreeMap<String, TopologyEntry>,
    config: ValidationConfig,
    surface_id: Option<&str>,
    root_pointer: &str,
) -> Vec<A2uiMessageValidationError> {
    let mut errors = Vec::new();
    if entries_by_id.is_empty() {
        return errors;
    }

    let has_root = entries_by_id.contains_key("root");
    if !has_root && !config.allow_missing_root {
        errors.push(
            A2uiMessageValidationError::validation(
                AdmissionErrorCode::SchemaInvalid,
                root_pointer,
                "Missing root component: surface must contain a component with id \"root\"",
            )
            .with_surface_id(surface_id),
        );
    }

    let mut children_map: BTreeMap<String, Vec<ExtractedChildRef>> = BTreeMap::new();
    for (id, entry) in entries_by_id {
        let refs = entry
            .def
            .as_ref()
            .map(|d| extract_component_children(&entry.comp, &d.child_refs, &entry.pointer))
            .unwrap_or_default();

        let comp_name = component_type(&entry.comp).unwrap_or("");
        if id == "root"
            && let Some(allowed_parents) =
                entry.def.as_ref().and_then(|d| d.allowed_parents.as_ref())
            && !allowed_parents.iter().any(|p| p == "Surface")
        {
            errors.push(
                A2uiMessageValidationError::validation(
                    AdmissionErrorCode::SchemaInvalid,
                    &entry.pointer,
                    format!(
                        "Component \"{comp_name}\" (root) is not allowed inside parent \"Surface\""
                    ),
                )
                .with_surface_id(surface_id),
            );
        }

        for r in &refs {
            if r.child_id == *id {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        &r.pointer,
                        format!("Self-reference detected: component '{id}' references itself"),
                    )
                    .with_surface_id(surface_id),
                );
                continue;
            }
            let Some(target) = entries_by_id.get(&r.child_id) else {
                if !config.allow_dangling_references {
                    errors.push(
                        A2uiMessageValidationError::validation(
                            AdmissionErrorCode::SchemaInvalid,
                            &r.pointer,
                            format!(
                                "Dangling reference: component '{id}' references non-existent component '{}' in field '{}'",
                                r.child_id, r.field_path
                            ),
                        )
                        .with_surface_id(surface_id),
                    );
                }
                continue;
            };
            let target_type = component_type(&target.comp).unwrap_or("");
            if let Some(allowed_children) =
                entry.def.as_ref().and_then(|d| d.allowed_children.as_ref())
                && !allowed_children.iter().any(|c| c == target_type)
            {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        &r.pointer,
                        format!(
                            "Component '{comp_name}' ({id}) does not allow child component '{target_type}' ({})",
                            r.child_id
                        ),
                    )
                    .with_surface_id(surface_id),
                );
            }
            if let Some(allowed_parents) =
                target.def.as_ref().and_then(|d| d.allowed_parents.as_ref())
                && !allowed_parents.iter().any(|p| p == comp_name)
            {
                errors.push(
                    A2uiMessageValidationError::validation(
                        AdmissionErrorCode::SchemaInvalid,
                        &r.pointer,
                        format!(
                            "Component '{target_type}' ({}) is not allowed inside parent '{comp_name}' ({id})",
                            r.child_id
                        ),
                    )
                    .with_surface_id(surface_id),
                );
            }
        }

        children_map.insert(id.clone(), refs);
    }

    if !errors.is_empty() {
        return errors;
    }

    // Iterative cycle detection.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Visit {
        Visiting,
        Visited,
    }
    let mut state: BTreeMap<String, Visit> = BTreeMap::new();
    let mut start_order = Vec::new();
    if has_root {
        start_order.push("root".to_owned());
    }
    for id in entries_by_id.keys() {
        if id != "root" {
            start_order.push(id.clone());
        }
    }

    for start_id in start_order {
        if state.contains_key(&start_id) {
            continue;
        }
        let mut stack: Vec<(String, usize)> = vec![(start_id.clone(), 0)];
        state.insert(start_id, Visit::Visiting);

        while let Some((frame_id, next_idx)) = stack.last_mut() {
            let refs = children_map
                .get(frame_id.as_str())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if *next_idx >= refs.len() {
                let done_id = frame_id.clone();
                state.insert(done_id, Visit::Visited);
                stack.pop();
                continue;
            }
            let r = &refs[*next_idx];
            *next_idx += 1;
            if !entries_by_id.contains_key(&r.child_id) {
                continue;
            }
            match state.get(&r.child_id) {
                Some(Visit::Visiting) => {
                    errors.push(
                        A2uiMessageValidationError::validation(
                            AdmissionErrorCode::SchemaInvalid,
                            &r.pointer,
                            format!(
                                "Circular component reference detected: '{frame_id}' -> '{}' (Circular reference detected)",
                                r.child_id
                            ),
                        )
                        .with_surface_id(surface_id),
                    );
                    return errors;
                }
                Some(Visit::Visited) => {}
                None => {
                    let child = r.child_id.clone();
                    state.insert(child.clone(), Visit::Visiting);
                    stack.push((child, 0));
                }
            }
        }
    }

    // Iterative depth check + orphan reachability from root.
    if has_root {
        let mut reachable = BTreeSet::new();
        let mut max_depth_memo: BTreeMap<String, usize> = BTreeMap::new();
        let mut depth_stack: Vec<(String, usize)> = vec![("root".to_owned(), 0)];

        while let Some((id, depth)) = depth_stack.pop() {
            reachable.insert(id.clone());
            if depth > MAX_GLOBAL_DEPTH {
                let entry = &entries_by_id[&id];
                errors.push(
                    A2uiMessageValidationError::new(
                        A2uiErrorCategory::RecursionError,
                        AdmissionErrorCode::SchemaInvalid,
                        &entry.pointer,
                        format!(
                            "Global recursion limit exceeded: component depth > {MAX_GLOBAL_DEPTH}"
                        ),
                    )
                    .with_surface_id(surface_id),
                );
                return errors;
            }
            if max_depth_memo.get(&id).is_some_and(|&prev| prev >= depth) {
                continue;
            }
            max_depth_memo.insert(id.clone(), depth);
            if let Some(refs) = children_map.get(&id) {
                for r in refs.iter().rev() {
                    if entries_by_id.contains_key(&r.child_id) {
                        depth_stack.push((r.child_id.clone(), depth + 1));
                    }
                }
            }
        }

        if !config.allow_orphan_components {
            for (id, entry) in entries_by_id {
                if !reachable.contains(id) {
                    errors.push(
                        A2uiMessageValidationError::validation(
                            AdmissionErrorCode::SchemaInvalid,
                            &entry.pointer,
                            format!("Component '{id}' is not reachable from 'root'"),
                        )
                        .with_surface_id(surface_id),
                    );
                }
            }
        }
    }

    errors
}
