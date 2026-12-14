//! Thin Host topology facade delegating child-reference extraction, reachability queries, and
//! surface topology validation directly to `gen_ui_core::topology` and `gen_ui_core::catalog`.

use std::collections::{BTreeMap, BTreeSet};

use gen_ui_core::catalog::ComponentChildRefs;
use gen_ui_core::policy::{AdmissionPolicy, ValidationConfig};
use gen_ui_core::topology::TopologyNode;

use crate::admission::{ComponentInstance, RegisteredComponent};
use crate::error::A2uiMessageValidationError;

pub use gen_ui_core::catalog::extract_component_child_refs;
pub use gen_ui_core::topology::ExtractedChildRef;

/// Extracts every child component reference declared by `comp` according to `child_refs`.
#[must_use]
pub fn extract_component_children(
    comp: &ComponentInstance,
    child_refs: &ComponentChildRefs,
    comp_pointer: &str,
) -> Vec<ExtractedChildRef> {
    gen_ui_core::topology::extract_component_children_from_map(comp, child_refs, comp_pointer)
}

/// Entry in a surface topology map.
#[derive(Debug, Clone)]
pub struct TopologyEntry {
    pub comp: ComponentInstance,
    pub pointer: String,
    pub def: Option<RegisteredComponent>,
}

impl TopologyEntry {
    fn as_core_node(&self) -> TopologyNode<'_> {
        TopologyNode {
            comp: &self.comp,
            pointer: &self.pointer,
            child_refs: self.def.as_ref().map(|d| &d.child_refs),
            allowed_parents: self.def.as_ref().and_then(|d| d.allowed_parents.as_deref()),
            allowed_children: self.def.as_ref().and_then(|d| d.allowed_children.as_deref()),
            def: None,
            catalog_doc: None,
        }
    }
}

fn borrow_nodes(entries_by_id: &BTreeMap<String, TopologyEntry>) -> BTreeMap<String, TopologyNode<'_>> {
    entries_by_id
        .iter()
        .map(|(k, v)| (k.clone(), v.as_core_node()))
        .collect()
}

/// Collects all component IDs reachable from `start_id` via schema-declared child references.
#[must_use]
pub fn collect_reachable_component_ids(
    entries_by_id: &BTreeMap<String, TopologyEntry>,
    start_id: &str,
    exclude_fields: Option<&BTreeSet<String>>,
) -> BTreeSet<String> {
    let nodes = borrow_nodes(entries_by_id);
    gen_ui_core::topology::collect_reachable_component_ids(&nodes, start_id, exclude_fields)
}

/// Collects all component IDs reachable from any `ChildList` template in the surface.
#[must_use]
pub fn collect_template_reachable_ids(
    entries_by_id: &BTreeMap<String, TopologyEntry>,
) -> BTreeSet<String> {
    let nodes = borrow_nodes(entries_by_id);
    gen_ui_core::topology::collect_template_reachable_ids(&nodes)
}

/// Validates A2UI v1.0 surface component topology (root, self-ref, dangling ref,
/// `allowedParents`/`allowedChildren`, cycles, max depth <= 50, orphan reachability) via
/// `gen_ui_core::topology::validate_surface_topology_nodes`.
#[must_use]
pub fn validate_surface_topology(
    entries_by_id: &BTreeMap<String, TopologyEntry>,
    config: ValidationConfig,
    surface_id: Option<&str>,
    root_pointer: &str,
) -> Vec<A2uiMessageValidationError> {
    let nodes = borrow_nodes(entries_by_id);
    let policy = AdmissionPolicy::a2ui_default();
    gen_ui_core::topology::validate_surface_topology_nodes(
        &nodes,
        config,
        &policy,
        surface_id,
        root_pointer,
        false,
    )
    .into_iter()
    .map(A2uiMessageValidationError::from_core)
    .collect()
}
