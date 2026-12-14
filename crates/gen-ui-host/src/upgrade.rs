//! Renderer upgrade projection and `UpgradeRequired` block substitution (ADR-068 D2 & D4).

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::admission::topology::extract_component_children;
use crate::admission::{
    ComponentInstance, RegisteredCatalog, cmp_utf16, component_catalog_id, component_id,
    component_type,
};
use crate::host_binding::HostBoundIdentity;
use crate::presentation::DEFAULT_LAYOUT_COMPONENTS;

pub const DEFAULT_STANDARD_CATALOG_ID: &str = "aimpact-inc/gen-ui/standard/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockStatus {
    Ready,
    Partial,
    Empty,
    Degraded,
    Failed,
}

impl BlockStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Partial => "partial",
            Self::Empty => "empty",
            Self::Degraded => "degraded",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2uiCreateSurfaceBody {
    pub surface_id: String,
    pub catalog_id: String,
    pub send_data_model: bool,
    pub components: Vec<Value>,
    pub data_model: A2uiProjectedDataModel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct A2uiProjectedDataModel {
    pub bindings: Map<String, Value>,
    pub status: BTreeMap<String, BlockStatus>,
    pub ui: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2uiCreateSurfaceMessage {
    pub version: String,
    pub create_surface: A2uiCreateSurfaceBody,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpgradeReason {
    UnknownItemCatalog,
    UnknownLayoutCatalog,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RendererReadEnvelope {
    #[serde(rename_all = "camelCase")]
    Surface {
        rev: u64,
        substituted_blocks: Vec<String>,
        create_surface: Box<A2uiCreateSurfaceMessage>,
    },
    #[serde(rename_all = "camelCase")]
    UpgradeRequired {
        scope: String,
        reason: UpgradeReason,
        missing_catalog_ids: Vec<String>,
    },
}

pub struct ProjectSurfaceInput<'a> {
    pub item_id: &'a str,
    pub rev: u64,
    pub default_catalog_id: &'a str,
    pub standard_catalog_id: Option<&'a str>,
    pub components: &'a [ComponentInstance],
    pub bindings: &'a BTreeMap<String, Value>,
    pub host_bound_by_component_id: &'a BTreeMap<String, HostBoundIdentity>,
    pub status_by_component_id: &'a BTreeMap<String, BlockStatus>,
    pub ui_initial: &'a Value,
    pub catalogs: Option<&'a BTreeMap<String, RegisteredCatalog>>,
    pub layout_components: Option<&'a BTreeSet<String>>,
}

fn component_has_layout_children(
    comp: &ComponentInstance,
    cat_id: &str,
    catalogs: Option<&BTreeMap<String, RegisteredCatalog>>,
) -> bool {
    let Some(cname) = component_type(comp) else {
        return false;
    };
    let Some(def) = catalogs
        .and_then(|m| m.get(cat_id))
        .and_then(|c| c.components.get(cname))
    else {
        return false;
    };
    extract_component_children(comp, &def.child_refs, "")
        .iter()
        .any(|r| r.field_path != "citations" && !r.field_path.starts_with("citations["))
}

/// Projects a committed Host surface item against a renderer's declared `supported_catalog_ids`.
#[must_use]
pub fn project_surface_for_renderer(
    input: &ProjectSurfaceInput<'_>,
    supported_catalog_ids: &BTreeSet<String>,
) -> RendererReadEnvelope {
    let standard_catalog_id = input
        .standard_catalog_id
        .unwrap_or(DEFAULT_STANDARD_CATALOG_ID);
    let default_layout: BTreeSet<String> = DEFAULT_LAYOUT_COMPONENTS
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let layout_components = input.layout_components.unwrap_or(&default_layout);

    if !supported_catalog_ids.contains(input.default_catalog_id) {
        return RendererReadEnvelope::UpgradeRequired {
            scope: "envelope".to_owned(),
            reason: UpgradeReason::UnknownItemCatalog,
            missing_catalog_ids: vec![input.default_catalog_id.to_owned()],
        };
    }

    let mut unknown_layout_catalogs: BTreeSet<String> = BTreeSet::new();
    let mut unknown_domain_block_catalogs: BTreeSet<String> = BTreeSet::new();

    for comp in input.components {
        let cat_id = component_catalog_id(comp, input.default_catalog_id);
        if supported_catalog_ids.contains(cat_id) {
            continue;
        }
        let cid = component_id(comp).unwrap_or("");
        let cname = component_type(comp).unwrap_or("");
        let is_hb = input.host_bound_by_component_id.contains_key(cid);
        let is_root_or_layout = cid == "root"
            || !is_hb
            || layout_components.contains(cname)
            || layout_components.contains(&format!("{cat_id}#{cname}"))
            || component_has_layout_children(comp, cat_id, input.catalogs);

        if is_root_or_layout {
            unknown_layout_catalogs.insert(cat_id.to_owned());
        } else {
            unknown_domain_block_catalogs.insert(cat_id.to_owned());
        }
    }

    if !unknown_layout_catalogs.is_empty() {
        let mut missing: Vec<String> = unknown_layout_catalogs.into_iter().collect();
        missing.sort_by(|a, b| cmp_utf16(a, b));
        return RendererReadEnvelope::UpgradeRequired {
            scope: "envelope".to_owned(),
            reason: UpgradeReason::UnknownLayoutCatalog,
            missing_catalog_ids: missing,
        };
    }

    if !unknown_domain_block_catalogs.is_empty()
        && !supported_catalog_ids.contains(standard_catalog_id)
    {
        let mut domain_sorted: Vec<String> = unknown_domain_block_catalogs.into_iter().collect();
        domain_sorted.sort_by(|a, b| cmp_utf16(a, b));
        let mut missing = Vec::with_capacity(1 + domain_sorted.len());
        missing.push(standard_catalog_id.to_owned());
        missing.extend(domain_sorted);
        return RendererReadEnvelope::UpgradeRequired {
            scope: "envelope".to_owned(),
            reason: UpgradeReason::UnknownItemCatalog,
            missing_catalog_ids: missing,
        };
    }

    let mut substituted_blocks = Vec::new();
    let mut substituted_ids = BTreeSet::new();
    let mut projected_components = Vec::with_capacity(input.components.len());

    for comp in input.components {
        let cat_id = component_catalog_id(comp, input.default_catalog_id);
        if supported_catalog_ids.contains(cat_id) {
            projected_components.push(Value::Object(comp.clone()));
        } else {
            let cid = component_id(comp).unwrap_or("").to_owned();
            let cname = component_type(comp).unwrap_or("").to_owned();
            substituted_blocks.push(cid.clone());
            substituted_ids.insert(cid.clone());
            let mut fallback = Map::new();
            fallback.insert("id".to_owned(), Value::String(cid));
            fallback.insert(
                "component".to_owned(),
                Value::String("UpgradeRequired".to_owned()),
            );
            fallback.insert(
                "@catalogId".to_owned(),
                Value::String(standard_catalog_id.to_owned()),
            );
            fallback.insert(
                "missingCatalogId".to_owned(),
                Value::String(cat_id.to_owned()),
            );
            fallback.insert("missingComponent".to_owned(), Value::String(cname));
            if let Some(vw) = comp.get("visibleWhen") {
                fallback.insert("visibleWhen".to_owned(), vw.clone());
            }
            projected_components.push(Value::Object(fallback));
        }
    }

    let mut surviving_bindings = BTreeSet::new();
    for (comp_id, ident) in input.host_bound_by_component_id {
        if !substituted_ids.contains(comp_id) {
            surviving_bindings.insert(ident.binding_name.clone());
        }
    }

    let mut bindings_obj = Map::new();
    for (name, snapshot_root) in input.bindings {
        if surviving_bindings.contains(name) {
            bindings_obj.insert(name.clone(), snapshot_root.clone());
        }
    }

    let mut status_obj = BTreeMap::new();
    for (key, &status) in input.status_by_component_id {
        if !substituted_ids.contains(key) {
            status_obj.insert(key.clone(), status);
        }
    }

    RendererReadEnvelope::Surface {
        rev: input.rev,
        substituted_blocks,
        create_surface: Box::new(A2uiCreateSurfaceMessage {
            version: "1.0".to_owned(),
            create_surface: A2uiCreateSurfaceBody {
                surface_id: format!("{}.r{}", input.item_id, input.rev),
                catalog_id: input.default_catalog_id.to_owned(),
                send_data_model: false,
                components: projected_components,
                data_model: A2uiProjectedDataModel {
                    bindings: bindings_obj,
                    status: status_obj,
                    ui: input.ui_initial.clone(),
                },
            },
        }),
    }
}
