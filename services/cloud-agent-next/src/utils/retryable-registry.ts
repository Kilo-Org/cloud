import { retryable } from 'cloudflare:durable-objects';

const registered = new WeakSet<object>();

/**
 * Marks methods on the class prototype and remembers the original function
 * objects, so a wrapper (Sentry's method cache, a test double) can re-apply the
 * mark to the function the runtime will actually call.
 */
export function markRetryable(...methods: ReadonlyArray<(...args: never[]) => unknown>): void {
  retryable(...methods);
  for (const method of methods) registered.add(method);
}

export function isRetryableFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === 'function';
}

export function isRegisteredRetryable(method: unknown): boolean {
  return typeof method === 'function' && registered.has(method);
}

/**
 * The RPC method names whose nearest declaration under `prototype` was passed
 * to `markRetryable`. The nearest declaration decides: an override that was not
 * marked shadows a marked base method, so the re-mark after Sentry
 * instrumentation never makes a non-read override retryable.
 *
 * Read it before Sentry instrumentation wraps the methods: the wrapper does not
 * carry the mark, so a later check on a wrapper function cannot find it.
 */
export function retryableMethodNames(prototype: object): ReadonlySet<string> {
  const names = new Set<string>();
  const declared = new Set<string>();
  for (
    let current: object | null = prototype;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (declared.has(name)) continue;
      declared.add(name);
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (descriptor !== undefined && isRegisteredRetryable(descriptor.value)) names.add(name);
    }
  }
  return names;
}
