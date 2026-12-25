import { CancelledError, hashKey, type QueryClient } from '@tanstack/react-query';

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
 * the reconciliation path until an actual query fetch for the list settles.
 */
type ListReconciliation = {
  needed: boolean;
  token: number;
  authEpoch: number;
  touchedAt: number;
  queryKey: readonly unknown[] | undefined;
  unsubscribe: (() => void) | undefined;
};

/**
 * Bound the per-client map if a list is marked but never reconciles. New marks
 * are refused at capacity instead of evicting an unresolved barrier and
 * leaving its cached rows patchable.
 */
const MAX_RECONCILIATIONS_PER_CLIENT = 64;
const RECONCILIATION_TTL_MS = 30 * 60_000;

const reconciliationsByClient = new WeakMap<QueryClient, Map<string, ListReconciliation>>();

function reconciliationsFor(queryClient: QueryClient): Map<string, ListReconciliation> {
  let reconciliations = reconciliationsByClient.get(queryClient);
  if (!reconciliations) {
    reconciliations = new Map();
    reconciliationsByClient.set(queryClient, reconciliations);
  }
  return reconciliations;
}

function requestListRead(queryClient: QueryClient, queryKey: readonly unknown[]): void {
  try {
    const invalidated = queryClient.invalidateQueries({ queryKey });
    void (async () => {
      try {
        await invalidated;
      } catch {
        // A failed invalidation does not settle a read; keep the mark and wait
        // for the next fetch for this list to settle.
      }
    })();
  } catch {
    // A failed invalidation does not settle a read; keep the mark and wait for
    // the next fetch for this list to settle.
  }
}

/**
 * Cancels an in-flight read before re-invalidating so the new fetch is
 * dispatched with its own `fetch` cache event instead of joining the old one.
 */
function cancelListRead(queryClient: QueryClient, queryKey: readonly unknown[]): void {
  try {
    const fetchStatus = queryClient.getQueryState(queryKey)?.fetchStatus;
    if (fetchStatus !== 'fetching' && fetchStatus !== 'paused') {
      return;
    }
    const cancelled = queryClient.cancelQueries({ queryKey });
    void (async () => {
      try {
        await cancelled;
      } catch {
        // A failed cancellation does not settle a read; the invalidation below
        // still starts a fresh one.
      }
    })();
  } catch {
    // A failed cancellation does not settle a read; the invalidation still
    // starts a fresh one.
  }
}

function clearReconciliation(
  queryClient: QueryClient,
  listKeyHash: string,
  state: ListReconciliation
): void {
  state.unsubscribe?.();
  state.unsubscribe = undefined;
  const reconciliations = reconciliationsByClient.get(queryClient);
  if (reconciliations?.get(listKeyHash) === state) {
    reconciliations.delete(listKeyHash);
  }
}

/**
 * Expiring a barrier re-invalidates its list when the query key is known, but
 * never clears the barrier itself: only a settled server read can prove the
 * cached rows are current again.
 */
function refreshExpiredReconciliation(
  queryClient: QueryClient,
  state: ListReconciliation,
  now: number
): void {
  if (now - state.touchedAt <= RECONCILIATION_TTL_MS || isSignOutActive()) {
    return;
  }
  state.touchedAt = now;
  if (state.queryKey) {
    requestListRead(queryClient, state.queryKey);
  }
}

function refreshReconciliations(
  queryClient: QueryClient,
  reconciliations: Map<string, ListReconciliation>
): void {
  const now = Date.now();
  const authEpoch = currentAuthEpoch();
  for (const [listKeyHash, state] of reconciliations) {
    if (state.authEpoch !== authEpoch) {
      clearReconciliation(queryClient, listKeyHash, state);
    } else {
      refreshExpiredReconciliation(queryClient, state, now);
    }
  }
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
    clearReconciliation(queryClient, listKeyHash, state);
    return false;
  }
  if (isSignOutActive()) {
    return false;
  }
  refreshExpiredReconciliation(queryClient, state, Date.now());
  return state.needed;
}

/** Marks the list as needing reconciliation until the next read settles. */
export function markListNeedsReconcile(queryClient: QueryClient, listKeyHash: string): void {
  const reconciliations = reconciliationsFor(queryClient);
  const now = Date.now();
  const authEpoch = currentAuthEpoch();
  const existing = reconciliations.get(listKeyHash);
  if (existing?.authEpoch === authEpoch) {
    const expired = now - existing.touchedAt > RECONCILIATION_TTL_MS;
    existing.needed = true;
    existing.touchedAt = now;
    if (expired && existing.queryKey) {
      requestListRead(queryClient, existing.queryKey);
    }
    return;
  }
  if (existing) {
    clearReconciliation(queryClient, listKeyHash, existing);
  }
  refreshReconciliations(queryClient, reconciliations);
  if (reconciliations.size >= MAX_RECONCILIATIONS_PER_CLIENT) {
    return;
  }
  reconciliations.set(listKeyHash, {
    needed: true,
    token: 0,
    authEpoch,
    touchedAt: now,
    queryKey: undefined,
    unsubscribe: undefined,
  });
}

/**
 * Invalidates the list and keeps it marked as reconciling until a query fetch
 * observed after subscribing for this list actually settles. Invalidation
 * alone is not a read: it resolves immediately when no observer is mounted and
 * settles without a result when cancelled, so only a query cache success/error
 * event after a new fetch clears the mark. Only the newest reconciliation's
 * listener can clear it.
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
    // The barrier map is full, so its mark was refused. The read still runs.
    requestListRead(queryClient, queryKey);
    return;
  }
  state.queryKey = queryKey;
  state.token += 1;
  const token = state.token;
  state.unsubscribe?.();
  state.unsubscribe = undefined;
  // An expired mark may have triggered a read before this listener existed.
  // Cancel it so the invalidation below emits a fetch this listener observes.
  cancelListRead(queryClient, queryKey);

  let unsubscribe: (() => void) | undefined = undefined;
  const stop = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    if (state.unsubscribe === stop) {
      state.unsubscribe = undefined;
    }
  };
  const settle = () => {
    stop();
    if (state.token !== token) {
      return;
    }
    if (state.authEpoch !== currentAuthEpoch()) {
      clearReconciliation(queryClient, listKeyHash, state);
      return;
    }
    if (reconciliations.get(listKeyHash) === state) {
      reconciliations.delete(listKeyHash);
    }
  };

  let sawFetch = false;
  const queryCache = queryClient.getQueryCache();
  unsubscribe = queryCache.subscribe(event => {
    if (state.authEpoch !== currentAuthEpoch()) {
      clearReconciliation(queryClient, listKeyHash, state);
      return;
    }
    if (event.type !== 'updated') {
      return;
    }
    const eventQueryKey: readonly unknown[] = event.query.queryKey;
    if (hashKey(eventQueryKey) !== listKeyHash) {
      return;
    }
    const action = event.action;
    if (action.type === 'fetch') {
      sawFetch = true;
      return;
    }
    if (action.type === 'success') {
      // A manual cache write is a local update, not a completed server read.
      if (action.manual) {
        return;
      }
    } else if (action.type === 'error') {
      // A cancellation rejects the fetch without producing a read result.
      if (action.error instanceof CancelledError) {
        return;
      }
    } else {
      return;
    }
    // A read that started before this listener subscribed is not proof that
    // the invalidated list was refreshed after the mutation.
    if (!sawFetch) {
      return;
    }
    sawFetch = false;
    settle();
  });
  state.unsubscribe = stop;

  requestListRead(queryClient, queryKey);
}
