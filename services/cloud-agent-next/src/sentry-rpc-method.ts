import { getDefaultIsolationScope, getIsolationScope, setTag } from '@sentry/core';

/**
 * Records the Durable Object RPC method that produced an error.
 *
 * The SDK's Durable Object instrumentation captures a failed RPC method itself
 * and does not name the method in the capture hint, so the fact comes from the
 * wrapper below the SDK's. Wrappers nest for a method that calls another one on
 * the same instance, and the outer wrapper writes last, so the method the caller
 * invoked wins over an internal call.
 */
const rpcMethodByError = new WeakMap<object, string>();
const wrappedPrototypes = new WeakSet<object>();

// Method names the runtime never dispatches over RPC. They are instrumented as
// own properties by the SDK and must not record an RPC method.
const RESERVED_METHOD_NAMES = new Set([
  'constructor',
  'connect',
  'dup',
  'fetch',
  'alarm',
  'webSocketMessage',
  'webSocketClose',
  'webSocketError',
]);

export function rpcMethodForError(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return rpcMethodByError.get(error);
}

function recordRpcMethod(error: unknown, method: string): void {
  if (typeof error === 'object' && error !== null) {
    rpcMethodByError.set(error, method);
    return;
  }
  // A rejection without a value has no object to key on. A tag on the
  // invocation's current scope carries the method to the capture. The default
  // scopes are shared by the whole isolate, so they are never tagged.
  if (getIsolationScope() !== getDefaultIsolationScope()) setTag('rpcMethod', method);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Wraps the RPC methods reachable from `prototype` so a thrown error remembers
 * the method that produced it. Run this before the SDK wraps the same prototype:
 * the SDK wrapper then sits above this one, so its capture sees the record.
 */
export function recordRpcMethodFailures(prototype: object): void {
  for (
    let current: object | null = prototype;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current) as object | null
  ) {
    // The known prototype already carries this wrapper below any wrapper the
    // SDK added, so wrapping it again on every construction would only nest.
    if (wrappedPrototypes.has(current)) continue;
    wrappedPrototypes.add(current);
    for (const name of Object.getOwnPropertyNames(current)) {
      if (RESERVED_METHOD_NAMES.has(name)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (!descriptor || typeof descriptor.value !== 'function') continue;
      const method = descriptor.value as (...args: unknown[]) => unknown;
      const wrapped = new Proxy(method, {
        apply(target, thisArg, args) {
          let result: unknown;
          try {
            result = Reflect.apply(target, thisArg, args);
          } catch (error) {
            recordRpcMethod(error, name);
            throw error;
          }
          if (!isThenable(result)) return result;
          return Promise.resolve(result).catch((error: unknown) => {
            recordRpcMethod(error, name);
            throw error;
          });
        },
      });
      try {
        Object.defineProperty(current, name, { ...descriptor, value: wrapped });
      } catch {
        // A non-configurable method keeps its original function.
      }
    }
  }
}
