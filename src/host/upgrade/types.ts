import type { ComponentInstance, RegisteredCatalog } from "../admission/index.ts";
import type { HostBoundIdentity } from "../profile/index.ts";

export const DEFAULT_STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

export type BlockStatus = "ready" | "partial" | "empty" | "degraded" | "failed";

/** A2UI v1.0 `createSurface` message projected by the Host for a renderer read (ADR-068 D2). */
export interface A2uiCreateSurfaceMessage {
  readonly version: "1.0";
  readonly createSurface: {
    readonly surfaceId: string;
    readonly catalogId: string;
    readonly sendDataModel: false;
    readonly components: readonly ComponentInstance[];
    readonly dataModel: {
      readonly bindings: Readonly<Record<string, unknown>>;
      readonly status: Readonly<Record<string, BlockStatus>>;
      readonly ui: Readonly<Record<string, unknown>>;
    };
  };
}

/**
 * Envelope-level upgrade refusal returned when the renderer does not support the item's
 * default catalog, a layout/root catalog, or the standard catalog needed for `UpgradeRequired`
 * substitution (ADR-068 D4).
 */
export interface UpgradeRequiredEnvelope {
  readonly kind: "upgrade_required";
  readonly scope: "envelope";
  readonly reason: "unknown_item_catalog" | "unknown_layout_catalog";
  readonly missingCatalogIds: readonly string[];
}

/**
 * Renderable surface envelope returned when the renderer supports the item and layout
 * catalogs. Unsupported single Host-bound domain blocks are substituted in-place with
 * standard `UpgradeRequired` components and listed in `substitutedBlocks`.
 */
export interface SurfaceReadEnvelope {
  readonly kind: "surface";
  readonly rev: number;
  readonly substitutedBlocks: readonly string[];
  readonly createSurface: A2uiCreateSurfaceMessage;
}

export type RendererReadEnvelope = SurfaceReadEnvelope | UpgradeRequiredEnvelope;

export interface ProjectedBindingSource {
  readonly snapshotRoot: unknown;
}

export interface ProjectSurfaceInput {
  readonly itemId: string;
  readonly rev: number;
  readonly defaultCatalogId: string;
  readonly standardCatalogId?: string;
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, ProjectedBindingSource>;
  readonly hostBoundByComponentId: ReadonlyMap<string, HostBoundIdentity>;
  readonly statusByComponentId: Readonly<Record<string, BlockStatus>>;
  readonly uiInitial: Readonly<Record<string, unknown>>;
  readonly catalogs?: ReadonlyMap<string, RegisteredCatalog>;
  readonly layoutComponents?: ReadonlySet<string>;
}
