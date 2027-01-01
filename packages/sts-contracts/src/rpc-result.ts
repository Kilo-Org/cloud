/**
 * Disposal and validation of one STS RPC result, for a consumer that reaches STS over a Worker
 * service binding: workerd gives every object an RPC call returns a disposer, and until it runs
 * the call stays open. This module is the STS-side twin of the UTS contracts' helpers, with no
 * dependency on them: the STS clients validate a binding answer here, at the boundary, once.
 */

/**
 * `Symbol.dispose` where the runtime has one. ES2024 defines none, so a consumer built for it
 * reads it here rather than from its lib; workerd and current Node have it.
 */
const runtimeDispose: unknown = Reflect.get(Symbol, 'dispose');
const DISPOSE = typeof runtimeDispose === 'symbol' ? runtimeDispose : undefined;

/**
 * Runs the RPC disposer of `result`, which workerd gives every object an RPC call returns. A
 * result that is not an object carries none, nor does any result where the runtime has no
 * `Symbol.dispose`. Reading the disposer and calling it are both inside the `try`, so a throwing
 * getter (a hostile Proxy, or `null`, whose property read throws) can never mask the outcome the
 * caller already reached.
 */
export function disposeRpcResult(result: unknown): void {
  if (DISPOSE === undefined || typeof result !== 'object' || result === null) return;
  try {
    const dispose: unknown = Reflect.get(result, DISPOSE);
    if (typeof dispose !== 'function') return;
    Reflect.apply(dispose, result, []);
  } catch {
    // Never mask a callback outcome or turn a late-result disposal into an unhandled rejection.
  }
}

/**
 * The structural shape of a schema `parseRpcResult` can validate an RPC answer with: a Zod
 * schema satisfies it, and so does any hand-written `safeParse`.
 */
export type RpcResultSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error?: unknown };
};

/** The outcome of `parseRpcResult`: the validated data, or the refusal beside `message`. */
export type ParseRpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: unknown; message: string };

/**
 * Validates one RPC answer against `schema` and disposes it exactly once, whatever the parse
 * said: the parse copies the plain data out first, and disposal runs in the `finally`, so a
 * malformed or rejected answer (including `null` or a primitive, whose disposer read would throw)
 * answers `ok: false` with `message` set to `errorMessage` instead of throwing a raw `TypeError`
 * here.
 */
export function parseRpcResult<T>(
  raw: unknown,
  schema: RpcResultSchema<T>,
  errorMessage: string
): ParseRpcResult<T> {
  try {
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? { ok: true, data: parsed.data }
      : { ok: false, error: parsed.error, message: errorMessage };
  } finally {
    disposeRpcResult(raw);
  }
}
