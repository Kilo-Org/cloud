// Test-only stub for the `cloudflare:durable-objects` module so node-environment
// vitest can import worker code that marks Durable Object RPCs as retryable.
// vitest.config.ts aliases the module here; the real one only exists under
// workerd. The real `retryable()` records the mark on each function object, so
// this mirrors that and lets a test tell a marked method from an unmarked one.
const marked = new WeakSet<(...args: never[]) => unknown>();

export function retryable(...methods: ((...args: never[]) => unknown)[]): void {
  for (const method of methods) {
    if (typeof method !== 'function') {
      // Same contract as the real module: a bound copy or a stale property
      // reference must fail loudly rather than silently drop the mark.
      throw new TypeError('retryable() takes the original prototype functions');
    }
    marked.add(method);
  }
}

/** Whether `method` carries the retry mark. Tests only. */
export function isRetryable(method: (...args: never[]) => unknown): boolean {
  return marked.has(method);
}
