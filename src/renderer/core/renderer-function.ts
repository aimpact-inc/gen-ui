import { resolveDataPath } from "./data-model.ts";
import { ExpressionError, isDataBinding, isFunctionCall, unescapeAtKey } from "./expressions.ts";
import {
  checkCallPermission, isPromiseLike, mapCallResult, readCallArgs, settleValues, validateCallArgs, validateWrittenArgs, type FunctionCall,
} from "./function-call.ts";
import type { ManagedSurface } from "./surface.ts";
import { isPlainObject, type CompiledCatalog, type FunctionContext } from "./types.ts";

export interface EvaluationScope {
  readonly dataPath: string;
  readonly index: number | undefined;
  readonly userActivation: boolean;
  readonly inputVersion?: number;
}

export class RendererFunctions {
  readonly surface: ManagedSurface;
  #inputVersion = -1;
  #bindings = new WeakMap<FunctionCall, Map<string, { value: unknown }>>();

  constructor(surface: ManagedSurface) {
    this.surface = surface;
  }

  reactive(call: FunctionCall, dataPath: string, index: number | undefined): unknown {
    const inputVersion = this.surface.inputVersion;
    if (this.#inputVersion !== inputVersion) {
      this.#inputVersion = inputVersion;
      this.#bindings = new WeakMap();
    }
    let scopes = this.#bindings.get(call);
    if (!scopes) {
      scopes = new Map();
      this.#bindings.set(call, scopes);
    }
    const key = JSON.stringify([dataPath, index]);
    const prior = scopes.get(key);
    if (prior) return prior.value;
    const binding: { value: unknown } = { value: undefined };
    scopes.set(key, binding);
    const scope = { dataPath, index, inputVersion, userActivation: false };
    try {
      const result = this.evaluate(call, scope);
      if (isPromiseLike(result)) {
        void Promise.resolve(result).then((value) => {
          if (!this.#isCurrent(scope)) return;
          binding.value = value;
          this.surface.bumpVersion(false);
        }, (error) => {
          if (this.#isCurrent(scope)) this.report(error);
        });
      } else {
        binding.value = result;
      }
    } catch (error) {
      this.report(error);
    }
    return binding.value;
  }

  evaluate(call: FunctionCall, scope: EvaluationScope): unknown {
    const args = readCallArgs(call);
    const run = this.#prepare(call["@call"], this.surface.resolveCatalog(call.catalogId), scope, call.catalogId, args);
    return mapCallResult(this.resolveValue(args, scope), (value) => run(value as Record<string, unknown>));
  }

  resolveValue(value: unknown, scope: EvaluationScope): unknown {
    if (isDataBinding(value)) return this.surface.dataModel.get(resolveDataPath(value["@path"], scope.dataPath));
    if (isFunctionCall(value)) return this.evaluate(value, scope);
    if (Array.isArray(value)) return settleValues(value.map((item) => this.resolveValue(item, scope)), (items) => items);
    if (!isPlainObject(value)) return value;
    const entries = Object.entries(value);
    return settleValues(entries.map(([, item]) => this.resolveValue(item, scope)), (values) =>
      Object.fromEntries(entries.map(([key], i) => [unescapeAtKey(key), values[i]])));
  }

  report(error: unknown): void {
    const rpc = isPlainObject(error) && typeof error.functionCallId === "string";
    const code = error instanceof ExpressionError && error.code !== "INVALID_FUNCTION_CALL" ? error.code : "EXPRESSION_ERROR";
    const message = error instanceof Error ? error.message : rpc ? String(error.message) : String(error);
    this.surface.emitError({ code, message, surfaceId: this.surface.id, ...(rpc ? { functionCallId: String(error.functionCallId) } : {}) });
  }

  #isCurrent(scope: EvaluationScope): boolean {
    return !this.surface.disposed && (scope.inputVersion === undefined || scope.inputVersion === this.surface.inputVersion);
  }

  #prepare(name: string, catalog: CompiledCatalog | undefined, scope: EvaluationScope, catalogId?: string, written?: Record<string, unknown>) {
    if (name === "@index") {
      if (scope.index === undefined) throw new ExpressionError("@index function can only be evaluated inside a collection template iteration scope.");
      const index = scope.index;
      return (args: Record<string, unknown>) => index + (typeof args.offset === "number" && !Number.isNaN(args.offset) ? args.offset : 0);
    }
    if (name.startsWith("@")) throw new ExpressionError(`Unknown system function '${name}'.`);
    if (!catalog) {
      throw new ExpressionError(`No registered catalog resolves function '${name}' (catalogId: ${catalogId ?? this.surface.catalogId}).`);
    }
    const fn = catalog.functions.get(name);
    if (fn) checkCallPermission(fn, "renderer", scope.userActivation);
    if (fn && written) validateWrittenArgs(fn, catalog, written);
    return (args: Record<string, unknown>): unknown => {
      if (!this.#isCurrent(scope)) return undefined;
      const validated = fn ? validateCallArgs(fn, catalog, args) : args;
      if (!fn?.implementation) {
        return this.surface.callAgentFunction({ "@call": name, catalogId: catalog.id, args: validated });
      }
      const context: FunctionContext = {
        surfaceId: this.surface.id,
        dataModel: this.surface.dataModel,
        dataPath: scope.dataPath,
        userActivation: scope.userActivation,
        index: scope.index,
        resolvePath: (path) => resolveDataPath(path, scope.dataPath),
        resolveValue: (value) => this.resolveValue(value, scope),
        checkFunction: (nestedName) => {
          const nested = catalog.functions.get(nestedName);
          if (nested) checkCallPermission(nested, "renderer", scope.userActivation);
        },
        invokeFunction: (nestedName, nestedArgs, id) =>
          this.#prepare(nestedName, id === undefined ? catalog : this.surface.resolveCatalog(id), scope, id)(nestedArgs),
      };
      return fn.implementation.execute(validated, context);
    };
  }
}
