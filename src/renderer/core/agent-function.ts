import { resolveDataPath, SurfaceDataModel } from "./data-model.ts";
import { ExpressionError, isDataBinding, isFunctionCall, unescapeAtKey } from "./expressions.ts";
import {
  checkCallPermission, invalidCall, mapCallResult, readCallArgs, settleValues, validateCallArgs, validateWrittenArgs, type FunctionCall,
} from "./function-call.ts";
import type { ManagedSurface } from "./surface.ts";
import { isPlainObject, type CompiledCatalog, type FunctionContext } from "./types.ts";

const MAX_ARGUMENT_DEPTH = 1000;

export function evaluateAgentCall(
  call: FunctionCall,
  catalog: CompiledCatalog,
  catalogs: ReadonlyMap<string, CompiledCatalog>,
  surface?: ManagedSurface,
): unknown {
  const dataModel = surface?.dataModel ?? new SurfaceDataModel();
  const resolvePath = (path: string) => resolveDataPath(path, "/");
  const checkPermission = (name: string, target: CompiledCatalog | undefined) => {
    const fn = target?.functions.get(name);
    if (fn) checkCallPermission(fn, "agent", false);
    return fn;
  };
  const resolveCatalog = (id: string | undefined) => id === undefined ? surface?.catalog : catalogs.get(id);

  function checkNestedCalls(value: unknown): void {
    const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
    while (stack.length > 0) {
      const { value, depth } = stack.pop()!;
      if (depth > MAX_ARGUMENT_DEPTH) throw new ExpressionError("Maximum dynamic argument nesting depth exceeded.");
      if (isFunctionCall(value)) {
        checkPermission(value["@call"], resolveCatalog(value.catalogId));
        for (const arg of Object.values(readCallArgs(value))) stack.push({ value: arg, depth: depth + 1 });
      } else if (Array.isArray(value) || isPlainObject(value)) {
        for (const child of Object.values(value)) stack.push({ value: child, depth: depth + 1 });
      }
    }
  }

  function resolveValue(value: unknown): unknown {
    if (isDataBinding(value)) return dataModel.get(resolvePath(value["@path"])) ?? null;
    if (isFunctionCall(value)) return evaluate(value, resolveCatalog(value.catalogId));
    if (Array.isArray(value)) return settleValues(value.map(resolveValue), (values) => values);
    if (!isPlainObject(value)) return value;
    const entries = Object.entries(value);
    return settleValues(entries.map(([, item]) => resolveValue(item)), (values) =>
      Object.fromEntries(entries.map(([key], i) => [unescapeAtKey(key), values[i]])));
  }

  function evaluate(targetCall: FunctionCall, target: CompiledCatalog | undefined, preflight = false): unknown {
    const rawArgs = readCallArgs(targetCall);
    const execute = prepare(targetCall["@call"], target, rawArgs);
    if (preflight) checkNestedCalls(rawArgs);
    return mapCallResult(resolveValue(rawArgs), (args) => execute(args as Record<string, unknown>));
  }

  function prepare(name: string, target: CompiledCatalog | undefined, written?: Record<string, unknown>) {
    if (name === "@index") throw new ExpressionError("@index function can only be evaluated inside a collection template iteration scope.");
    const fn = checkPermission(name, target);
    const impl = fn?.implementation;
    if (!target || !fn || !impl) invalidCall(`Function not found: ${name}`);
    if (written) validateWrittenArgs(fn, target, written);
    const context: FunctionContext = {
      surfaceId: surface?.id ?? "",
      dataModel,
      dataPath: "/",
      userActivation: false,
      index: undefined,
      resolvePath,
      resolveValue: (value) => {
        checkNestedCalls(value);
        return resolveValue(value);
      },
      checkFunction: (nestedName) => { checkPermission(nestedName, target); },
      invokeFunction: (nestedName, args, catalogId) =>
        prepare(nestedName, catalogId === undefined ? target : catalogs.get(catalogId))(args),
    };
    return (args: Record<string, unknown>): unknown => impl.execute(validateCallArgs(fn, target, args), context);
  }

  return evaluate(call, catalog, true);
}
