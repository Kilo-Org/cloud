import { AsyncLocalStorage } from 'node:async_hooks';
import type { CloudAgentSentryIdentity } from './shared/sentry.js';
import type { SentryIdentityReader } from './sentry-identity.js';

export type DurableObjectSentryContext = {
  component: string;
  identity: Pick<CloudAgentSentryIdentity, 'sessionId' | 'sandboxId'>;
  readIdentity?: SentryIdentityReader;
  release?: string;
  environment?: string;
  waitUntil?: (promise: Promise<unknown>) => void;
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

/**
 * Records the Durable Object RPC method that produced an error.
 *
 * A method calls another method on the same instance during normal work, and a
 * built-in handler calls methods too, so only the outermost call of an
 * invocation that did not start in a built-in handler is an RPC entry point.
 * The base error fingerprint then stays unchanged for a failure raised by a
 * helper of `fetch` or `alarm`.
 */
const rpcMethodByError = new WeakMap<object, string>();

export function rpcMethodForError(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return rpcMethodByError.get(error);
}

export function recordRpcMethod(error: unknown, method: string): void {
  if (typeof error !== 'object' || error === null) return;
  // Methods can await one shared rejected promise; the client sends only the
  // first capture of an error object, so the first writer is the capture's.
  if (rpcMethodByError.has(error)) return;
  rpcMethodByError.set(error, method);
}

const BUILT_IN_HANDLER_NAMES = [
  'fetch',
  'alarm',
  'webSocketMessage',
  'webSocketClose',
  'webSocketError',
] as const;

const BUILT_IN_HANDLER_NAME_SET = new Set<string>(BUILT_IN_HANDLER_NAMES);
const wrappedPrototypes = new WeakSet<object>();

// Method names the runtime never dispatches over RPC.
const RESERVED_METHOD_NAMES = new Set<string>(['constructor', 'connect', 'dup']);

export type DurableObjectErrorHandler = (
  error: unknown,
  context: DurableObjectSentryContext,
  rpcMethod: string | undefined
) => void;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function handleFailure(
  onError: DurableObjectErrorHandler,
  error: unknown,
  context: DurableObjectSentryContext,
  rpcMethod: string | undefined
): void {
  if (rpcMethod !== undefined) {
    try {
      recordRpcMethod(error, rpcMethod);
    } catch {
      // Recording must not alter the original exception.
    }
  }
  try {
    onError(error, context, rpcMethod);
  } catch {
    // Error reporting must not alter the original exception.
  }
}

function wrapMethod(
  original: (this: unknown, ...args: unknown[]) => unknown,
  rpcMethod: string | undefined,
  onError: DurableObjectErrorHandler,
  boundInstance?: object
): (this: unknown, ...args: unknown[]) => unknown {
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const instance =
      boundInstance ?? (typeof this === 'object' && this !== null ? this : undefined);
    const registered = instance === undefined ? undefined : durableObjectContexts.get(instance);
    const context = registered ?? activeDurableObjectContext.getStore();
    if (context === undefined) return Reflect.apply(original, this, args);
    // A method called by another method or built-in handler on the same
    // instance is part of the outer invocation and is captured there.
    if (activeDurableObjectContext.getStore() === context) {
      return Reflect.apply(original, this, args);
    }
    return activeDurableObjectContext.run(context, () => {
      let result: unknown;
      try {
        result = Reflect.apply(original, this, args);
      } catch (error) {
        handleFailure(onError, error, context, rpcMethod);
        throw error;
      }
      if (!isThenable(result)) return result;
      const onRejected = (error: unknown) => {
        handleFailure(onError, error, context, rpcMethod);
      };
      if (result instanceof Promise) {
        // Keep the method's promise identity for callers while observing the
        // rejection; the observer never throws, so it cannot become unhandled.
        void result.then(undefined, onRejected);
        return result;
      }
      return Promise.resolve(result).then(undefined, error => {
        onRejected(error);
        throw error;
      });
    });
  };
  try {
    Object.defineProperties(wrapped, {
      name: { value: original.name, configurable: true },
      length: { value: original.length, configurable: true },
    });
  } catch {
    // Keep the wrapper even if a property cannot be redefined.
  }
  return wrapped;
}

/**
 * Wraps each RPC and built-in handler method on the prototype chain once with
 * context entry and error-only capture. Returns the nearest wrapper per method
 * name, or undefined when the prototype was already wrapped.
 */
export function wrapDurableObjectPrototype(
  prototype: object,
  onError: DurableObjectErrorHandler
): ReadonlyMap<string, unknown> | undefined {
  if (wrappedPrototypes.has(prototype)) return undefined;
  const wrappedByName = new Map<string, unknown>();
  for (
    let current: object | null = prototype;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current) as object | null
  ) {
    // An earlier wrapped subclass already wrapped its whole prototype chain.
    if (wrappedPrototypes.has(current)) break;
    wrappedPrototypes.add(current);
    for (const name of Object.getOwnPropertyNames(current)) {
      if (RESERVED_METHOD_NAMES.has(name)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (!descriptor || typeof descriptor.value !== 'function') continue;
      const original = descriptor.value as (this: unknown, ...args: unknown[]) => unknown;
      const isBuiltIn = BUILT_IN_HANDLER_NAME_SET.has(name);
      const wrapped = wrapMethod(original, isBuiltIn ? undefined : name, onError);
      try {
        Object.defineProperty(current, name, { ...descriptor, value: wrapped });
        if (!wrappedByName.has(name)) wrappedByName.set(name, wrapped);
      } catch {
        // A non-configurable method keeps its original function.
        if (!wrappedByName.has(name)) wrappedByName.set(name, original);
      }
    }
  }
  return wrappedByName;
}

/**
 * Wraps the built-in handlers installed as own properties on the instance, so
 * class fields and runtime-installed handlers still capture uncaught errors
 * without being labeled as RPC methods.
 */
export function wrapDurableObjectBuiltInHandlers(
  instance: object,
  onError: DurableObjectErrorHandler
): void {
  for (const name of BUILT_IN_HANDLER_NAMES) {
    const descriptor = Object.getOwnPropertyDescriptor(instance, name);
    if (!descriptor || typeof descriptor.value !== 'function') continue;
    const original = descriptor.value as (this: unknown, ...args: unknown[]) => unknown;
    const wrapped = wrapMethod(original, undefined, onError, instance);
    try {
      Object.defineProperty(instance, name, { ...descriptor, value: wrapped });
    } catch {
      // A non-configurable handler keeps its original function.
    }
  }
}
