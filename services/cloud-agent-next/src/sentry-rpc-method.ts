import { AsyncLocalStorage } from 'node:async_hooks';
import { getDefaultIsolationScope, getIsolationScope, setTag } from '@sentry/core';

/**
 * Records the Durable Object RPC method that produced an error.
 *
 * The SDK's Durable Object instrumentation captures a failed RPC method itself
 * and does not name the method in the capture hint, so the fact comes from the
 * wrapper below the SDK's. A method calls another method on the same instance
 * during normal work, and a built-in handler calls methods too, so only the
 * outermost call of an invocation that did not start in a built-in handler is
 * an RPC entry point. The base error fingerprint then stays unchanged for a
 * failure raised by a helper of `fetch` or `alarm`.
 */
const rpcMethodByError = new WeakMap<object, string>();
const wrappedPrototypes = new WeakSet<object>();

const BUILT_IN_HANDLER_NAMES = [
  'fetch',
  'alarm',
  'webSocketMessage',
  'webSocketClose',
  'webSocketError',
] as const;

// Method names the runtime never dispatches over RPC. They are instrumented as
// own properties by the SDK and must not record an RPC method.
const RESERVED_METHOD_NAMES = new Set<string>([
  'constructor',
  'connect',
  'dup',
  ...BUILT_IN_HANDLER_NAMES,
]);

type CallPath = {
  depth: number;
  builtIn: boolean;
};

const callPath = new AsyncLocalStorage<CallPath>();

export function rpcMethodForError(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return rpcMethodByError.get(error);
}

function recordRpcMethod(error: unknown, method: string): void {
  if (typeof error === 'object' && error !== null) {
    // Methods can await one shared rejected promise; the SDK sends only the
    // first capture of an error object, so the first writer is the capture's.
    if (rpcMethodByError.has(error)) return;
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
 * The call context for one instrumented method call, and whether that call is
 * the RPC entry point of its invocation. A call made by the runtime, or by test
 * code that drives the instance directly, has no enclosing call. A call made by
 * another method is nested and keeps the outer method's record.
 */
function enterCall(): { store: CallPath; recordable: boolean } {
  const enclosing = callPath.getStore();
  return {
    store: { depth: (enclosing?.depth ?? 0) + 1, builtIn: enclosing?.builtIn ?? false },
    recordable: enclosing === undefined || (enclosing.depth === 0 && !enclosing.builtIn),
  };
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
          const { store, recordable } = enterCall();
          return callPath.run(store, () => {
            let result: unknown;
            try {
              result = Reflect.apply(target, thisArg, args);
            } catch (error) {
              if (recordable) recordRpcMethod(error, name);
              throw error;
            }
            if (!isThenable(result)) return result;
            return Promise.resolve(result).catch((error: unknown) => {
              if (recordable) recordRpcMethod(error, name);
              throw error;
            });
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

/**
 * Marks the built-in handlers the SDK installed on `instance` as the start of a
 * non-RPC invocation, so a method they call keeps the base fingerprint. The SDK
 * binds each handler before it installs it, so wrapping the own property keeps
 * the handler's original receiver.
 */
export function markBuiltInHandlers(instance: object): void {
  for (const name of BUILT_IN_HANDLER_NAMES) {
    const descriptor = Object.getOwnPropertyDescriptor(instance, name);
    if (!descriptor || typeof descriptor.value !== 'function') continue;
    const handler = descriptor.value as (...args: unknown[]) => unknown;
    try {
      Object.defineProperty(instance, name, {
        ...descriptor,
        value: function (this: unknown, ...args: unknown[]) {
          return callPath.run({ depth: 0, builtIn: true }, () =>
            Reflect.apply(handler, this, args)
          );
        },
      });
    } catch {
      // A non-configurable handler stays as the SDK installed it.
    }
  }
}
