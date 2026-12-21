/**
 * Node unit tests import Durable Object classes but run outside workerd, so
 * `cloudflare:durable-objects` is unavailable. The mark is a runtime hint for
 * the platform; a no-op keeps the classes importable. Workers-runtime suites
 * use the real module.
 */
export function retryable(..._methods: ((...args: never[]) => unknown)[]): void {}
