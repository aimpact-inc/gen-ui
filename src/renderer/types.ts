/**
 * Renderer-facing contracts (ADR-068 D2). Each app implements `RendererSource` over its own transport;
 * gen-ui ships no implementation tied to one.
 */

/** A component instance as it arrives in A2UI v1.0 `createSurface.components`. */
export interface ComponentInstance {
  readonly id: string;
  readonly component: string;
  readonly [prop: string]: unknown;
}

/** An A2UI v1.0 `createSurface` message carrying the full current snapshot of one item. */
export interface CreateSurfaceMessage {
  readonly version: "1.0";
  readonly createSurface: {
    readonly surfaceId: string;
    readonly catalogId: string;
    readonly components: readonly ComponentInstance[];
    readonly dataModel?: Readonly<Record<string, unknown>>;
    readonly theme?: Readonly<Record<string, unknown>>;
    readonly sendDataModel?: boolean;
  };
}

/** The current committed revision of an item. */
export interface SurfaceRead {
  readonly kind: "surface";
  readonly rev: number;
  readonly createSurface: CreateSurfaceMessage;
}

/** The Host could not give this renderer the item: it uses a catalog the renderer did not declare (ADR-068 D4). */
export interface UpgradeRequiredRead {
  readonly kind: "upgrade_required";
  readonly reason: string;
  readonly missingCatalogIds: readonly string[];
}

export type ReadResult = SurfaceRead | UpgradeRequiredRead;

/** A user submission from a surface. `context` holds the resolved A2UI action context; the Host adopts only the fields its catalog declares. */
export interface RendererAction {
  readonly botId: string;
  readonly itemKey: string;
  readonly rev: number;
  readonly surfaceId: string;
  readonly name: string;
  readonly sourceComponentId: string;
  readonly context: Readonly<Record<string, unknown>>;
}

/** An action the Host has accepted for an item; it can change while `rev` stays the same. */
export interface AcceptedAction {
  readonly sourceComponentId: string;
  readonly name: string;
}

/** What the app's item projection says about an item: its current revision and accepted actions. */
export interface ItemProjection {
  readonly rev: number;
  readonly acceptedActions: readonly AcceptedAction[];
}

export interface RendererSource {
  /** The current committed revision of `(botId, itemKey)` as one full `createSurface` snapshot. */
  read(botId: string, itemKey: string): Promise<ReadResult>;
  /** A user submission (selection, form, confirmation). */
  act(action: RendererAction): Promise<void>;
  /** A Host-side retry of one failed block; it does not call the model. */
  retryBlock(itemKey: string, componentId: string): Promise<void>;
}

/** Status of a Host-bound block, as the Host writes it at `/status/<componentId>`. */
export type BlockStatus = "ready" | "partial" | "empty" | "degraded" | "failed";

export type RendererDiagnostic =
  /** An A2UI `error` from processing or from the surface; never sent to the model. */
  | { readonly kind: "a2ui_error"; readonly surfaceId?: string; readonly code: string; readonly message: string; readonly path?: string }
  /** A component whose type no registered catalog implements; it takes no layout. */
  | { readonly kind: "unknown_component"; readonly surfaceId: string; readonly componentId: string; readonly type: string }
  /** A reader write to a Host-owned path while the profile is on; nothing was written. */
  | { readonly kind: "write_blocked"; readonly surfaceId: string; readonly path: string }
  /** Model text that the text parser rejected at source `offset` of the prop's value; the prop renders nothing. */
  | { readonly kind: "text_markup"; readonly surfaceId: string; readonly componentId: string; readonly prop: string; readonly offset: number; readonly message: string }
  /** A source call failed. */
  | { readonly kind: "source_error"; readonly operation: "read" | "act" | "retryBlock"; readonly itemKey: string; readonly message: string };

export type DiagnosticsSink = (diagnostic: RendererDiagnostic) => void;

export type WriteResult = { readonly ok: true } | { readonly ok: false; readonly reason: "host_path_read_only" | "not_writable" | "no_surface" };
