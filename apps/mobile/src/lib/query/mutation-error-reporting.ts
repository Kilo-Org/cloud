import { handleTrpcQueryError } from '@/lib/auth/trpc-unauthorized';
import { raiseBlockedAccountFromRefusal } from '@/lib/auth/blocked-account-raise';
import { reportTrpcError } from '@/lib/force-update-signal';
import { reportAppError } from '@/lib/telemetry/app-error-reporting';

/**
 * Global side effects for a failed mutation. `MutationCache.onError` runs these
 * for observer-backed mutations; detached sends call the same helper so a
 * failure that never creates a React Query mutation keeps parity.
 */
export function reportMutationCacheError(error: unknown): void {
  void handleTrpcQueryError(error);
  raiseBlockedAccountFromRefusal(error);
  reportTrpcError(error);
  reportAppError(error, { source: 'mutation' });
}
