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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ownGet<T>(
  obj: Readonly<Record<string, T>> | undefined | null,
  key: string,
): T | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * Formats an untrusted input value for diagnostics without invoking `toString()`,
 * `valueOf()`, or `JSON.stringify()` on objects or coercing symbols.
 */
export function describeUntrustedValue(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
    case "boolean":
    case "undefined":
    case "bigint":
      return String(value);
    case "symbol":
      return "<symbol>";
    case "function":
      return "<function>";
    case "object":
      return Array.isArray(value) ? "<array>" : "<object>";
    default:
      return "<unknown>";
  }
}
