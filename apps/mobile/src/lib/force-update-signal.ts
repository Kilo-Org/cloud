import { APP_UPDATE_REQUIRED_UPSTREAM_CODE } from '@kilocode/app-shared/app-version';

import { readTrpcErrorField } from '@/lib/trpc-error';

const recheckListeners = new Set<() => void>();
let flushScheduled = false;

/**
 * Notifies every recheck listener when the error carries
 * `upstreamCode === 'app_update_required'`. A refusal is authoritative at the
 * moment it is issued, but the server's min-version read is cached, so the
 * listener must re-check the uncached REST endpoint. Reports in the same tick
 * coalesce into one notification. Any other error is a no-op.
 */
export function reportTrpcError(error: unknown): void {
  if (readTrpcErrorField(error, 'upstreamCode') !== APP_UPDATE_REQUIRED_UPSTREAM_CODE) {
    return;
  }
  if (flushScheduled) {
    return;
  }
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    for (const listener of recheckListeners) {
      listener();
    }
  });
}

export function subscribeToForceUpdateRecheck(listener: () => void): () => void {
  recheckListeners.add(listener);
  return () => {
    recheckListeners.delete(listener);
  };
}
