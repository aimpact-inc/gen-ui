import { Catalog, type ComponentApi, type FunctionImplementation } from "@a2ui/web_core";
import type { ComponentImplementation } from "../renderer/component.ts";
import type { ComponentInstance } from "../renderer/types.ts";

/** An A2UI v1.0 `catalog_definition` document (`catalog.json`). */
export interface CatalogDefinition {
  readonly catalogId: string;
  readonly components?: Readonly<Record<string, unknown>>;
  readonly functions?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

/** What the visibility rule of a catalog can read about the surface being rendered. */
export interface VisibilityScope {
  /** Components of the mounted revision, by id. */
  component(componentId: string): ComponentInstance | undefined;
  /** All components of the mounted revision. */
  components(): readonly ComponentInstance[];
  /** Reader state of a component of this item. */
  readerValue(componentId: string): unknown;
}

/**
 * A catalog-supplied rule deciding whether a component is shown, for conventions a catalog adds on top of
 * A2UI (for example a filter prop). A component is shown when every registered rule shows it.
 */
export type VisibilityRule = (component: ComponentInstance, scope: VisibilityScope) => boolean;

/** A catalog as an app registers it with the renderer. */
export interface CatalogImplementation {
  readonly definition: CatalogDefinition;
  /** One implementation for each component the definition declares. */
  readonly components: Readonly<Record<string, ComponentImplementation>>;
  /** Implementations of the definition's functions; they replace the schema-only entries by name. */
  readonly functions?: readonly FunctionImplementation[];
  readonly visibility?: VisibilityRule;
}

export interface RegisteredComponent {
  readonly catalogId: string;
  readonly name: string;
  readonly definition: unknown;
  readonly implementation: ComponentImplementation;
}

/** The catalogs one renderer supports. Their ids are what the renderer declares to the Host at start. */
export class CatalogRegistry {
  readonly #catalogs = new Map<string, { readonly impl: CatalogImplementation; readonly a2ui: Catalog<ComponentApi, FunctionImplementation> }>();

  /** Registers a catalog; fails when the id is taken or declared components and implementations differ. */
  register(impl: CatalogImplementation): void {
    const { definition } = impl;
    const catalogId = definition.catalogId;
    if (typeof catalogId !== "string" || catalogId.length === 0) {
      throw new Error("Catalog definition has no catalogId");
    }
    // A definition without `protocolVersion` is a 0.9 catalog by the spec's default; this renderer is v1.0 only.
    if (definition.protocolVersion !== "1.0") {
      throw new Error(`Catalog "${catalogId}" is not an A2UI v1.0 catalog (protocolVersion ${JSON.stringify(definition.protocolVersion)})`);
    }
    if (this.#catalogs.has(catalogId)) {
      throw new Error(`Catalog "${catalogId}" is already registered`);
    }
    const declared = Object.keys(definition.components ?? {});
    const implemented = Object.keys(impl.components);
    const missing = declared.filter(
      (name) => !Object.hasOwn(impl.components, name) || typeof impl.components[name]?.render !== "function",
    );
    const undeclared = implemented.filter((name) => !declared.includes(name));
    if (missing.length > 0 || undeclared.length > 0) {
      throw new Error(
        `Catalog "${catalogId}" implementations do not match its definition: ` +
          `missing or without render ${JSON.stringify(missing)}, undeclared ${JSON.stringify(undeclared)}`,
      );
    }
    this.#catalogs.set(catalogId, { impl, a2ui: toA2uiCatalog(definition, impl.functions ?? []) });
  }

  /** The `catalogId`s this renderer supports, in registration order. */
  supportedCatalogIds(): readonly string[] {
    return Array.from(this.#catalogs.keys());
  }

  component(catalogId: string, name: string): RegisteredComponent | undefined {
    const entry = this.#catalogs.get(catalogId);
    const implementation = entry?.impl.components[name];
    if (!entry || !implementation) return undefined;
    return { catalogId, name, definition: entry.impl.definition.components?.[name], implementation };
  }

  visibilityRules(): readonly VisibilityRule[] {
    const rules: VisibilityRule[] = [];
    for (const { impl } of this.#catalogs.values()) {
      if (impl.visibility) rules.push(impl.visibility);
    }
    return rules;
  }

  /** The catalogs as `@a2ui/web_core` catalogs, for the message processor. */
  a2uiCatalogs(): Catalog<ComponentApi, FunctionImplementation>[] {
    return Array.from(this.#catalogs.values(), (entry) => entry.a2ui);
  }
}

function toA2uiCatalog(
  definition: CatalogDefinition,
  functions: readonly FunctionImplementation[],
): Catalog<ComponentApi, FunctionImplementation> {
  const base = Catalog.fromJson(definition as unknown as Record<string, unknown>);
  const byName = new Map<string, FunctionImplementation>();
  for (const fn of base.functions.values()) byName.set(fn.name, fn as unknown as FunctionImplementation);
  for (const fn of functions) byName.set(fn.name, fn);
  return new Catalog<ComponentApi, FunctionImplementation>(
    base.id,
    definition.protocolVersion as string,
    Array.from(base.components.values()),
    Array.from(byName.values()),
    base.themeSchema,
    base.instructions,
  );
}
