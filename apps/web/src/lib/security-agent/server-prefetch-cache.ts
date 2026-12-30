import 'server-only';
import { cache } from 'react';

const getRequestSecurityAgentConfigPromises = cache(() => new Map<string, Promise<unknown>>());

/**
 * Shares the layout's prefetched config query promise with route-level server
 * prefetches in the same render. Outside a server render React.cache returns a
 * fresh map per call, so tests and other callers never share state.
 */
export function getRequestSecurityAgentConfigPromise(
  organizationId: string
): Promise<unknown> | undefined {
  return getRequestSecurityAgentConfigPromises().get(organizationId);
}

export function rememberRequestSecurityAgentConfigPromise(
  organizationId: string,
  promise: Promise<unknown>
): void {
  const promises = getRequestSecurityAgentConfigPromises();
  if (promises.has(organizationId)) return;
  promises.set(organizationId, promise);
  // Keep rejected entries so a page prefetch that reads after the layout query
  // rejected still reuses the failure instead of issuing a duplicate request.
  // Consume the rejection so the stored promise does not become unhandled.
  void promise.catch(() => {});
}
