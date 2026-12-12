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
