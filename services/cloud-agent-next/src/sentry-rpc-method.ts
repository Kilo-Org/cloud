import { AsyncLocalStorage } from 'node:async_hooks';
import { getDefaultIsolationScope, getIsolationScope, setTag } from '@sentry/core';
import type { CloudAgentSentryIdentity } from './shared/sentry.js';
import type { SentryIdentityReader } from './sentry-identity.js';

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
const contextWrappedPrototypes = new WeakSet<object>();

export type DurableObjectSentryContext = {
  component: string;
  identity: Pick<CloudAgentSentryIdentity, 'sessionId' | 'sandboxId'>;
  readIdentity?: SentryIdentityReader;
  release?: string;
  environment?: string;
};

const durableObjectContexts = new WeakMap<object, DurableObjectSentryContext>();
const activeDurableObjectContext = new AsyncLocalStorage<DurableObjectSentryContext>();

export function registerDurableObjectSentryContext(
  instance: object,
  context: DurableObjectSentryContext
): void {
  durableObjectContexts.set(instance, context);
}

export function currentDurableObjectSentryContext(): DurableObjectSentryContext | undefined {
  return activeDurableObjectContext.getStore();
}

export function runInDurableObjectSentryContext<T>(
  context: DurableObjectSentryContext,
  fn: () => T
): T {
  return activeDurableObjectContext.run(context, fn);
}

function enterDurableObjectContext<T>(instance: unknown, fn: () => T): T {
  if (typeof instance !== 'object' || instance === null) return fn();
  const context = durableObjectContexts.get(instance);
  if (context === undefined || activeDurableObjectContext.getStore() === context) return fn();
  return activeDurableObjectContext.run(context, fn);
}

// The Sentry SDK skips methods it has already wrapped by looking them up in an
// isolate-wide map. Marking our outer context wrapper prevents the SDK from
// wrapping it on every later construction, which would put the SDK's capture
// outside the async context boundary.
const SENTRY_INSTRUMENTED_MAP_KEY = '__SENTRY_INSTRUMENTED_MAP__';

function markAsSentryInstrumented(value: object): void {
  const scope = globalThis as { [SENTRY_INSTRUMENTED_MAP_KEY]?: WeakMap<object, object> };
  const map = (scope[SENTRY_INSTRUMENTED_MAP_KEY] ??= new WeakMap());
  map.set(value, value);
}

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

// Once any outer RPC method or built-in handler enters `callPath`, no nested
// call can be the RPC entry point, so a boolean sentinel is all that is needed.
const callPath = new AsyncLocalStorage<true>();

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
          // A nested helper keeps the enclosing call path and its promise. It
          // cannot be the RPC entry point, so entering another scope and
          // wrapping its result would only add overhead.
          if (callPath.getStore() === true) return Reflect.apply(target, thisArg, args);
          return callPath.run(true, () => {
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
 * Wraps the final prototype methods with the active Durable Object instance
 * context. Call this after the Sentry SDK has replaced the prototype methods so
 * this wrapper sits above the SDK wrapper and its asynchronous capture observes
 * the instance's context for the whole invocation.
 */
export function wrapDurableObjectMethodContext(prototype: object): void {
  for (
    let current: object | null = prototype;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current) as object | null
  ) {
    if (contextWrappedPrototypes.has(current)) continue;
    contextWrappedPrototypes.add(current);
    for (const name of Object.getOwnPropertyNames(current)) {
      if (RESERVED_METHOD_NAMES.has(name)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (!descriptor || typeof descriptor.value !== 'function') continue;
      const method = descriptor.value as (this: unknown, ...args: unknown[]) => unknown;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        return enterDurableObjectContext(this, () => Reflect.apply(method, this, args));
      };
      markAsSentryInstrumented(wrapped);
      try {
        Object.defineProperty(current, name, { ...descriptor, value: wrapped });
      } catch {
        // A non-configurable method keeps its previous function.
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
          return enterDurableObjectContext(instance, () => {
            if (callPath.getStore() === true) return Reflect.apply(handler, this, args);
            return callPath.run(true, () => Reflect.apply(handler, this, args));
          });
        },
      });
    } catch {
      // A non-configurable handler stays as the SDK installed it.
    }
  }
}
