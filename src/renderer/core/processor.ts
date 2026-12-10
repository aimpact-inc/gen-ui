import { evaluateAgentCall } from "./agent-function.ts";
import { DataModelError } from "./data-model.ts";
import { ExpressionError, isFunctionCall } from "./expressions.ts";
import { isPromiseLike } from "./function-call.ts";
import { ManagedSurface, type AgentCallHandle } from "./surface.ts";
import {
  EventChannel,
  isPlainObject,
  type CompiledCatalog,
  type OutboundMessage,
  type OutboundMessageListener,
  type SurfaceError,
  type ValidationConfig,
} from "./types.ts";

interface PendingAgentCall {
  readonly functionCallId: string;
  readonly surface: ManagedSurface;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: { readonly code: string; readonly message: string; readonly functionCallId: string }) => void;
  readonly onResolveList: Array<(value: unknown) => void>;
  readonly onRejectList: Array<(err: { readonly code: string; readonly message: string; readonly functionCallId: string }) => void>;
}

/**
 * A2UI v1.0 message processor: owns active surfaces, routes `createSurface`, `updateComponents`,
 * `updateDataModel`, `deleteSurface`, `callRendererFunction`, and `agentFunctionResponse`,
 * and correlates outbound `callAgentFunction` RPC invocations.
 */
export class MessageEngine {
  readonly onSurfaceCreated = new EventChannel<ManagedSurface>();
  readonly onSurfaceDeleted = new EventChannel<string>();

  readonly #catalogs = new Map<string, CompiledCatalog>();
  readonly #surfaces = new Map<string, ManagedSurface>();
  readonly #pendingCalls = new Map<string, PendingAgentCall>();
  readonly #outboundListener: OutboundMessageListener | undefined;
  readonly #onSurfaceMutation: (() => void) | undefined;
  readonly #validationConfig: ValidationConfig | undefined;
  #nextCallId = 1;
  #surfaceVersion = 0;
  readonly #nextSurfaceVersion = () => ++this.#surfaceVersion;

  constructor(options: {
    readonly catalogs: readonly CompiledCatalog[];
    readonly outboundListener?: OutboundMessageListener;
    readonly onSurfaceMutation?: () => void;
    readonly validationConfig?: ValidationConfig;
  }) {
    for (const catalog of options.catalogs) {
      this.#catalogs.set(catalog.id, catalog);
    }
    this.#outboundListener = options.outboundListener;
    this.#onSurfaceMutation = options.onSurfaceMutation;
    this.#validationConfig = options.validationConfig;
  }

  getSurface(surfaceId: string): ManagedSurface | undefined {
    return this.#surfaces.get(surfaceId);
  }

  surfaceIds(): readonly string[] {
    return Array.from(this.#surfaces.keys());
  }

  send(message: OutboundMessage, surface?: ManagedSurface): void {
    if (!this.#outboundListener) return;
    const data = surface?.sendDataModel ? surface.dataModel.get("/") : undefined;
    const metadata = surface && isPlainObject(data) ? {
      a2uiRendererDataModel: { version: "1.0" as const, surfaces: { [surface.id]: data } },
    } : undefined;
    try {
      const result: unknown = this.#outboundListener(message, metadata);
      if (result instanceof Promise) result.catch(() => {});
    } catch {
      // Transport failures do not interrupt the renderer's local lifecycle.
    }
  }

  sendError(error: SurfaceError, surface?: ManagedSurface): void {
    const { surfaceId = surface?.id, functionCallId, code, message, path } = error;
    const validation = code === "VALIDATION_FAILED" || code === "UNALLOWED_PARENT" || code === "UNALLOWED_CHILD";
    if (validation && surfaceId !== undefined) {
      this.send(errorEnvelope({ code, message, surfaceId, path: path ?? "/" }), surface);
    } else if (!validation && functionCallId !== undefined) {
      this.send(errorEnvelope({ code, message, functionCallId, ...(path !== undefined ? { path } : {}) }), surface);
    } else if (!validation && surfaceId !== undefined) {
      this.send(errorEnvelope({ code, message, surfaceId, ...(path !== undefined ? { path } : {}) }), surface);
    }
  }

  processMessages(messages: readonly unknown[]): readonly ErrorEnvelope[] {
    const errors: ErrorEnvelope[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!isPlainObject(msg) || msg.version !== "1.0" || Object.keys(msg).length !== 2) {
        errors.push(errorEnvelope({ code: "VALIDATION_FAILED", message: 'Expected A2UI v1.0 message with version "1.0" and one operation.' }));
        continue;
      }

      if ("createSurface" in msg) {
        this.#handleCreateSurface(msg.createSurface, errors);
      } else if ("updateComponents" in msg) {
        this.#handleUpdateComponents(msg.updateComponents, errors);
      } else if ("updateDataModel" in msg) {
        this.#handleUpdateDataModel(msg.updateDataModel, errors);
      } else if ("deleteSurface" in msg) {
        this.#handleDeleteSurface(msg.deleteSurface, errors);
      } else if ("callRendererFunction" in msg) {
        this.#handleCallRendererFunction(msg.callRendererFunction, errors);
      } else if ("agentFunctionResponse" in msg) {
        this.#handleAgentFunctionResponse(msg.agentFunctionResponse);
      } else {
        errors.push(errorEnvelope({ code: "VALIDATION_FAILED", message: "Unknown A2UI v1.0 message operation." }));
      }
    }
    for (const { error } of errors) {
      const surface = error.surfaceId === undefined ? undefined : this.#surfaces.get(error.surfaceId);
      this.sendError(error, surface);
    }
    return errors;
  }

  #handleCreateSurface(raw: unknown, errors: ErrorEnvelope[]): void {
    if (!isPlainObject(raw) || typeof raw.surfaceId !== "string" || raw.surfaceId.length === 0) {
      errors.push(errorEnvelope({ code: "VALIDATION_FAILED", message: "createSurface requires a non-empty string surfaceId." }));
      return;
    }
    const surfaceId = raw.surfaceId;
    if (this.#surfaces.has(surfaceId)) {
      errors.push(
        errorEnvelope({
          code: "INTEGRITY_ERROR",
          surfaceId,
          message: `Surface '${surfaceId}' already exists.`,
        }),
      );
      return;
    }
    const catalogId = typeof raw.catalogId === "string" ? raw.catalogId : undefined;
    const catalog = catalogId === undefined ? undefined : this.#catalogs.get(catalogId);
    if (catalogId !== undefined && !catalog) {
      errors.push(
        errorEnvelope({
          code: "CATALOG_NOT_FOUND",
          surfaceId,
          message: `Catalog '${String(catalogId)}' is not registered.`,
        }),
      );
      return;
    }

    // In v1.0, `theme` is dropped when present (surfaces are theme-independent) and `dataModel` is applied before `components`.
    const initialDataModel = isPlainObject(raw.dataModel) ? raw.dataModel : undefined;
    const surface = new ManagedSurface({
      id: surfaceId,
      catalog,
      catalogs: this.#catalogs,
      sendDataModel: raw.sendDataModel === true,
      initialDataModel,
      callAgent: (owner, call) => this.#dispatchAgentCall(owner, call),
      nextVersion: this.#nextSurfaceVersion,
      onVersionBump: this.#onSurfaceMutation,
    });

    if (raw.components !== undefined) {
      if (!Array.isArray(raw.components) || raw.components.length === 0) {
        errors.push(errorEnvelope({ code: "VALIDATION_FAILED", surfaceId, path: "/components", message: "Expected a non-empty components array." }));
        return;
      }
      const error = surface.setComponents(raw.components, this.#validationConfig);
      if (error) {
        errors.push(errorEnvelope(error));
        return;
      }
    }

    this.#surfaces.set(surfaceId, surface);
    this.onSurfaceCreated.emit(surface);
  }

  #handleUpdateComponents(raw: unknown, errors: ErrorEnvelope[]): void {
    if (!isPlainObject(raw) || typeof raw.surfaceId !== "string" || raw.surfaceId.length === 0 ||
      !Array.isArray(raw.components) || raw.components.length === 0 || Object.keys(raw).length !== 2) {
      errors.push(errorEnvelope({
        code: "VALIDATION_FAILED",
        ...(isPlainObject(raw) && typeof raw.surfaceId === "string" ? { surfaceId: raw.surfaceId } : {}),
        path: "/updateComponents",
        message: "updateComponents requires only surfaceId and a non-empty components array.",
      }));
      return;
    }
    const surface = this.#surfaces.get(raw.surfaceId);
    if (!surface) {
      errors.push(
        errorEnvelope({
          code: "SURFACE_NOT_FOUND",
          surfaceId: raw.surfaceId,
          message: `Surface '${raw.surfaceId}' does not exist.`,
        }),
      );
      return;
    }
    const error = surface.setComponents(raw.components, this.#validationConfig);
    if (error) errors.push(errorEnvelope(error));
  }

  #handleUpdateDataModel(raw: unknown, errors: ErrorEnvelope[]): void {
    if (!isPlainObject(raw) || typeof raw.surfaceId !== "string" || !("value" in raw)) {
      errors.push(errorEnvelope({ code: "VALIDATION_FAILED", message: "updateDataModel requires surfaceId and value." }));
      return;
    }
    const surface = this.#surfaces.get(raw.surfaceId);
    if (!surface) {
      errors.push(
        errorEnvelope({
          code: "SURFACE_NOT_FOUND",
          surfaceId: raw.surfaceId,
          message: `Surface '${raw.surfaceId}' does not exist.`,
        }),
      );
      return;
    }
    const path = typeof raw.path === "string" ? raw.path : "/";
    try {
      surface.dataModel.set(path, raw.value);
    } catch (err) {
      const code = err instanceof DataModelError ? err.code : "DATA_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      errors.push(errorEnvelope({ code, surfaceId: raw.surfaceId, path, message }));
    }
  }

  #handleDeleteSurface(raw: unknown, errors: ErrorEnvelope[]): void {
    if (!isPlainObject(raw) || typeof raw.surfaceId !== "string") {
      errors.push(errorEnvelope({ code: "VALIDATION_FAILED", message: "deleteSurface requires a string surfaceId." }));
      return;
    }
    const surface = this.#surfaces.get(raw.surfaceId);
    if (!surface) {
      errors.push(
        errorEnvelope({
          code: "SURFACE_NOT_FOUND",
          surfaceId: raw.surfaceId,
          message: `Surface '${raw.surfaceId}' does not exist.`,
        }),
      );
      return;
    }
    this.#surfaces.delete(raw.surfaceId);
    surface.dispose();
    for (const [functionCallId, pending] of this.#pendingCalls) {
      if (pending.surface !== surface) continue;
      this.#pendingCalls.delete(functionCallId);
      pending.reject({ code: "CANCELLED", message: `Surface '${surface.id}' was deleted.`, functionCallId });
    }
    this.onSurfaceDeleted.emit(raw.surfaceId);
  }

  #handleCallRendererFunction(raw: unknown, errors: ErrorEnvelope[]): void {
    if (!isPlainObject(raw) || typeof raw.functionCallId !== "string" || raw.functionCallId.length === 0) {
      errors.push(errorEnvelope({ code: "INVALID_FUNCTION_CALL", message: "callRendererFunction requires functionCallId." }));
      return;
    }
    const functionCallId = raw.functionCallId;
    let surface: ManagedSurface | undefined;
    const sendResponseError = (code: string, message: string) => {
      this.send({ version: "1.0", rendererFunctionResponse: { functionCallId, error: { code, message } } }, surface);
    };
    const call = raw.callFunction;
    if (!isFunctionCall(call) || typeof call.catalogId !== "string") {
      sendResponseError("INVALID_FUNCTION_CALL", "callRendererFunction requires callFunction with '@call' and 'catalogId'.");
      return;
    }
    if (raw.surfaceId !== undefined) {
      surface = typeof raw.surfaceId === "string" ? this.#surfaces.get(raw.surfaceId) : undefined;
      if (!surface) {
        sendResponseError("INVALID_FUNCTION_CALL", `Surface not found: ${String(raw.surfaceId)}`);
        return;
      }
    }
    const catalog = this.#catalogs.get(call.catalogId);
    if (!catalog) {
      sendResponseError("INVALID_FUNCTION_CALL", `Catalog not found: ${call.catalogId}`);
      return;
    }
    const onValue = (value: unknown) => {
      this.send({ version: "1.0", rendererFunctionResponse: { functionCallId, value: value ?? null } }, surface);
    };
    const onError = (err: unknown) => {
      const code = err instanceof ExpressionError && err.code === "INVALID_FUNCTION_CALL" ? err.code : "EXECUTION_ERROR";
      sendResponseError(code, err instanceof Error ? err.message : String(err));
    };
    try {
      const value = evaluateAgentCall(call, catalog, this.#catalogs, surface);
      if (isPromiseLike(value)) void Promise.resolve(value).then(onValue, onError);
      else onValue(value);
    } catch (err) {
      onError(err);
    }
  }

  #handleAgentFunctionResponse(raw: unknown): void {
    if (!isPlainObject(raw) || typeof raw.functionCallId !== "string") return;
    const pending = this.#pendingCalls.get(raw.functionCallId);
    if (!pending) return;
    this.#pendingCalls.delete(raw.functionCallId);

    if (isPlainObject(raw.error)) {
      const err = {
        code: typeof raw.error.code === "string" ? raw.error.code : "EXECUTION_ERROR",
        message: typeof raw.error.message === "string" ? raw.error.message : "Agent function failed.",
        functionCallId: raw.functionCallId,
      };
      pending.reject(err);
      return;
    }

    const value = raw.value;
    for (const fn of pending.onResolveList) fn(value);
    pending.resolve(value);
  }

  #dispatchAgentCall(
    surface: ManagedSurface,
    call: { readonly "@call": string; readonly catalogId?: string; readonly args?: Readonly<Record<string, unknown>> },
  ): AgentCallHandle {
    const functionCallId = `call-${this.#nextCallId++}`;
    let resolve!: (value: unknown) => void;
    let reject!: (err: { readonly code: string; readonly message: string; readonly functionCallId: string }) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Prevent unhandled rejection noise when caller handles errors via synchronous onResult hooks.
    promise.catch(() => {});

    const pending: PendingAgentCall = {
      functionCallId,
      surface,
      resolve,
      reject(err) {
        reject(err);
        for (const fn of pending.onRejectList) fn(err);
      },
      onResolveList: [],
      onRejectList: [],
    };
    this.#pendingCalls.set(functionCallId, pending);

    this.send({
      version: "1.0",
      callAgentFunction: {
        surfaceId: surface.id,
        functionCallId,
        callFunction: call,
      },
    }, surface);

    return {
      functionCallId,
      promise,
      onResult(onResolve, onReject) {
        pending.onResolveList.push(onResolve);
        pending.onRejectList.push(onReject);
      },
    };
  }
}

type ErrorEnvelope = Extract<OutboundMessage, { error: SurfaceError }>;

function errorEnvelope(error: SurfaceError): ErrorEnvelope {
  return { version: "1.0", error };
}
