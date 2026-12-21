// Minimal stub for the `cloudflare:durable-objects` module so node-environment vitest can
// import Durable Object classes whose static blocks call `retryable()`. It validates arguments
// like workerd does but records no marks: tests assert observable behavior, not registrations.
export function retryable(...methods: unknown[]): void {
  for (const method of methods) {
    if (typeof method !== 'function') throw new TypeError('retryable() expects functions');
  }
}
