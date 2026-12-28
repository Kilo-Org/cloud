// Test-only stub for the `cloudflare:durable-objects` module so node-environment
// vitest can import worker code that marks Durable Object RPCs as retryable.
// vitest.config.ts aliases the module here; the real one only exists under
// workerd. Only the argument contract is reproduced: the real `retryable()`
// throws when an argument is not a function, so a bound copy or a stale
// property reference fails loudly instead of silently dropping the mark.
export function retryable(...methods: ((...args: never[]) => unknown)[]): void {
  for (const method of methods) {
    if (typeof method !== 'function') {
      throw new TypeError('retryable() takes the original prototype functions');
    }
  }
}
