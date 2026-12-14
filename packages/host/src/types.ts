/**
 * Pure ES2023 public TypeScript types and constants for `@aimpact-inc/gen-ui-host`.
 * Zero Node, DOM, NSH, or WebWorker types so strict NodeNext consumers (`lib: ["es2023"]`,
 * `types: []`, `skipLibCheck: false`) compile cleanly.
 */

// --- Admission & A2UI v1.0 types ------------------------------------------------------------

export const ADMISSION_ERROR_CODES = [
  "registration_data_prop",
  "registration_numeric_prop",
  "registration_prop_type",
  "registration_declaration",
  "binding_shape",
  "binding_path",
  "binding_template",
  "binding_function",
  "text_not_string",
  "text_rejected",
  "text_markup",
  "accessibility_model_text",
  "member_not_allowed",
  "data_model_write",
  "input_path_outside_ui",
  "catalog_not_installed",
  "source_untrusted",
  "snapshot_invalid",
  "identity_immutable",
  "schema_invalid",
  "binding_unavailable",
] as const;

export type AdmissionErrorCode = (typeof ADMISSION_ERROR_CODES)[number];

export interface AdmissionError {
  readonly code: AdmissionErrorCode;
  readonly pointer: string;
  readonly message: string;
}

export type A2uiErrorCategory =
  | "ValidationError"
  | "RecursionError"
  | "IntegrityError"
  | "CatalogError";

export interface A2uiMessageValidationError extends AdmissionError {
  readonly category: A2uiErrorCategory;
  readonly surfaceId?: string;
}

export type TextFormat = "markdown-subset";

export type TextFormatMap = Readonly<Record<string, TextFormat>>;

export interface ComAimpactGenuiHostBoundDeclaration {
  readonly hostBound: true;
  readonly dataProp: string;
  readonly evidence: readonly string[];
  readonly citable: boolean;
  readonly asOf?: string;
  readonly textFormat?: TextFormatMap;
}

export interface ComAimpactGenuiTextFormatDeclaration {
  readonly hostBound?: undefined;
  readonly textFormat: TextFormatMap;
}

export type ComAimpactGenuiDeclaration =
  | ComAimpactGenuiHostBoundDeclaration
  | ComAimpactGenuiTextFormatDeclaration;

export interface JsonSchema {
  readonly $schema?: string;
  readonly $id?: string;
  readonly $comment?: string;
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
  readonly title?: string;
  readonly description?: string;
  readonly default?: unknown;
  readonly examples?: readonly unknown[];
  readonly type?: string | readonly string[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly patternProperties?: Readonly<Record<string, JsonSchema>>;
  readonly propertyNames?: JsonSchema;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly unevaluatedProperties?: boolean | JsonSchema;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly items?: JsonSchema;
  readonly contains?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
  readonly oneOf?: readonly JsonSchema[];
  readonly anyOf?: readonly JsonSchema[];
  readonly allOf?: readonly JsonSchema[];
  readonly not?: JsonSchema;
  readonly if?: JsonSchema;
  readonly then?: JsonSchema;
  readonly else?: JsonSchema;
  readonly discriminator?: { readonly propertyName: string };
  readonly metadata?: {
    readonly extensions?: Readonly<Record<string, unknown>>;
  };
  readonly allowedParents?: readonly string[];
  readonly allowedChildren?: readonly string[];
  readonly allowedCallers?: "rendererOnly" | "agentOnly" | "rendererOrAgent";
  readonly requiresUserActivation?: boolean;
  readonly returnType?: string;
}

export interface FunctionDefinition extends JsonSchema {
  readonly returnType: string;
  readonly allowedCallers?: "rendererOnly" | "agentOnly" | "rendererOrAgent";
  readonly requiresUserActivation?: boolean;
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
  readonly functions?: Readonly<Record<string, FunctionDefinition>>;
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
}

export interface ComponentChildRefs {
  readonly singleRefs: ReadonlySet<string>;
  readonly listRefs: ReadonlySet<string>;
  readonly nestedRefs: Readonly<Record<string, ReadonlySet<string>>>;
}

export type BareComponentMixinKey = "catalogId" | "metadata" | "accessibility" | "checks";

export interface RegisteredComponent {
  readonly catalogId: string;
  readonly name: string;
  readonly schema: JsonSchema;
  readonly hostBound?: ComAimpactGenuiHostBoundDeclaration;
  readonly textFormat: TextFormatMap;
  readonly checkable: boolean;
  readonly childRefs: ComponentChildRefs;
  readonly allowedParents?: readonly string[];
  readonly allowedChildren?: readonly string[];
}

export interface RegisteredFunction {
  readonly catalogId: string;
  readonly name: string;
  readonly schema: FunctionDefinition;
  readonly returnType: string;
  readonly allowedCallers: "rendererOnly" | "agentOnly" | "rendererOrAgent";
  readonly requiresUserActivation: boolean;
}

export interface RegisteredCatalog {
  readonly catalogId: string;
  readonly protocolVersion: string;
  readonly definition: CatalogDefinition;
  readonly components: ReadonlyMap<string, RegisteredComponent>;
  readonly functions: ReadonlyMap<string, RegisteredFunction>;
}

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

export interface ValidationConfig {
  readonly allowOrphanComponents?: boolean;
  readonly allowDanglingReferences?: boolean;
  readonly allowMissingRoot?: boolean;
  readonly allowUnknownElements?: boolean;
}

export const STRICT_VALIDATION_CONFIG: Readonly<Required<ValidationConfig>> = Object.freeze({
  allowOrphanComponents: false,
  allowDanglingReferences: false,
  allowMissingRoot: false,
  allowUnknownElements: false,
});

export const MAX_GLOBAL_DEPTH = 50;

export const FORBIDDEN_DATA_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface DepthOrPathViolation {
  readonly code: "schema_invalid";
  readonly category: "RecursionError" | "ValidationError";
  readonly pointer: string;
  readonly message: string;
}

export const COMMON_TYPES_PREFIX = "common_types.json#/$defs/";
export const COMMON_TYPES_ABS_PREFIX =
  "https://a2ui.org/specification/v1_0/common_types.json#/$defs/";

export type CommonTypeName =
  | "ComponentId"
  | "ChildList"
  | "DataBinding"
  | "DynamicString"
  | "DynamicNumber"
  | "DynamicBoolean"
  | "DynamicStringList"
  | "FunctionCall"
  | "LogicExpression"
  | "CheckRule"
  | "Checkable"
  | "AccessibilityAttributes"
  | "Action"
  | "ComponentCommon"
  | "Extensions"
  | "Metadata";

export const SUPPORTED_FORMATS: ReadonlySet<string> = new Set([
  "uri",
  "email",
  "date-time",
  "date",
  "time",
  "ipv4",
  "ipv6",
  "uuid",
  "json-pointer",
]);

export interface SchemaEvalStringMatch {
  readonly pointer: string;
  readonly value: string;
  readonly kind: "plain" | "enum_or_const" | "component_id";
}

export interface ExtractedChildRef {
  readonly childId: string;
  readonly pointer: string;
  readonly fieldPath: string;
  readonly viaTemplate: boolean;
  readonly templatePath?: string;
  readonly templatePathPointer?: string;
}

export interface TopologyEntry {
  readonly comp: ComponentInstance;
  readonly pointer: string;
  readonly def?: RegisteredComponent;
}

export type RegisterCatalogResult =
  | { readonly ok: true; readonly catalog: RegisteredCatalog }
  | { readonly ok: false; readonly errors: AdmissionError[] };

export const COMPONENT_BASE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "id",
  "component",
  "@catalogId",
  "@metadata",
  "@accessibility",
]);

export const COMPONENT_CHECKABLE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  ...COMPONENT_BASE_ENVELOPE_KEYS,
  "@checks",
]);

export type FunctionCallerRole = "renderer" | "agent";

export interface ValidateFunctionCallOptions {
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly surfaceDefaultCatalogId?: string;
  readonly allowUnknownElements: boolean;
  readonly callerRole: FunctionCallerRole;
  readonly surfaceId?: string;
}

export interface ValidateComponentOptions {
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly surfaceDefaultCatalogId?: string;
  readonly config?: ValidationConfig;
  readonly surfaceId?: string;
  readonly pointer?: string;
  readonly collectText?: boolean;
}

export interface ValidatedComponentOutcome {
  readonly component: ComponentInstance;
  readonly catalogId: string;
  readonly def?: RegisteredComponent;
  readonly textMatches?: readonly SchemaEvalStringMatch[];
}

export type ValidateComponentResult =
  | { readonly ok: true; readonly outcome: ValidatedComponentOutcome }
  | {
      readonly ok: false;
      readonly errors: A2uiMessageValidationError[];
      readonly textMatches?: readonly SchemaEvalStringMatch[];
    };

// --- Host-binding profile (D3) types --------------------------------------------------------

export const COM_AIMPACT_GENUI_EXTENSION_KEY = "com_aimpact_genui";

export interface RegisterCatalogOptions {
  readonly profileEnabled?: boolean;
}

export interface RegistrationFinding {
  readonly check: "registration";
  readonly code: AdmissionErrorCode;
  readonly pointer: string;
  readonly message: string;
}

export type Presentation = "card" | "report";

export type BindingSourceRef = Readonly<Record<string, unknown>>;

export type BindingResolveResult =
  | { readonly ok: true; readonly snapshotRoot: unknown; readonly sourceId: string }
  | { readonly ok: false; readonly reason?: string };

export type BindingResolver = (
  entry: BindingSourceRef,
  bindingName: string,
) => BindingResolveResult;

export type SnapshotValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error?: string };

export type SnapshotProjectionResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

export type SnapshotValidator = (raw: unknown) => SnapshotValidationResult;

export interface OwnBindingContext {
  readonly bindingName: string;
  readonly componentType: string;
  readonly catalogId: string;
  readonly sourceId: string;
  readonly snapshotRoot: unknown;
  readonly evidencePointers: readonly string[];
}

export interface CheckTextInput {
  readonly text: string;
  readonly pointer: string;
  readonly componentId: string;
  readonly componentType: string;
  readonly presentation: Presentation;
  readonly ownBinding?: OwnBindingContext;
}

export type CheckTextResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type CheckTextHook = (input: CheckTextInput) => CheckTextResult;

export type AllowedPolicyMember =
  | "updateDataModel"
  | "createSurface.dataModel"
  | "callRendererFunction"
  | "agentFunctionResponse"
  | "action.functionCall"
  | "@checks"
  | "@metadata.extensions";

export interface CatalogPolicy {
  readonly allowedMembers?: ReadonlySet<AllowedPolicyMember>;
}

export interface AdmittedBindingRecord {
  readonly bindingName: string;
  readonly componentType: string;
  readonly catalogId: string;
  readonly sourceId: string;
  readonly snapshotRoot: unknown;
  readonly digest: string;
}

export interface HostBoundIdentity {
  readonly component: string;
  readonly catalogId: string;
  readonly bindingName: string;
}

export interface ModelSubmission {
  readonly components: readonly unknown[];
  readonly bindings?: Readonly<Record<string, BindingSourceRef>>;
  readonly [extraKey: string]: unknown;
}

export interface PriorSurfaceState {
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, AdmittedBindingRecord>;
  readonly hostBoundIdentities: ReadonlyMap<string, HostBoundIdentity>;
  readonly retiredHostBoundIds: ReadonlySet<string>;
}

export interface AdmitOptions {
  readonly defaultCatalogId: string;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly snapshotValidators?: ReadonlyMap<string, SnapshotValidator>;
  readonly presentation: Presentation;
  readonly profileEnabled?: boolean;
  readonly policy?: CatalogPolicy;
  readonly resolver?: BindingResolver;
  readonly trustedSources?: ReadonlySet<string>;
  readonly projectSnapshot?: (snapshotRoot: unknown) => SnapshotProjectionResult;
  readonly checkText?: CheckTextHook;
  readonly onBeforeTextCheck?: (ctx: {
    readonly components: readonly ComponentInstance[];
    readonly bindings: ReadonlyMap<string, AdmittedBindingRecord>;
    readonly hostBoundByComponentId: ReadonlyMap<string, HostBoundIdentity>;
  }) => boolean;
  readonly prior?: PriorSurfaceState;
  readonly validationConfig?: ValidationConfig;
}

export interface AdmitSuccess {
  readonly ok: true;
  readonly components: readonly ComponentInstance[];
  readonly bindings: Map<string, AdmittedBindingRecord>;
  readonly hostBoundByComponentId: Map<string, HostBoundIdentity>;
}

export type AdmitResult =
  | AdmitSuccess
  | { readonly ok: false; readonly errors: AdmissionError[] };

export const INPUT_BINDING_COMPONENTS: Readonly<Record<string, string>> = {
  CheckBox: "value",
  ChoicePicker: "value",
  DateTimeInput: "value",
  FilterBar: "value",
  Slider: "value",
  TextField: "value",
};

export interface ResolvedComponentEntry {
  readonly comp: ComponentInstance;
  readonly def: RegisteredComponent;
  readonly catalogId: string;
  readonly pointer: string;
}

export interface CheckedTextField {
  readonly pointer: string;
  readonly propName: string;
  readonly value: string;
  readonly isMarkdownSubset: boolean;
}

// --- Hostless types -------------------------------------------------------------------------

export interface HostlessRuntimeTarget {
  process(messages: readonly unknown[]): readonly Record<string, unknown>[];
  deleteSurface?(surfaceId: string): void;
  surface?(surfaceId: string): unknown;
}

export interface HostlessDiagnostic {
  readonly kind: "a2ui_error";
  readonly surfaceId?: string;
  readonly code: AdmissionErrorCode;
  readonly message: string;
  readonly path: string;
}

export interface HostlessAdmissionOptions {
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog> | readonly CatalogDefinition[];
  readonly validationConfig?: ValidationConfig;
  readonly diagnostics?: (diagnostic: HostlessDiagnostic) => void;
}

export type HostlessValidationResult =
  | { readonly ok: true; readonly messages: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly errors: readonly A2uiMessageValidationError[] };

export type HostlessProcessResult =
  | {
      readonly ok: true;
      readonly admitted: true;
      readonly errors: readonly [];
      readonly runtimeErrors: readonly Record<string, unknown>[];
    }
  | {
      readonly ok: false;
      readonly admitted: false;
      readonly errors: readonly A2uiMessageValidationError[];
      readonly runtimeErrors: readonly Record<string, unknown>[];
    };

export interface HostlessRuntime<T extends HostlessRuntimeTarget = HostlessRuntimeTarget> {
  readonly runtime: T;
  readonly admission: HostlessAdmissionLike;
  process(input: unknown, callConfig?: ValidationConfig): HostlessProcessResult;
}

export interface HostlessAdmissionLike {
  hasSurface(surfaceId: string): boolean;
  validate(input: unknown, callConfig?: ValidationConfig): HostlessValidationResult;
  process(
    target: HostlessRuntimeTarget,
    input: unknown,
    callConfig?: ValidationConfig,
  ): HostlessProcessResult;
}

// --- Presentation & TurnQuota types ---------------------------------------------------------

export type ComponentKindClass = "host_bound" | "model_filled";

export interface ReportRoleSets {
  readonly layout: ReadonlySet<string>;
  readonly narrative: ReadonlySet<string>;
  readonly callout: ReadonlySet<string>;
  readonly filter: ReadonlySet<string>;
}

export interface PresentationLimits {
  readonly maxComponents?: number;
  readonly maxHostBoundBlocks?: number;
  readonly maxNewBindingsPerTurn?: number;
  readonly maxPayloadBytes?: number;
  readonly maxDepth?: number;
  readonly maxFilters?: number;
  readonly maxFilterOptions?: number;
  readonly maxItemsPerTurn?: number;
  readonly maxEditsPerTurn?: number;
  readonly maxEditsPerItem?: number;
  readonly maxRevsPerItem?: number;
  readonly maxAttemptsPerBlock?: number;
  readonly requireReadyBlock?: boolean;
}

export interface PresentationPolicy {
  readonly presentation: Presentation;
  readonly limits: PresentationLimits;
  readonly allowedComponents?: ReadonlySet<string>;
  readonly reportRoles?: Partial<ReportRoleSets>;
}

export interface PresentationsConfig {
  readonly card: PresentationPolicy;
  readonly report: PresentationPolicy;
}

export const PRESENTATION_ERROR_CODES = [
  "presentation_disallowed",
  "limit_exceeded",
  "quota_exceeded",
] as const;

export type PresentationErrorCode = (typeof PRESENTATION_ERROR_CODES)[number];

export interface PresentationError {
  readonly code: PresentationErrorCode;
  readonly pointer: string;
  readonly message: string;
}

export interface PresentationTurnUsage {
  readonly itemsCreated: number;
  readonly editsCommitted: number;
  readonly newBindingsResolved: number;
}

export const DEFAULT_LAYOUT_COMPONENTS: ReadonlySet<string> = new Set([
  "Column",
  "Row",
  "Card",
  "Tabs",
  "List",
]);

export const DEFAULT_NARRATIVE_COMPONENTS: ReadonlySet<string> = new Set(["Narrative"]);
export const DEFAULT_CALLOUT_COMPONENTS: ReadonlySet<string> = new Set(["Callout"]);
export const DEFAULT_FILTER_COMPONENTS: ReadonlySet<string> = new Set(["FilterBar"]);

export const DEFAULT_REPORT_ROLE_SETS: ReportRoleSets = Object.freeze({
  layout: DEFAULT_LAYOUT_COMPONENTS,
  narrative: DEFAULT_NARRATIVE_COMPONENTS,
  callout: DEFAULT_CALLOUT_COMPONENTS,
  filter: DEFAULT_FILTER_COMPONENTS,
});

// --- Upgrade projection types ---------------------------------------------------------------

export const DEFAULT_STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

export type BlockStatus = "ready" | "partial" | "empty" | "degraded" | "failed";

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

// --- Report, Select, NumberComparator & HostSurfaceItem types -------------------------------

export interface FilterSpec {
  readonly componentId: string;
  readonly filterId: string;
  readonly options: readonly string[];
  readonly defaultValue: string;
}

export type FilterSelection = Readonly<Record<string, string>>;

export const REPORT_SPECIFIC_ERROR_CODES = [
  "citation_invalid",
  "evidence_unsupported",
  "stale_base_rev",
  "filter_invalid",
  "filter_empty_container",
  "no_ready_block",
] as const;

export const REPORT_ERROR_CODES = [
  ...ADMISSION_ERROR_CODES,
  ...PRESENTATION_ERROR_CODES,
  ...REPORT_SPECIFIC_ERROR_CODES,
] as const;

export type ReportErrorCode =
  | AdmissionErrorCode
  | PresentationErrorCode
  | (typeof REPORT_SPECIFIC_ERROR_CODES)[number];

export interface ReportError {
  readonly code: ReportErrorCode;
  readonly pointer: string;
  readonly message: string;
}

export const RETRY_ERROR_CODES = [
  "unknown_block",
  "attempt_limit",
  "block_ready",
  "binding_unavailable",
  "block_replaced",
  "source_untrusted",
  "snapshot_invalid",
  "limit_exceeded",
] as const;

export type RetryErrorCode = (typeof RETRY_ERROR_CODES)[number];

export type EvidenceUnit = "plain" | "percent" | "ratio";

export interface EvidenceNumber {
  readonly value: number;
  readonly unit: EvidenceUnit;
}

export interface DomainComponentAdapter {
  readonly validateSnapshot: SnapshotValidator;
  readonly deriveStatus: (
    snapshot: unknown,
    context: { readonly componentId: string; readonly bindingName: string },
  ) => BlockStatus;
  readonly extractEvidence: (snapshot: unknown) => readonly EvidenceNumber[];
}

export interface BlockAttemptRecord {
  readonly attemptId: string;
  readonly status: BlockStatus;
  readonly digest?: string;
  readonly failureCode?: string;
}

export interface ReportBindingRecord extends AdmittedBindingRecord {
  readonly status: BlockStatus;
  readonly attempts: readonly BlockAttemptRecord[];
  readonly evidence: readonly EvidenceNumber[];
}

export interface PinnedEvidenceBlock {
  readonly componentId: string;
  readonly bindingName: string;
  readonly componentType: string;
  readonly catalogId: string;
  readonly sourceId: string;
  readonly snapshotRoot: unknown;
  readonly digest: string;
  readonly evidence: readonly EvidenceNumber[];
}

export interface NumberCheckScope {
  readonly text: string;
  readonly pointer: string;
  readonly componentId: string;
  readonly componentType: string;
  readonly presentation: Presentation;
  readonly scope: "own_binding" | "cited" | "uncited";
  readonly cited: boolean;
  readonly evidence: readonly EvidenceNumber[];
  readonly sourceBlocks: readonly PinnedEvidenceBlock[];
}

export type NumberCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly token: string; readonly reason: string };

export type NumberCheckHook = (scope: NumberCheckScope) => NumberCheckResult;

export interface PriorReportSurfaceState {
  readonly components: readonly ComponentInstance[];
  readonly bindings: ReadonlyMap<string, ReportBindingRecord>;
  readonly hostBoundIdentities: ReadonlyMap<string, HostBoundIdentity>;
  readonly retiredHostBoundIds: ReadonlySet<string>;
}

export type EvidenceProjectionResult =
  | { readonly ok: true; readonly value: readonly EvidenceNumber[] }
  | { readonly ok: false; readonly error: string };

export interface TurnQuotaTrackerLike {
  readonly turnId: string;
  usage(presentation: Presentation): PresentationTurnUsage;
  checkCreate(policy: PresentationPolicy, newBindingCount: number): PresentationError | null;
  checkEdit(policy: PresentationPolicy, newBindingCount: number): PresentationError | null;
  recordCreate(presentation: Presentation, newBindingCount: number): void;
  recordEdit(presentation: Presentation, newBindingCount: number): void;
}

export interface ReportAdmitOptions {
  readonly defaultCatalogId: string;
  readonly catalogs: ReadonlyMap<string, RegisteredCatalog>;
  readonly adapters: ReadonlyMap<string, DomainComponentAdapter>;
  readonly policy: PresentationPolicy;
  readonly profileEnabled?: boolean;
  readonly catalogPolicy?: CatalogPolicy;
  readonly resolver?: BindingResolver;
  readonly trustedSources?: ReadonlySet<string>;
  readonly projectSnapshot?: (snapshotRoot: unknown) => SnapshotProjectionResult;
  readonly projectEvidence?: (evidence: readonly EvidenceNumber[]) => EvidenceProjectionResult;
  readonly checkText?: CheckTextHook;
  readonly numberComparator?: NumberCheckHook;
  readonly prior?: PriorReportSurfaceState;
  readonly validationConfig?: ValidationConfig;
  readonly turnQuota?: TurnQuotaTrackerLike;
  readonly quotaMode?: "create" | "edit";
}

export interface ReportAdmitSuccess {
  readonly ok: true;
  readonly components: readonly ComponentInstance[];
  readonly bindings: Map<string, ReportBindingRecord>;
  readonly hostBoundByComponentId: Map<string, HostBoundIdentity>;
  readonly statusByComponentId: Record<string, BlockStatus>;
  readonly newBindingCount: number;
}

export type ReportAdmitResult =
  | ReportAdmitSuccess
  | { readonly ok: false; readonly errors: ReportError[] };

export interface HostItemConfig
  extends Omit<
    ReportAdmitOptions,
    "prior" | "turnQuota" | "quotaMode" | "projectSnapshot" | "projectEvidence"
  > {
  readonly itemId: string;
  readonly standardCatalogId?: string;
}

export interface HostItemRecord {
  readonly recordVersion: 1;
  readonly itemId: string;
  readonly presentation: Presentation;
  readonly defaultCatalogId: string;
  readonly rev: number;
  readonly editsUsed: number;
  readonly turnsOpened: number;
  readonly modelCalls: number;
  readonly components: readonly ComponentInstance[];
  readonly bindings: Readonly<Record<string, ReportBindingRecord>>;
  readonly hostBoundByComponentId: Readonly<Record<string, HostBoundIdentity>>;
  readonly retiredHostBoundIds: readonly string[];
  readonly statusByComponentId: Readonly<Record<string, BlockStatus>>;
  readonly uiInitial: Readonly<Record<string, unknown>>;
}

export type EditResult =
  | { readonly ok: true; readonly rev: number; readonly editsUsed: number }
  | {
      readonly ok: false;
      readonly code: ReportErrorCode;
      readonly currentRev: number;
      readonly errors: readonly ReportError[];
    };

export interface RerunBlockContext {
  readonly componentId: string;
  readonly component: string;
  readonly catalogId: string;
  readonly bindingName: string;
}

export type RerunResult =
  | { readonly kind: "snapshot"; readonly snapshotRoot: unknown; readonly sourceId: string }
  | { readonly kind: "failed"; readonly failureCode: string }
  | { readonly kind: "unavailable"; readonly reason?: string };

export type RerunHandler = (
  block: RerunBlockContext,
  attemptId: string,
) => Promise<RerunResult> | RerunResult;

export type RetryResult =
  | {
      readonly ok: true;
      readonly rev: number;
      readonly attemptId: string;
      readonly status: BlockStatus;
    }
  | {
      readonly ok: false;
      readonly code: RetryErrorCode | ReportErrorCode;
      readonly currentRev: number;
      readonly message: string;
    };

export interface SurfaceSummaryEnvelope {
  readonly itemId: string;
  readonly presentation: Presentation;
  readonly rev: number;
  readonly digest: string;
  readonly blockCount: number;
  readonly readyBlockCount: number;
  readonly degradedBlockCount: number;
  readonly asOf: string | null;
}

export type NumberTokenUnit = "none" | "percent" | "multiple" | "scaled";

export interface ReportNumberToken {
  readonly text: string;
  readonly value: number;
  readonly decimals: number;
  readonly signed: boolean;
  readonly unit: NumberTokenUnit;
  readonly scale: number;
}

export interface NumberUnitExtension {
  readonly token: string;
  readonly kind: Exclude<NumberTokenUnit, "none">;
  readonly scale?: number;
  readonly wholeWord?: boolean;
  readonly letterBoundary?: boolean;
}

export interface NumberExemptionInput {
  readonly text: string;
  readonly digits: string;
  readonly value: number;
  readonly decimals: number;
  readonly signed: boolean;
  readonly integer: boolean;
  readonly unit: NumberTokenUnit;
  readonly rawUnit: string | undefined;
  readonly before: string;
  readonly after: string;
  readonly cited: boolean;
}

export type NumberExemptionPredicate = (input: NumberExemptionInput) => boolean;

export interface NumberComparatorConfig {
  readonly extraUnits?: readonly NumberUnitExtension[];
  readonly extraScrubPatterns?: readonly RegExp[];
  readonly isExempt?: NumberExemptionPredicate;
}

export interface NumberScanOptions {
  readonly cited: boolean;
  readonly isExempt?: NumberExemptionPredicate;
}

export interface NumberCheckOptions extends NumberScanOptions {
  readonly evidence: readonly EvidenceNumber[];
}

export interface NumberComparator {
  readonly extractNumbers: (text: string, options: NumberScanOptions) => ReportNumberToken[];
  readonly findUnsupportedNumber: (
    text: string,
    options: NumberCheckOptions,
  ) => ReportNumberToken | null;
}

export const GENERIC_NUMBER_UNITS: readonly NumberUnitExtension[] = Object.freeze([
  { token: "万亿", kind: "scaled", scale: 1e12 },
  { token: "兆", kind: "scaled", scale: 1e12 },
  { token: "亿", kind: "scaled", scale: 1e8 },
  { token: "百万", kind: "scaled", scale: 1e6 },
  { token: "万", kind: "scaled", scale: 1e4 },
  { token: "千", kind: "scaled", scale: 1e3 },
  { token: "trillion", kind: "scaled", scale: 1e12, wholeWord: true },
  { token: "billion", kind: "scaled", scale: 1e9, wholeWord: true },
  { token: "million", kind: "scaled", scale: 1e6, wholeWord: true },
  { token: "thousand", kind: "scaled", scale: 1e3, wholeWord: true },
  { token: "%", kind: "percent" },
  { token: "T", kind: "scaled", scale: 1e12, letterBoundary: true },
  { token: "B", kind: "scaled", scale: 1e9, letterBoundary: true },
  { token: "b", kind: "scaled", scale: 1e9, letterBoundary: true },
  { token: "M", kind: "scaled", scale: 1e6, letterBoundary: true },
  { token: "m", kind: "scaled", scale: 1e6, letterBoundary: true },
  { token: "K", kind: "scaled", scale: 1e3, letterBoundary: true },
  { token: "k", kind: "scaled", scale: 1e3, letterBoundary: true },
]);

// --- Model-text parser (`gen_ui_core::text`) types ------------------------------------------

export const GENUI_EXTENSION_KEY = COM_AIMPACT_GENUI_EXTENSION_KEY;

export type ModelTextFormat = "plain" | TextFormat;

export type TextInline =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "strong" | "emphasis"; readonly content: readonly TextInline[] }
  | { readonly type: "code"; readonly code: string }
  | { readonly type: "citation"; readonly componentId: string; readonly index: number };

export interface TextListItem {
  readonly children: readonly TextBlock[];
}

export type TextBlock =
  | { readonly type: "paragraph"; readonly content: readonly TextInline[] }
  | { readonly type: "heading"; readonly level: 2 | 3 | 4; readonly content: readonly TextInline[] }
  | {
      readonly type: "list";
      readonly ordered: boolean;
      readonly start?: number;
      readonly items: readonly TextListItem[];
    };

export interface TextDocument {
  readonly blocks: readonly TextBlock[];
}

export type ParsedText =
  | { readonly ok: true; readonly document: TextDocument; readonly plainText: string }
  | {
      readonly ok: false;
      readonly code: "text_markup";
      readonly offset: number;
      readonly message: string;
    };

// --- Visibility (`gen_ui_core::visibility`) types -------------------------------------------

export type VisibleWhen = VisibleWhenRule;

export interface SelectFilterSpec {
  readonly filterId: string;
  readonly defaultValue: string;
  readonly values: readonly string[];
}

export interface SelectComponent {
  readonly id: string;
  readonly component: string;
  readonly visibleWhen?: VisibleWhenRule;
  readonly [prop: string]: unknown;
}

// --- Core engine (`gen_ui_core`) WASM wrapper types -----------------------------------------

export interface CoreError {
  readonly category: string;
  readonly code: string;
  readonly pointer: string;
  readonly message: string;
  readonly surfaceId?: string;
}

export type CoreValidationMode = "two_stage" | "single_message_strict";

export type CoreBatchResult =
  | { readonly ok: true; readonly rev: number }
  | { readonly ok: false; readonly errors: readonly CoreError[] };

export type CoreActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly CoreError[] };

export type CoreSurfaceSummary =
  | { readonly exists: false }
  | {
      readonly exists: true;
      readonly rev: number;
      readonly componentCount: number;
      readonly dataModel: Readonly<Record<string, unknown>>;
    };

export type CoreDataWriteResult =
  | { readonly ok: true; readonly path?: string }
  | { readonly ok: false; readonly errors: readonly CoreError[] };

export type CoreDataReadResult =
  | { readonly ok: true; readonly present: true; readonly path: string; readonly value: unknown }
  | { readonly ok: true; readonly present: false; readonly path: string }
  | { readonly ok: false; readonly errors: readonly CoreError[] };

export interface CoreSurfaceValidatorOptions {
  readonly catalogs?: readonly CatalogDefinition[];
  readonly includeStandard?: boolean;
  readonly policy?: unknown;
}

