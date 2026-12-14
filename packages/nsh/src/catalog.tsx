import { ErrorBoundary, View, type JSX } from "nsh";
import { GenUiBridge, NativeCatalogRegistry } from "nsh-gen-ui/native";
import type {
  LeafRenderProps,
  PolicyProfileName,
  TsxLeafCatalogImplementation,
  TsxLeafComponentContext,
  TsxLeafRenderer,
} from "./types.ts";

/**
 * Hybrid catalog registry combining the built-in native Rust standard catalog
 * (`aimpact-inc/gen-ui/standard/v1`) with TSX leaf domain catalogs (ADR-0001 D5).
 *
 * Version 1 boundary: TSX catalogs register leaf components only (containers, template loops,
 * and expression evaluation stay in Rust).
 */
export class HybridCatalogRegistry {
  readonly #native: NativeCatalogRegistry;
  readonly #leaves = new Map<string, TsxLeafRenderer>();

  constructor() {
    this.#native = new NativeCatalogRegistry();
  }

  /** Opaque registry handle ID passed to native `<GenUiSurface catalogRegistryId={...} />`. */
  id(): string {
    return this.#native.id();
  }

  /** Registers a TSX leaf catalog (enforces leaf-only schema check in Rust). */
  registerLeafCatalog(impl: TsxLeafCatalogImplementation): this {
    const names = Object.keys(impl.components);
    this.#native.registerTsxLeafCatalog(impl.definition, names);
    const catalogId = impl.definition.catalogId;
    for (const [name, renderer] of Object.entries(impl.components)) {
      this.#leaves.set(`${catalogId}#${name}`, renderer);
    }
    return this;
  }

  /** Configures a named `AdmissionPolicy` profile (`"default_a2ui"`, `"excelrs_strict"`, or `"host_bound_genui"`). */
  setPolicyProfile(profile: PolicyProfileName): this {
    this.#native.setPolicyProfile(profile);
    return this;
  }

  /** Supported `catalogId`s in registration order. */
  supportedCatalogIds(): readonly string[] {
    return this.#native.supportedCatalogIds();
  }

  /** Releases the underlying native registry handle. */
  dispose(): void {
    this.#native.dispose();
  }

  /** Renders one TSX leaf component invoked from Rust via NSH `Renderer<LeafRenderProps>`. */
  renderLeaf(payload: LeafRenderProps): JSX.Element {
    const key = `${payload.catalogId}#${payload.componentType}`;
    const leafFn = this.#leaves.get(key);
    if (!leafFn) {
      return <View />;
    }

    const reportError = (message: string): void => {
      GenUiBridge.reportComponentError(payload.surfaceHandleId, payload.componentId, message);
    };

    const ctx: TsxLeafComponentContext = {
      props: payload.props,
      componentId: payload.componentId,
      componentType: payload.componentType,
      testID: payload.testId,
      surfaceId: payload.surfaceId,
      itemKey: payload.itemKey,
      catalogId: payload.catalogId,
      dataPath: payload.dataPath,
      accessibility: payload.accessibility,
      write: (path, value) => GenUiBridge.writePath(payload.surfaceHandleId, path, value),
      dispatch: (name, context) =>
        GenUiBridge.dispatchAction(payload.surfaceHandleId, payload.componentId, name, context ?? {}),
      reportError,
    };

    return (
      <ErrorBoundary
        fallback={(error) => {
          const message = error instanceof Error ? error.message : String(error);
          reportError(message);
          return <View />;
        }}
      >
        {(() => {
          try {
            return leafFn(ctx);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            reportError(message);
            return <View />;
          }
        })()}
      </ErrorBoundary>
    );
  }
}
