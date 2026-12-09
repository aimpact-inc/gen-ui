export type AdmissionErrorCode =
  | "registration_data_prop"
  | "registration_numeric_prop"
  | "registration_prop_type"
  | "registration_declaration"
  | "binding_shape"
  | "binding_path"
  | "binding_template"
  | "binding_function"
  | "text_not_string"
  | "text_rejected"
  | "accessibility_model_text"
  | "member_not_allowed"
  | "data_model_write"
  | "input_path_outside_ui"
  | "catalog_not_installed"
  | "source_untrusted"
  | "snapshot_invalid"
  | "identity_immutable"
  | "schema_invalid"
  | "presentation_disallowed"
  | "citation_invalid"
  | "evidence_unsupported"
  | "stale_base_rev"
  | "filter_empty_container"
  | "binding_unavailable"
  | "attempt_limit"
  | "unknown_block"
  | "block_replaced";

export interface AdmissionError {
  readonly code: AdmissionErrorCode;
  readonly pointer: string;
  readonly message: string;
}

export interface ComAimpactGenuiDeclaration {
  readonly hostBound: true;
  readonly dataProp: string;
  readonly evidence: readonly string[];
  readonly citable: boolean;
  readonly asOf?: string;
}

export interface JsonSchema {
  readonly type?: string;
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly oneOf?: readonly JsonSchema[];
  readonly anyOf?: readonly JsonSchema[];
  readonly allOf?: readonly JsonSchema[];
  readonly not?: JsonSchema;
  readonly $ref?: string;
  readonly description?: string;
  readonly default?: unknown;
  readonly metadata?: {
    readonly extensions?: Readonly<Record<string, unknown>>;
  };
  readonly allowedParents?: readonly string[];
  readonly allowedChildren?: readonly string[];
  readonly discriminator?: { readonly propertyName: string };
}

export interface CatalogDefinition {
  readonly $schema?: string;
  readonly $id?: string;
  readonly protocolVersion?: string;
  readonly title?: string;
  readonly description?: string;
  readonly catalogId: string;
  readonly instructions?: string;
  readonly metadata?: {
    readonly extensions?: Readonly<Record<string, unknown>>;
  };
  readonly components?: Readonly<Record<string, JsonSchema>>;
  readonly functions?: Readonly<Record<string, JsonSchema & { readonly returnType?: string }>>;
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
}

export interface RegisteredComponent {
  readonly catalogId: string;
  readonly name: string;
  readonly schema: JsonSchema;
  readonly hostBound?: ComAimpactGenuiDeclaration;
}

export interface RegisteredCatalog {
  readonly catalogId: string;
  readonly protocolVersion: string;
  readonly definition: CatalogDefinition;
  readonly components: ReadonlyMap<string, RegisteredComponent>;
}

export type Presentation = "card" | "report";

export interface VisibleWhenRule {
  readonly filter: string;
  readonly in: readonly string[];
}

export interface ComponentInstance {
  readonly id: string;
  readonly component: string;
  readonly "@catalogId"?: string;
  readonly "@accessibility"?: {
    readonly label?: unknown;
    readonly description?: unknown;
    readonly live?: unknown;
    readonly hidden?: unknown;
  };
  readonly "@metadata"?: {
    readonly extensions?: Readonly<Record<string, unknown>>;
  };
  readonly "@checks"?: readonly unknown[];
  readonly visibleWhen?: VisibleWhenRule;
  readonly [key: string]: unknown;
}

export interface BindingSourceRef {
  readonly [key: string]: unknown;
}

export interface ResolvedBindingPayload {
  readonly snapshotRoot: unknown;
  readonly sourceId: string;
}

export type BindingResolver = (
  bindingName: string,
  entry: BindingSourceRef,
) => ResolvedBindingPayload | null;

export interface EvidenceNumber {
  readonly value: number;
  readonly unit: "plain" | "percent" | "ratio";
}

export type BlockStatus = "ready" | "partial" | "empty" | "degraded" | "failed";

export interface DomainComponentAdapter {
  readonly validateSnapshot: (raw: unknown) => { ok: boolean; error?: string };
  readonly deriveStatus: (snapshot: unknown) => BlockStatus;
  readonly extractEvidence: (snapshot: unknown) => readonly EvidenceNumber[];
  readonly extractSubjectCodes?: (snapshot: unknown) => readonly string[];
}

export interface TextCheckInput {
  readonly text: string;
  readonly pointer: string;
  readonly componentId: string;
  readonly componentType: string;
  readonly presentation: Presentation;
  readonly ownBinding?: {
    readonly bindingName: string;
    readonly snapshotRoot: unknown;
    readonly evidence: readonly EvidenceNumber[];
    readonly subjectCodes: readonly string[];
  };
  readonly citedEvidence?: readonly EvidenceNumber[];
  readonly citedSubjectCodes?: readonly string[];
}

export type TextCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code?: "text_rejected" | "evidence_unsupported"; readonly reason: string };

export type TextCheckHook = (input: TextCheckInput) => TextCheckResult;

export interface CatalogPolicy {
  readonly allowedMembers?: ReadonlySet<
    | "updateDataModel"
    | "createSurface.dataModel"
    | "callRendererFunction"
    | "agentFunctionResponse"
    | "action.functionCall"
    | "@checks"
    | "@metadata.extensions"
  >;
}

export interface AdmittedBindingRecord {
  readonly bindingName: string;
  readonly componentType: string;
  readonly catalogId: string;
  readonly sourceId: string;
  readonly snapshotRoot: unknown;
  readonly digest: string;
  readonly status: BlockStatus;
  readonly attempts: readonly { readonly attemptId: string; readonly status: BlockStatus; readonly digest?: string }[];
}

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

export interface UpgradeRequiredEnvelope {
  readonly kind: "upgrade_required";
  readonly scope: "envelope";
  readonly reason: "unknown_item_catalog" | "unknown_layout_catalog";
  readonly missingCatalogIds: readonly string[];
}

export interface SurfaceReadEnvelope {
  readonly kind: "surface";
  readonly rev: number;
  readonly substitutedBlocks: readonly string[];
  readonly createSurface: A2uiCreateSurfaceMessage;
}

export type RendererReadEnvelope = SurfaceReadEnvelope | UpgradeRequiredEnvelope;
