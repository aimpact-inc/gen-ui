//! Hybrid `CatalogRegistry` supporting native Rust domain catalogs (Zero-QuickJS)
//! and TSX leaf domain catalogs via NSH 0.10 `Renderer<LeafRenderProps>` (ADR-0001 D5).
//!
//! Version 1 TSX catalog boundary:
//! - Strictly leaf domain components only (no recursive `Rust -> TSX -> Rust` container trees).
//! - Any TSX component whose catalog schema declares child-reference slots (`single_refs`,
//!   `list_refs`, or `nested_refs`) is rejected fail-closed at registration time.
//! - Native Rust catalogs (`standard`, `excelrs`, future `fin-ui`) render directly to NSH
//!   `AnyElement` with zero JS overhead.

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use gen_ui_core::{
    AdmissionPolicy, CatalogRegistry as CoreCatalogRegistry, CoreError, ErrorCode,
    RegisteredCatalog, RegisteredComponent, register_v1_catalog,
};
use nsh_core::{JsonValue, element::Style, prelude::*};
use serde_json::Value;

use crate::types::{DesignRecipe, LeafAccessibility, StandardStrings, SurfaceDiagnosticEvent};

/// Canonical catalog ID of the `gen-ui` standard catalog.
pub const STANDARD_CATALOG_ID: &str = "aimpact-inc/gen-ui/standard/v1";

/// Embedded standard catalog definition (`catalogs/standard/catalog.json`).
pub const STANDARD_CATALOG_JSON: &str = include_str!("../assets/standard.catalog.json");

static PARSED_STANDARD_CATALOG: LazyLock<RegisteredCatalog> = LazyLock::new(|| {
    let raw: Value = serde_json::from_str(STANDARD_CATALOG_JSON)
        .expect("embedded standard.catalog.json must be valid JSON");
    register_v1_catalog(&raw)
        .expect("embedded standard.catalog.json must register against gen-ui-core")
});

/// Returns the pre-compiled standard catalog metadata (`aimpact-inc/gen-ui/standard/v1`).
#[must_use]
pub fn standard_catalog_definition() -> &'static RegisteredCatalog {
    &PARSED_STANDARD_CATALOG
}

/// Callback interface passed to native Rust catalog component renderers.
pub struct NativeRenderContext<'a> {
    pub bot_id: &'a str,
    pub item_key: &'a str,
    pub surface_id: &'a str,
    pub rev: u64,
    pub catalog_id: &'a str,
    pub component_id: &'a str,
    pub component_type: &'a str,
    pub test_id: &'a str,
    pub data_path: &'a str,
    /// Resolved component properties (all `@path` and `@call` evaluated by `gen-ui-core`).
    pub props: &'a Value,
    /// Raw component JSON instance (for reading `@path` binding specs and `visibleWhen`).
    pub raw: &'a Value,
    /// Resolved A2UI `@accessibility` attributes.
    pub accessibility: &'a LeafAccessibility,
    /// Localized strings supplied to the surface.
    pub strings: &'a StandardStrings,
    /// Live `<GenUiSurface designRecipe={...} />`. Read it inside a style closure to restyle in
    /// place; a read in the renderer body re-renders this component alone when it changes.
    pub design_recipe: Prop<Option<DesignRecipe>>,
    /// Live `<GenUiSurface cardClass={...} />` (same reactivity as `design_recipe`).
    pub card_class: Prop<Option<SharedString>>,
    /// Live `<GenUiSurface cardStyle={...} />` (same reactivity as `design_recipe`).
    pub card_style: Prop<Style>,
    /// Host `actionsEnabled` prop; when `false`, `dispatch_action` is refused.
    pub actions_enabled: Prop<bool>,
    /// Component schema from the registered catalog (for `textFormat` etc.).
    pub schema: Option<&'a Value>,
    /// Render a single child component ID (recursive native container helper).
    pub render_child: &'a dyn Fn(&str, &str, Option<usize>) -> AnyElement,
    /// Render a `ChildList` prop value (`string[]` or `{ componentId, path }` template).
    pub render_child_list: &'a dyn Fn(&Value) -> Vec<AnyElement>,
    /// Read reader state for this component.
    pub reader_value: &'a dyn Fn() -> Option<Value>,
    /// Write reader state for this component.
    pub set_reader_value: &'a dyn Fn(Value),
    /// Write a two-way bound prop (`@path`) into the surface Data Model and `/ui` draft.
    pub write_binding_prop: &'a dyn Fn(&str, Value) -> bool,
    /// Dispatch a component action (`action` prop name or explicit event name + context).
    /// Owned, so a clone can move into a press handler.
    pub dispatch_action: Rc<dyn Fn(&str)>,
    /// Open an external link via host `onOpenLink` event. Owned, so a clone can move into a
    /// press handler.
    pub open_link: Rc<dyn Fn(&str)>,
    /// Emit a diagnostic event (`onDiagnostic`). Owned, so a clone can move into a press handler.
    pub emit_diagnostic: Rc<dyn Fn(SurfaceDiagnosticEvent)>,
    /// Whether this component has already been accepted by the Host (in `projection.acceptedActions`).
    pub is_accepted: &'a dyn Fn() -> bool,
}

/// Native Rust component renderer closure (zero JS).
///
/// `Err(message)` draws the surface's component fallback (`render_fallback`, or the default
/// failed line) in place of this component alone, with the same `ComponentFallbackProps` and
/// `COMPONENT_ERROR` diagnostic as a TSX leaf's `ctx.reportError`. The next render that returns
/// `Ok` replaces the fallback.
pub type NativeComponentRenderer =
    Arc<dyn Fn(&NativeRenderContext<'_>) -> Result<AnyElement, String> + Send + Sync>;

/// How a registered catalog component is rendered.
#[derive(Clone)]
pub enum ComponentImplKind {
    /// Native Rust renderer (zero JS overhead; may be a container or leaf).
    Native(NativeComponentRenderer),
    /// Built-in standard catalog component handled by `standard_catalog.rs`.
    BuiltinStandard,
    /// Hybrid TSX leaf component rendered across NSH `Renderer<LeafRenderProps>`.
    TsxLeaf,
}

impl std::fmt::Debug for ComponentImplKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Native(_) => f.write_str("ComponentImplKind::Native(..)"),
            Self::BuiltinStandard => f.write_str("ComponentImplKind::BuiltinStandard"),
            Self::TsxLeaf => f.write_str("ComponentImplKind::TsxLeaf"),
        }
    }
}

/// A catalog registered inside [`RustCatalogRegistry`].
#[derive(Clone, Debug)]
pub struct CatalogEntry {
    pub definition: RegisteredCatalog,
    pub components: BTreeMap<String, ComponentImplKind>,
}

/// Native Rust & hybrid TSX leaf catalog registry.
#[derive(Clone, Debug)]
pub struct RustCatalogRegistry {
    core: CoreCatalogRegistry,
    entries: BTreeMap<String, CatalogEntry>,
    order: Vec<String>,
    policy: AdmissionPolicy,
}

impl Default for RustCatalogRegistry {
    fn default() -> Self {
        Self::with_standard()
    }
}

impl RustCatalogRegistry {
    /// Creates an empty registry (no catalogs installed yet).
    #[must_use]
    pub fn empty() -> Self {
        Self {
            core: CoreCatalogRegistry::new(),
            entries: BTreeMap::new(),
            order: Vec::new(),
            policy: AdmissionPolicy::a2ui_default(),
        }
    }

    /// Creates a registry with the native Rust standard catalog (`aimpact-inc/gen-ui/standard/v1`) registered.
    #[must_use]
    pub fn with_standard() -> Self {
        let mut reg = Self::empty();
        reg.register_standard();
        reg
    }

    /// Registers the native Rust standard catalog (`aimpact-inc/gen-ui/standard/v1`).
    /// Idempotent if already registered.
    pub fn register_standard(&mut self) -> &mut Self {
        if self.entries.contains_key(STANDARD_CATALOG_ID) {
            return self;
        }
        let def = standard_catalog_definition().clone();
        let components = def
            .components
            .keys()
            .map(|name| (name.clone(), ComponentImplKind::BuiltinStandard))
            .collect();
        self.core.insert(def.clone());
        self.order.push(def.catalog_id.clone());
        self.entries.insert(
            def.catalog_id.clone(),
            CatalogEntry {
                definition: def,
                components,
            },
        );
        self
    }

    /// Sets the `AdmissionPolicy` enforced when mounting surfaces and writing bindings.
    pub fn set_policy(&mut self, policy: AdmissionPolicy) -> &mut Self {
        self.policy = policy;
        self
    }

    /// Returns the active `AdmissionPolicy`.
    #[must_use]
    pub fn policy(&self) -> &AdmissionPolicy {
        &self.policy
    }

    /// Registers a native Rust domain catalog (Zero-QuickJS; e.g. `fin-ui` or custom Rust components).
    ///
    /// Fails closed if `definition` is invalid A2UI v1.0, `catalogId` is already registered,
    /// or `renderers` does not match the catalog's declared component set.
    pub fn register_native_catalog(
        &mut self,
        definition_json: &Value,
        renderers: BTreeMap<String, NativeComponentRenderer>,
    ) -> Result<(), Vec<CoreError>> {
        let compiled = register_v1_catalog(definition_json)?;
        if self.entries.contains_key(&compiled.catalog_id) {
            return Err(vec![CoreError::validation(
                ErrorCode::DuplicateComponentId,
                "/catalogId",
                format!("Catalog '{}' is already registered", compiled.catalog_id),
            )]);
        }
        let declared: BTreeSet<&str> = compiled.components.keys().map(String::as_str).collect();
        let provided: BTreeSet<&str> = renderers.keys().map(String::as_str).collect();
        if declared != provided {
            let missing: Vec<&str> = declared.difference(&provided).copied().collect();
            let undeclared: Vec<&str> = provided.difference(&declared).copied().collect();
            return Err(vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/components",
                format!(
                    "Native catalog '{}' implementations do not match definition: missing={missing:?}, undeclared={undeclared:?}",
                    compiled.catalog_id
                ),
            )]);
        }
        let components = renderers
            .into_iter()
            .map(|(k, v)| (k, ComponentImplKind::Native(v)))
            .collect();
        self.core.insert(compiled.clone());
        self.order.push(compiled.catalog_id.clone());
        self.entries.insert(
            compiled.catalog_id.clone(),
            CatalogEntry {
                definition: compiled,
                components,
            },
        );
        Ok(())
    }

    /// Registers a hybrid TSX leaf catalog (v1 boundary: leaf components only).
    ///
    /// Enforces ADR-0001 D5:
    /// - Rejects any TSX component declaring child-reference slots (`Child`, `ChildList`, nested refs),
    ///   so recursive `Rust -> TSX -> Rust` container trees cannot cross FFI.
    /// - Rejects JS catalog functions across FFI (expression evaluation stays strictly in Rust).
    pub fn register_tsx_leaf_catalog(
        &mut self,
        definition_json: &Value,
        leaf_components: &[String],
    ) -> Result<(), Vec<CoreError>> {
        let compiled = register_v1_catalog(definition_json)?;
        if self.entries.contains_key(&compiled.catalog_id) {
            return Err(vec![CoreError::validation(
                ErrorCode::DuplicateComponentId,
                "/catalogId",
                format!("Catalog '{}' is already registered", compiled.catalog_id),
            )]);
        }
        if !compiled.functions.is_empty() {
            return Err(vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/functions",
                format!(
                    "Hybrid TSX leaf catalog '{}' cannot register JS functions across FFI (v1 boundary)",
                    compiled.catalog_id
                ),
            )]);
        }

        let declared: BTreeSet<&str> = compiled.components.keys().map(String::as_str).collect();
        let provided: BTreeSet<&str> = leaf_components.iter().map(String::as_str).collect();
        if declared != provided {
            let missing: Vec<&str> = declared.difference(&provided).copied().collect();
            let undeclared: Vec<&str> = provided.difference(&declared).copied().collect();
            return Err(vec![CoreError::validation(
                ErrorCode::SchemaInvalid,
                "/components",
                format!(
                    "TSX leaf catalog '{}' components do not match definition: missing={missing:?}, undeclared={undeclared:?}",
                    compiled.catalog_id
                ),
            )]);
        }

        // Enforce v1 leaf-only invariant: no container child slots in TSX leaf components.
        let mut errors = Vec::new();
        for (name, comp) in &compiled.components {
            if has_child_slots(comp) {
                errors.push(CoreError::validation(
                    ErrorCode::SchemaInvalid,
                    format!("/components/{name}"),
                    format!(
                        "TSX hybrid component '{name}' in catalog '{}' declares child-reference slots; v1 TSX hybrid catalogs support leaf components only (containers stay in Rust)",
                        compiled.catalog_id
                    ),
                ));
            }
        }
        if !errors.is_empty() {
            return Err(errors);
        }

        let components = leaf_components
            .iter()
            .map(|name| (name.clone(), ComponentImplKind::TsxLeaf))
            .collect();
        self.core.insert(compiled.clone());
        self.order.push(compiled.catalog_id.clone());
        self.entries.insert(
            compiled.catalog_id.clone(),
            CatalogEntry {
                definition: compiled,
                components,
            },
        );
        Ok(())
    }

    /// Supported catalog IDs in registration order.
    #[must_use]
    pub fn supported_catalog_ids(&self) -> Vec<String> {
        self.order.clone()
    }

    /// Underlying `gen-ui-core` registry for validation.
    #[must_use]
    pub fn core_registry(&self) -> &CoreCatalogRegistry {
        &self.core
    }

    /// Looks up a component's implementation kind and schema.
    #[must_use]
    pub fn lookup(
        &self,
        catalog_id: &str,
        component_type: &str,
    ) -> Option<(&ComponentImplKind, Option<&RegisteredComponent>)> {
        let entry = self.entries.get(catalog_id)?;
        let kind = entry.components.get(component_type)?;
        let meta = entry.definition.components.get(component_type);
        Some((kind, meta))
    }
}

fn has_child_slots(comp: &RegisteredComponent) -> bool {
    !comp.child_refs.single_refs.is_empty()
        || !comp.child_refs.list_refs.is_empty()
        || !comp.child_refs.nested_refs.is_empty()
}

// --- Opaque Registry Handle Store (for Rust & TSX `#[class]`) ---------------

static NEXT_REG_ID: AtomicU64 = AtomicU64::new(1);

static CATALOG_REGISTRIES: LazyLock<Mutex<BTreeMap<String, Arc<Mutex<RustCatalogRegistry>>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

fn allocate_registry(reg: RustCatalogRegistry) -> (SharedString, Arc<Mutex<RustCatalogRegistry>>) {
    let n = NEXT_REG_ID.fetch_add(1, Ordering::Relaxed);
    let id = format!("cat-{n}");
    let inner = Arc::new(Mutex::new(reg));
    if let Ok(mut map) = CATALOG_REGISTRIES.lock() {
        map.insert(id.clone(), Arc::clone(&inner));
    }
    (SharedString::from(id), inner)
}

fn remove_registry(id: &str) {
    if let Ok(mut map) = CATALOG_REGISTRIES.lock() {
        map.remove(id);
    }
}

/// Looks up a registered `RustCatalogRegistry` snapshot by opaque ID.
#[must_use]
pub(crate) fn snapshot_registry(id: &str) -> Option<RustCatalogRegistry> {
    let entry = CATALOG_REGISTRIES.lock().ok()?.get(id).cloned()?;
    let reg = entry.lock().ok()?.clone();
    Some(reg)
}

/// Cloneable Rust handle owning a [`RustCatalogRegistry`] entry in the renderer registry table.
#[derive(Debug, Clone)]
pub struct CatalogRegistryHandle {
    inner: Arc<CatalogRegistryHandleInner>,
}

#[derive(Debug)]
struct CatalogRegistryHandleInner {
    id: SharedString,
    registry: Arc<Mutex<RustCatalogRegistry>>,
}

impl Drop for CatalogRegistryHandleInner {
    fn drop(&mut self) {
        remove_registry(&self.id);
    }
}

impl Default for CatalogRegistryHandle {
    fn default() -> Self {
        Self::with_standard()
    }
}

impl CatalogRegistryHandle {
    /// Creates an empty catalog registry handle.
    #[must_use]
    pub fn empty() -> Self {
        let (id, registry) = allocate_registry(RustCatalogRegistry::empty());
        Self {
            inner: Arc::new(CatalogRegistryHandleInner { id, registry }),
        }
    }

    /// Creates a catalog registry handle preloaded with the native Rust standard catalog.
    #[must_use]
    pub fn with_standard() -> Self {
        let (id, registry) = allocate_registry(RustCatalogRegistry::with_standard());
        Self {
            inner: Arc::new(CatalogRegistryHandleInner { id, registry }),
        }
    }

    /// Opaque registry ID passed to `<GenUiSurface catalogRegistryId={...} />`.
    #[must_use]
    pub fn id(&self) -> SharedString {
        self.inner.id.clone()
    }

    /// Mutates the underlying [`RustCatalogRegistry`].
    pub fn with_mut<R>(&self, f: impl FnOnce(&mut RustCatalogRegistry) -> R) -> R {
        let mut guard = self.inner.registry.lock().expect("catalog registry lock");
        f(&mut guard)
    }

    /// Reads a clone of the underlying [`RustCatalogRegistry`].
    #[must_use]
    pub fn snapshot(&self) -> RustCatalogRegistry {
        self.inner
            .registry
            .lock()
            .expect("catalog registry lock")
            .clone()
    }
}

/// Hybrid `CatalogRegistry` exposed to TSX as an NSH 0.10 `#[class]`.
///
/// Preloads the native Rust standard catalog (`aimpact-inc/gen-ui/standard/v1`) and lets
/// TSX apps register leaf domain catalogs (for example `nsh-dev-ui`'s `CodeSample`).
#[class]
#[derive(Debug)]
pub struct NativeCatalogRegistry {
    handle: CatalogRegistryHandle,
}

impl Default for NativeCatalogRegistry {
    fn default() -> Self {
        Self::new()
    }
}

#[class]
impl NativeCatalogRegistry {
    /// Creates a registry with the native Rust standard catalog pre-registered.
    pub fn new() -> Self {
        Self {
            handle: CatalogRegistryHandle::with_standard(),
        }
    }

    /// Returns the opaque registry ID to pass to `<GenUiSurface catalogRegistryId={...} />`.
    pub fn id(&self) -> SharedString {
        self.handle.id()
    }

    /// Registers a hybrid TSX leaf catalog (rejects containers with child slots and JS functions).
    pub fn register_tsx_leaf_catalog(
        &mut self,
        definition: JsonValue,
        leaf_components: Vec<SharedString>,
    ) -> Result<(), String> {
        let names: Vec<String> = leaf_components.into_iter().map(|s| s.to_string()).collect();
        self.handle
            .with_mut(|reg| reg.register_tsx_leaf_catalog(&definition, &names))
            .map_err(|errs| {
                errs.into_iter()
                    .map(|e| format!("{}: {}", e.pointer, e.message))
                    .collect::<Vec<_>>()
                    .join("; ")
            })
    }

    /// Sets a named `AdmissionPolicy` profile (`"default_a2ui"`, `"excelrs_strict"`, or `"host_bound_genui"`).
    pub fn set_policy_profile(&mut self, profile: SharedString) -> Result<(), String> {
        let policy = AdmissionPolicy::from_profile_name(&profile)
            .ok_or_else(|| format!("Unknown AdmissionPolicy profile '{profile}'"))?;
        self.handle.with_mut(|reg| {
            reg.set_policy(policy);
        });
        Ok(())
    }

    /// Returns the supported `catalogId`s in registration order.
    pub fn supported_catalog_ids(&self) -> Vec<SharedString> {
        self.handle
            .snapshot()
            .supported_catalog_ids()
            .into_iter()
            .map(SharedString::from)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::json;

    use super::*;

    #[test]
    fn embedded_standard_catalog_matches_repo_truth() {
        let repo_catalog =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../catalogs/standard/catalog.json");
        if repo_catalog.exists() {
            let truth = std::fs::read_to_string(&repo_catalog).expect("read repo catalog.json");
            assert_eq!(
                STANDARD_CATALOG_JSON, truth,
                "crates/gen-ui-nsh/assets/standard.catalog.json drifted from catalogs/standard/catalog.json"
            );
        }
        assert_eq!(
            standard_catalog_definition().catalog_id,
            STANDARD_CATALOG_ID
        );
        assert_eq!(standard_catalog_definition().components.len(), 24);
    }

    #[test]
    fn tsx_leaf_catalog_accepts_code_sample_and_rejects_containers() {
        let mut reg = RustCatalogRegistry::with_standard();
        let dev_catalog = json!({
            "protocolVersion": "1.0",
            "catalogId": "aimpact-inc/nsh-dev-ui/v1",
            "components": {
                "CodeSample": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "CodeSample" },
                        "sourceCode": { "type": "string" },
                        "codeLanguage": { "type": "string" }
                    },
                    "required": ["component", "sourceCode"]
                }
            }
        });
        reg.register_tsx_leaf_catalog(&dev_catalog, &["CodeSample".to_owned()])
            .expect("leaf CodeSample must register");
        assert!(matches!(
            reg.lookup("aimpact-inc/nsh-dev-ui/v1", "CodeSample"),
            Some((ComponentImplKind::TsxLeaf, Some(_)))
        ));

        // Container with child slot must be rejected fail-closed at registration.
        let bad_container = json!({
            "protocolVersion": "1.0",
            "catalogId": "example.org/bad-tsx-container/v1",
            "components": {
                "Box": {
                    "type": "object",
                    "properties": {
                        "component": { "const": "Box" },
                        "child": { "$ref": "common_types.json#/$defs/Child" }
                    },
                    "required": ["component", "child"]
                }
            }
        });
        let err = reg
            .register_tsx_leaf_catalog(&bad_container, &["Box".to_owned()])
            .expect_err("TSX container with child slot must be rejected");
        assert!(err[0].message.contains("leaf components only"));
    }

    #[test]
    fn set_policy_profile_accepts_canonical_names_and_rejects_unknown() {
        let mut reg = NativeCatalogRegistry::new();
        for canonical in ["default_a2ui", "excelrs_strict", "host_bound_genui"] {
            reg.set_policy_profile(SharedString::from(canonical))
                .unwrap_or_else(|e| panic!("canonical profile '{canonical}' must succeed: {e}"));
        }
        for unknown in ["a2ui_default", "excelrs", "unknown_profile"] {
            let err = reg
                .set_policy_profile(SharedString::from(unknown))
                .expect_err(&format!(
                    "non-canonical profile '{unknown}' must fail closed"
                ));
            assert!(err.contains("Unknown AdmissionPolicy profile"));
        }
    }
}
