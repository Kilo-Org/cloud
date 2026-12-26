import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import {
  EMPTY_MUTATION_OUTBOX_SNAPSHOT_LOADED,
  EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED,
  ensureMutationOutboxLoaded,
  getMutationOutboxSnapshot,
  getStoredMutationOutboxKey,
  type OutboxRowInput,
  refreshMutationOutbox,
  removeMutationOutboxRow,
  subscribeMutationOutbox,
  whenMutationOutboxLoaded,
  writeMutationOutboxReconcileFirst,
  writeMutationOutboxSafeRetry,
} from '@/lib/persist/mutation-outbox-store';

export type { OutboxRowInput };

/**
 * Loads the current user's outbox rows on launch and exposes the two write
 * paths plus key reuse (P1-E-40c).
 *
 * Every mounted instance for one user reads the same shared per-user snapshot
 * through `useSyncExternalStore`, so a load, write, remove, or refresh in one
 * instance is visible in every other mounted instance. State is strictly
 * per-user: while identity resolves the hook exposes `loaded = false` and no
 * rows, and an unobserved user's pending work cannot publish after identity
 * changes or the last subscriber unmounts.
 *
 * - `getStoredOperationKey` returns the stored `operationKey` for a matching
 *   `safe-retry` fingerprint, or null. A caller must check this BEFORE minting
 *   a new key, so a relaunch reuses the stored key instead of minting a new
 *   UUID. `reconcile-first` rows never contribute a key: they are never
 *   auto-replayed.
 * - `loaded` is false until the launch load settles (or the identity resolves
 *   to no user). `whenLoaded` resolves at that point, so a submit can gate on
 *   the load and read the freshly-loaded rows instead of minting a key over
 *   an unread stored row. It resolves `false` when the stored rows could not
 *   be read: the caller must refuse the mutation instead of minting a key over
 *   a row whose POST the server may already have accepted. A refused attempt
 *   re-reads the store, so the user's retry can succeed.
 * - `writeSafeRetry` / `writeReconcileFirst` persist a row under the forced
 *   taxonomy. `never-replay` has no write helper and is never enqueued.
 * - Both write helpers preserve an existing stored row's `operationKey` for the
 *   same fingerprint: a fresh in-memory key must never overwrite it, including
 *   a row another mounted instance wrote.
 * - `writeReconcileFirst` requires a `scope` so a dashboard can filter
 *   `needsReconcile` to its own scope.
 * - `needsReconcile` surfaces the `reconcile-first` rows that must show a card
 *   instead of auto-POSTing. `remove` and `refresh` keep that list current.
 *   `remove` resolves `false` and keeps the row visible (so its reconcile card
 *   stays) when the durable delete did not commit: a row that is still stored
 *   must never read as settled.
 */
export function useMutationOutbox() {
  const { userId, isLoading } = useCurrentUserId();
  // Latest identity for `whenLoaded`, which may be captured before the
  // identity finishes resolving and must read the settled user after waiting.
  const identityRef = useRef({ userId, isLoading });
  identityRef.current = { userId, isLoading };
  const identityWaitersRef = useRef<(() => void)[]>([]);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const waiters = identityWaitersRef.current;
      identityWaitersRef.current = [];
      for (const resolve of waiters) {
        resolve();
      }
    };
  }, []);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (isLoading || !userId) {
        return () => undefined;
      }
      return subscribeMutationOutbox(userId, listener);
    },
    [isLoading, userId]
  );
  const getSnapshot = useCallback(() => {
    if (isLoading) {
      return EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED;
    }
    if (!userId) {
      return EMPTY_MUTATION_OUTBOX_SNAPSHOT_LOADED;
    }
    return getMutationOutboxSnapshot(userId);
  }, [isLoading, userId]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (isLoading) {
      return;
    }
    if (userId) {
      void ensureMutationOutboxLoaded(userId);
    }
    const waiters = identityWaitersRef.current;
    identityWaitersRef.current = [];
    for (const resolve of waiters) {
      resolve();
    }
  }, [isLoading, userId]);

  const waitForIdentity = useCallback((): Promise<boolean> => {
    async function wait(): Promise<boolean> {
      if (!identityRef.current.isLoading) {
        return mountedRef.current;
      }
      await new Promise<void>(resolve => {
        if (!identityRef.current.isLoading) {
          resolve();
          return;
        }
        identityWaitersRef.current.push(resolve);
      });
      if (!mountedRef.current) {
        return false;
      }
      return wait();
    }
    return wait();
  }, []);

  const whenLoaded = useCallback(async (): Promise<boolean> => {
    if (!(await waitForIdentity())) {
      return false;
    }
    const settledUserId = identityRef.current.userId;
    if (!settledUserId) {
      return true;
    }
    return whenMutationOutboxLoaded(settledUserId);
  }, [waitForIdentity]);

  const getStoredOperationKey = useCallback(
    (fingerprint: string): string | null => getStoredMutationOutboxKey(userId, fingerprint),
    [userId]
  );

  const writeSafeRetry = useCallback(
    async (row: OutboxRowInput): Promise<void> => {
      await writeMutationOutboxSafeRetry(userId, row);
    },
    [userId]
  );

  const writeReconcileFirst = useCallback(
    (row: OutboxRowInput & { scope: string }): Promise<string> =>
      writeMutationOutboxReconcileFirst(userId, row),
    [userId]
  );

  const remove = useCallback(
    (fingerprint: string): Promise<boolean> => removeMutationOutboxRow(userId, fingerprint),
    [userId]
  );

  const refresh = useCallback(() => {
    if (isLoading || !userId) {
      return;
    }
    refreshMutationOutbox(userId);
  }, [isLoading, userId]);

  const needsReconcile = snapshot.rows.filter(r => r.taxonomy === 'reconcile-first');

  return {
    getStoredOperationKey,
    writeSafeRetry,
    writeReconcileFirst,
    remove,
    needsReconcile,
    loaded: snapshot.loaded,
    whenLoaded,
    refresh,
  };
}
