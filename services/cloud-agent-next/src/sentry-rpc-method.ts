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

type PendingNestedFailure = {
  onError: DurableObjectErrorHandler;
  error: unknown;
  context: DurableObjectSentryContext;
  wasHandled: () => boolean;
};

type DurableObjectInvocation = {
  context: DurableObjectSentryContext;
  settled: boolean;
  handledErrors: Set<unknown>;
  pendingNestedFailures: PendingNestedFailure[];
  nestedPromises: WeakMap<Promise<unknown>, InvocationNestedPromise>;
};

const durableObjectContexts = new WeakMap<object, DurableObjectSentryContext>();
const activeDurableObjectContext = new AsyncLocalStorage<DurableObjectInvocation>();

function createInvocation(context: DurableObjectSentryContext): DurableObjectInvocation {
  return {
    context,
    settled: false,
    handledErrors: new Set(),
    pendingNestedFailures: [],
    nestedPromises: new WeakMap(),
  };
}

export function registerDurableObjectSentryContext(
  instance: object,
  context: DurableObjectSentryContext
): void {
  durableObjectContexts.set(instance, context);
}

export function currentDurableObjectSentryContext(): DurableObjectSentryContext | undefined {
  return activeDurableObjectContext.getStore()?.context;
}

export function runInDurableObjectSentryContext<T>(
  context: DurableObjectSentryContext,
  fn: () => T
): T {
  const invocation = createInvocation(context);
  return activeDurableObjectContext.run(invocation, () => {
    let result: T;
    try {
      result = fn();
    } catch (error) {
      settleInvocation(invocation);
      throw error;
    }
    if (!isThenable(result)) {
      settleInvocation(invocation);
      return result;
    }
    if (result instanceof Promise) {
      observePromise(
        result,
        () => settleInvocation(invocation),
        () => settleInvocation(invocation)
      );
    } else {
      // Custom thenables are returned untouched: invoking `then` eagerly can
      // execute a lazy thenable twice or consume a single-shot result.
      settleInvocation(invocation);
    }
    return result;
  });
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
const wrappedMethods = new WeakSet<object>();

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
  rpcMethod: string | undefined,
  invocation?: DurableObjectInvocation
): void {
  if (invocation !== undefined) {
    if (invocation.handledErrors.has(error)) return;
    invocation.handledErrors.add(error);
  }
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

function settleInvocation(invocation: DurableObjectInvocation): void {
  if (invocation.settled) return;
  invocation.settled = true;
  const pending = invocation.pendingNestedFailures;
  invocation.pendingNestedFailures = [];
  for (const failure of pending) {
    // A nested rejection propagated to the outer call is already captured with
    // the outer call's method; a rejection the outer call observed through
    // `await`, `then`, or `catch` is handled or propagated there.
    if (invocation.handledErrors.has(failure.error)) continue;
    if (failure.wasHandled()) continue;
    handleFailure(failure.onError, failure.error, failure.context, undefined, invocation);
  }
}

function recordNestedFailure(
  invocation: DurableObjectInvocation,
  onError: DurableObjectErrorHandler,
  error: unknown,
  context: DurableObjectSentryContext,
  wasHandled: () => boolean
): void {
  // Do not retain already-handled rejections until the invocation settles:
  // long-lived invocations can catch the same failure repeatedly.
  if (wasHandled()) return;
  if (invocation.handledErrors.has(error)) return;
  if (!invocation.settled) {
    invocation.pendingNestedFailures.push({ onError, error, context, wasHandled });
    return;
  }
  handleFailure(onError, error, context, undefined, invocation);
}

function observePromise(
  promise: Promise<unknown>,
  onFulfilled: () => void,
  onRejected: (error: unknown) => void
): void {
  // An intrinsic `then` leaves the method's promise identity intact while
  // observing settlement. Neither handler throws, so the derived promise
  // fulfills. An observation failure must still settle the invocation.
  try {
    void Promise.prototype.then.call(promise, onFulfilled, onRejected);
  } catch (error) {
    onRejected(error);
  }
}

type NestedObservation = {
  original: object;
  nativePromise: boolean;
  markDetached: () => void;
};

type InvocationNestedPromise = {
  observation: NestedObservation;
  wrapper: Promise<unknown>;
};

const nestedObservations = new WeakMap<object, NestedObservation>();

function isObjectLike(value: unknown): value is object {
  return (typeof value === 'object' || typeof value === 'function') && value !== null;
}

/**
 * Prepares a promise handed to `DurableObjectState.waitUntil` for detached
 * observation and returns the value that must be passed to the native
 * `waitUntil`. The runtime consumes the promise through `then`, which would
 * otherwise look like the outer method handling the rejection, while its
 * failure still needs to be reported. A wrapper must be unwrapped because a
 * Proxy around a Promise lacks the `[[PromiseState]]` internal slot the native
 * method may brand-check.
 */
export function prepareDurableObjectWaitUntilPromise(
  value: unknown,
  onError: DurableObjectErrorHandler
): unknown {
  if (!isObjectLike(value)) return value;
  const observation = nestedObservations.get(value);
  if (observation !== undefined) {
    observation.markDetached();
    return observation.nativePromise ? observation.original : value;
  }
  if (value instanceof Promise) {
    const invocation = activeDurableObjectContext.getStore();
    if (invocation !== undefined) {
      const nested = invocation.nestedPromises.get(value);
      if (nested !== undefined) {
        nested.observation.markDetached();
        return value;
      }
      const context = invocation.context;
      observePromise(
        value,
        () => {},
        error => {
          recordNestedFailure(invocation, onError, error, context, () => false);
        }
      );
    }
  }
  return value;
}

function wrapNestedPromise(
  promise: Promise<unknown>,
  invocation: DurableObjectInvocation,
  onError: DurableObjectErrorHandler,
  context: DurableObjectSentryContext,
  onObserved?: () => void
): Promise<unknown> {
  const existing = invocation.nestedPromises.get(promise);
  if (existing !== undefined) return existing.wrapper;
  if (nestedObservations.has(promise)) return promise;
  let observed = false;
  let detached = false;
  const markObserved = () => {
    if (observed) return;
    observed = true;
    onObserved?.();
  };
  const wasHandled = () => !detached && observed;
  const observation: NestedObservation = {
    original: promise,
    nativePromise: true,
    markDetached: () => {
      detached = true;
    },
  };
  // A Proxy around the native promise is still `instanceof Promise`, forwards
  // every property, and intercepts only `then` so we can tell whether the
  // outer method is going to observe the rejection. Await, Promise.resolve,
  // Promise.all, and `catch`/`finally` all look up `then` dynamically for a
  // non-native promise object.
  const wrapper = new Proxy(promise, {
    get(target, property, receiver) {
      if (property === 'then') {
        return (
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) => {
          const derived = target.then(onFulfilled, onRejected);
          const handlesRejection = typeof onRejected === 'function';
          if (handlesRejection) markObserved();
          if (isThenable(derived)) {
            // A rejection handler consumes this rejection. Without one the
            // derived promise carries the rejection: if its rejection is
            // handled through a later link in the chain, this rejection was
            // handled too; if the chain is left unobserved, the derived
            // wrapper reports it.
            return observeNestedDerived(
              derived,
              invocation,
              onError,
              context,
              handlesRejection ? undefined : markObserved
            );
          }
          return derived;
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  nestedObservations.set(wrapper, observation);
  invocation.nestedPromises.set(promise, { observation, wrapper });
  observePromise(
    promise,
    () => {},
    error => {
      recordNestedFailure(invocation, onError, error, context, wasHandled);
    }
  );
  return wrapper;
}

function wrapNestedThenable(
  thenable: object,
  invocation: DurableObjectInvocation,
  onError: DurableObjectErrorHandler,
  context: DurableObjectSentryContext
): object {
  if (nestedObservations.has(thenable)) return thenable;
  let detached = false;
  const observation: NestedObservation = {
    original: thenable,
    nativePromise: false,
    markDetached: () => {
      detached = true;
    },
  };
  // Custom thenables (such as Cloudflare RPC results) are observed lazily
  // when consumed: invoking `then` eagerly can execute a lazy thenable twice
  // or consume a single-shot result. Await, Promise adoption, and built-in
  // `catch`/`finally` all look up `then` dynamically.
  const wrapper = new Proxy(thenable, {
    get(target, property) {
      if (property === 'then') {
        const originalThen = Reflect.get(target, property, target) as unknown;
        if (typeof originalThen !== 'function') return originalThen;
        return (
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) => {
          const wrappedOnRejected = (reason: unknown) => {
            if (detached) {
              recordNestedFailure(invocation, onError, reason, context, () => false);
            }
            if (typeof onRejected === 'function') return onRejected(reason);
            throw reason;
          };
          const derived: unknown = Reflect.apply(
            originalThen as (...args: unknown[]) => unknown,
            target,
            [onFulfilled, wrappedOnRejected]
          );
          return isThenable(derived)
            ? observeNestedDerived(derived, invocation, onError, context)
            : derived;
        };
      }
      return Reflect.get(target, property, target) as unknown;
    },
  });
  nestedObservations.set(wrapper, observation);
  return wrapper;
}

function observeNestedDerived(
  value: unknown,
  invocation: DurableObjectInvocation,
  onError: DurableObjectErrorHandler,
  context: DurableObjectSentryContext,
  onObserved?: () => void
): unknown {
  if (value instanceof Promise) {
    return wrapNestedPromise(value, invocation, onError, context, onObserved);
  }
  if (isThenable(value)) {
    return wrapNestedThenable(value, invocation, onError, context);
  }
  return value;
}

function wrapTopLevelThenable(
  thenable: object,
  invocation: DurableObjectInvocation,
  onError: DurableObjectErrorHandler,
  context: DurableObjectSentryContext,
  rpcMethod: string | undefined
): object {
  if (nestedObservations.has(thenable)) return thenable;
  let reported = false;
  // Observe a custom thenable only when its consumer invokes `then`, preserving
  // lazy execution while still capturing the method failure.
  return new Proxy(thenable, {
    get(target, property) {
      if (property === 'then') {
        const originalThen = Reflect.get(target, property, target) as unknown;
        if (typeof originalThen !== 'function') return originalThen;
        return (
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null
        ) => {
          let consumerCallbackError: { value: unknown } | undefined;
          const rethrowConsumerError = (error: unknown): never => {
            consumerCallbackError = { value: error };
            throw error;
          };
          const wrappedOnFulfilled =
            typeof onFulfilled === 'function'
              ? (value: unknown) => {
                  try {
                    return onFulfilled(value);
                  } catch (error) {
                    return rethrowConsumerError(error);
                  }
                }
              : onFulfilled;
          const wrappedOnRejected = (reason: unknown) => {
            if (!reported) {
              reported = true;
              handleFailure(onError, reason, context, rpcMethod, invocation);
            }
            if (typeof onRejected === 'function') {
              try {
                return onRejected(reason);
              } catch (error) {
                return rethrowConsumerError(error);
              }
            }
            throw reason;
          };
          let derived: unknown;
          try {
            derived = Reflect.apply(originalThen as (...args: unknown[]) => unknown, target, [
              wrappedOnFulfilled,
              wrappedOnRejected,
            ]);
          } catch (error) {
            if (
              !(
                consumerCallbackError !== undefined && Object.is(consumerCallbackError.value, error)
              ) &&
              !reported
            ) {
              reported = true;
              handleFailure(onError, error, context, rpcMethod, invocation);
            }
            throw error;
          }
          return derived;
        };
      }
      return Reflect.get(target, property, target) as unknown;
    },
  });
}

function unwrapNestedPromise(value: unknown): unknown {
  if (!isObjectLike(value)) return value;
  return nestedObservations.get(value)?.original ?? value;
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
    const active = activeDurableObjectContext.getStore();
    const context = registered ?? active?.context;
    if (context === undefined) return Reflect.apply(original, this, args);
    // A method called by another method or built-in handler on the same
    // instance belongs to the outer invocation: it uses the outer method name
    // and context, but detached rejections must still be captured.
    if (active !== undefined && active.context === context) {
      const result = Reflect.apply(original, this, args);
      if (!isThenable(result)) return result;
      if (result instanceof Promise) {
        return wrapNestedPromise(result, active, onError, context);
      }
      return wrapNestedThenable(result, active, onError, context);
    }
    const invocation = createInvocation(context);
    return activeDurableObjectContext.run(invocation, () => {
      let result: unknown;
      try {
        result = Reflect.apply(original, this, args);
      } catch (error) {
        handleFailure(onError, error, context, rpcMethod, invocation);
        settleInvocation(invocation);
        throw error;
      }
      // A nested method may have returned an observation wrapper; callers of
      // the outer method must still receive the original promise identity.
      result = unwrapNestedPromise(result);
      if (!isThenable(result)) {
        settleInvocation(invocation);
        return result;
      }
      if (result instanceof Promise) {
        observePromise(
          result,
          () => settleInvocation(invocation),
          error => {
            handleFailure(onError, error, context, rpcMethod, invocation);
            settleInvocation(invocation);
          }
        );
      } else {
        result = wrapTopLevelThenable(result, invocation, onError, context, rpcMethod);
        settleInvocation(invocation);
      }
      return result;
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
  wrappedMethods.add(wrapped);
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
    // A second pass after subclass construction covers subclass field
    // initializers that replaced an already wrapped handler.
    if (wrappedMethods.has(original)) continue;
    const wrapped = wrapMethod(original, undefined, onError, instance);
    try {
      Object.defineProperty(instance, name, { ...descriptor, value: wrapped });
    } catch {
      // A non-configurable handler keeps its original function.
    }
  }
}
