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

const retryableNames = new WeakMap<object, ReadonlySet<string>>();

function namesDeclaredOn(prototype: object): ReadonlySet<string> {
  let names = retryableNames.get(prototype);
  if (!names) {
    names = new Set(
      Object.getOwnPropertyNames(prototype).filter(name => {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
        return descriptor !== undefined && isRegisteredRetryable(descriptor.value);
      })
    );
    retryableNames.set(prototype, names);
  }
  return names;
}

/**
 * The RPC method names on `prototype` or a base prototype that were passed to
 * `markRetryable`. Read it before Sentry instrumentation wraps the methods: the
 * wrapper does not carry the mark, so a later check on a wrapper function cannot
 * find it.
 */
export function retryableMethodNames(prototype: object): ReadonlySet<string> {
  const names = new Set<string>();
  for (
    let current: object | null = prototype;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current) as object | null
  ) {
    for (const name of namesDeclaredOn(current)) names.add(name);
  }
  return names;
}
