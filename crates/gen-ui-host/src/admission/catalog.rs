//! Thin Host catalog registration facade delegating strict A2UI v1.0 catalog compilation
//! directly to `gen_ui_core::catalog::register_v1_catalog`.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::admission::{RegisteredCatalog, RegisteredComponent};
use crate::error::AdmissionError;

/// Result of registering a catalog.
pub type RegisterCatalogResult = Result<RegisteredCatalog, Vec<AdmissionError>>;

impl RegisteredComponent {
    pub(crate) fn from_core(c: gen_ui_core::catalog::RegisteredComponent) -> Self {
        Self {
            catalog_id: c.catalog_id,
            name: c.name,
            schema: c.schema,
            host_bound: None,
            text_format: BTreeMap::new(),
            checkable: c.checkable,
            child_refs: c.child_refs,
            allowed_parents: c.allowed_parents,
            allowed_children: c.allowed_children,
            data_binding_props: c.data_binding_props,
            uri_props: c.uri_props,
            markdown_props: c.markdown_props,
            host_bound_data_prop: c.host_bound_data_prop,
        }
    }

    pub(crate) fn to_core(&self) -> gen_ui_core::catalog::RegisteredComponent {
        gen_ui_core::catalog::RegisteredComponent {
            catalog_id: self.catalog_id.clone(),
            name: self.name.clone(),
            schema: self.schema.clone(),
            checkable: self.checkable,
            child_refs: self.child_refs.clone(),
            data_binding_props: self.data_binding_props.clone(),
            uri_props: self.uri_props.clone(),
            markdown_props: self.markdown_props.clone(),
            host_bound_data_prop: self.host_bound_data_prop.clone(),
            allowed_parents: self.allowed_parents.clone(),
            allowed_children: self.allowed_children.clone(),
        }
    }
}

impl RegisteredCatalog {
    pub(crate) fn from_core(c: gen_ui_core::catalog::RegisteredCatalog) -> Self {
        Self {
            catalog_id: c.catalog_id,
            protocol_version: c.protocol_version,
            definition: c.definition,
            components: c
                .components
                .into_iter()
                .map(|(k, v)| (k, RegisteredComponent::from_core(v)))
                .collect(),
            functions: c.functions,
        }
    }

    pub(crate) fn to_core(&self) -> gen_ui_core::catalog::RegisteredCatalog {
        gen_ui_core::catalog::RegisteredCatalog {
            catalog_id: self.catalog_id.clone(),
            protocol_version: self.protocol_version.clone(),
            definition: self.definition.clone(),
            components: self
                .components
                .iter()
                .map(|(k, v)| (k.clone(), v.to_core()))
                .collect(),
            functions: self.functions.clone(),
        }
    }
}

pub(crate) fn build_core_catalog_registry(
    catalogs: &BTreeMap<String, RegisteredCatalog>,
) -> gen_ui_core::CatalogRegistry {
    let map: BTreeMap<String, gen_ui_core::catalog::RegisteredCatalog> = catalogs
        .iter()
        .map(|(k, v)| (k.clone(), v.to_core()))
        .collect();
    gen_ui_core::CatalogRegistry::from(map)
}

/// Registers and strictly validates an A2UI v1.0 catalog definition via
/// `gen_ui_core::catalog::register_v1_catalog`, attaching Host-profile extension slots
/// populated by [`crate::host_binding::register_catalog`].
pub fn register_v1_catalog(raw_catalog: &Value) -> RegisterCatalogResult {
    gen_ui_core::catalog::register_v1_catalog(raw_catalog)
        .map(RegisteredCatalog::from_core)
        .map_err(|errs| errs.into_iter().map(AdmissionError::from_core).collect())
}
