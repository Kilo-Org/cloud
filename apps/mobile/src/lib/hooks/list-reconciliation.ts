import { type QueryClient } from '@tanstack/react-query';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

/**
 * Shared reconciliation state for one cached list edited by several mutations.
 *
 * Cancelling a paused read returns its retryer to idle and removes the pause
 * from the query's state, so a second mutation sampling the query after the
 * first cancelled it would believe the list is current. That let it abort the
 * first mutation's reconciliation refetch and patch the old cached rows.
 * Marking the list before cancellation keeps every overlapping operation on
 * the reconciliation path until an invalidation read has settled.
 */
type ListReconciliation = {
  needed: boolean;
  token: number;
  authEpoch: number;
};

const reconciliationsByClient = new WeakMap<QueryClient, Map<string, ListReconciliation>>();

function reconciliationsFor(queryClient: QueryClient): Map<string, ListReconciliation> {
  let reconciliations = reconciliationsByClient.get(queryClient);
  if (!reconciliations) {
    reconciliations = new Map();
    reconciliationsByClient.set(queryClient, reconciliations);
  }
  return reconciliations;
}

/** True while the cached list needs a server read before it can be patched. */
export function isListReconciling(queryClient: QueryClient, listKeyHash: string): boolean {
  const reconciliations = reconciliationsByClient.get(queryClient);
  if (!reconciliations) {
    return false;
  }
  const state = reconciliations.get(listKeyHash);
  if (!state) {
    return false;
  }
  if (state.authEpoch !== currentAuthEpoch()) {
    reconciliations.delete(listKeyHash);
    return false;
  }
  return state.needed && !isSignOutActive();
}

/** Marks the list as needing reconciliation until the next read settles. */
export function markListNeedsReconcile(queryClient: QueryClient, listKeyHash: string): void {
  const reconciliations = reconciliationsFor(queryClient);
  const authEpoch = currentAuthEpoch();
  const existing = reconciliations.get(listKeyHash);
  if (existing?.authEpoch === authEpoch) {
    existing.needed = true;
    return;
  }
  reconciliations.set(listKeyHash, { needed: true, token: 0, authEpoch });
}

/**
 * Invalidates the list and keeps it marked as reconciling until the
 * invalidation read settles. Only the newest reconciliation clears the mark.
 */
export function reconcileList(
  queryClient: QueryClient,
  listKeyHash: string,
  queryKey: readonly unknown[]
): void {
  markListNeedsReconcile(queryClient, listKeyHash);
  const reconciliations = reconciliationsFor(queryClient);
  const state = reconciliations.get(listKeyHash);
  if (!state) {
    return;
  }
  state.token += 1;
  const token = state.token;
  const settle = async () => {
    try {
      await queryClient.invalidateQueries({ queryKey });
    } catch {
      // A rejected read still ends this reconciliation attempt; the query keeps
      // its own error state and notice until the next read settles.
    }
    if (state.token !== token) {
      return;
    }
    if (reconciliations.get(listKeyHash) === state) {
      reconciliations.delete(listKeyHash);
    }
  };
  void settle();
}
