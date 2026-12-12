/**
 * Node-test stand-in for the workerd-only `cloudflare:durable-objects` module.
 *
 * Durable Object classes import `retryable` and mark their idempotent reads in a
 * static block. Node unit tests do not run inside workerd, so the mark has no
 * runtime meaning there and this module makes it a no-op. Tests that run under
 * the real Workers runtime must use the genuine module instead.
 */
export function retryable(..._methods: ((...args: never[]) => unknown)[]): void {
  // No-op outside workerd: there is no automatic retry layer to mark for.
}
