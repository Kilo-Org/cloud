import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import {
  getMutationOutboxStore,
  type MutationOutboxStore,
  type OutboxRowInput,
} from '@/lib/persist/mutation-outbox-store';

export type { OutboxRowInput } from '@/lib/persist/mutation-outbox-store';

/**
 * Loads the current user's outbox rows on launch and exposes the two write
 * paths plus key reuse (P1-E-40c). Concurrently mounted hook instances share
 * one in-memory store per user, so a load, write, remove, refresh, or key
 * lookup in one instance is visible to every other instance.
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
 *   same fingerprint: a fresh in-memory key must never overwrite it, and the
 *   written row is published to every mounted instance.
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
  const store = getMutationOutboxStore(userId);
  const storeRef = useRef<MutationOutboxStore>(store);

  useEffect(() => {
    storeRef.current = store;
    store.syncIdentity(isLoading);
  }, [store, isLoading]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const whenLoaded = useCallback((): Promise<boolean> => {
    const waitForCurrent = async (): Promise<boolean> => {
      const current = storeRef.current;
      await current.waitUntilLoaded();
      if (current.isRetired()) {
        // An identity switch retires the old store; follow the new one. An
        // unmounted hook has no identity to switch to, so a waiter settles.
        if (storeRef.current === current) {
          return false;
        }
        return waitForCurrent();
      }
      if (storeRef.current !== current) {
        return waitForCurrent();
      }
      // A failed read must never pass as "no stored rows"; re-read so the
      // user's retry can succeed, and report the failure so the caller refuses.
      if (!current.hasLoadFailed()) {
        return true;
      }
      const outcome = await current.reload();
      if (current.isRetired()) {
        if (storeRef.current === current) {
          return false;
        }
        return waitForCurrent();
      }
      if (storeRef.current !== current) {
        return waitForCurrent();
      }
      return outcome === 'loaded';
    };
    return waitForCurrent();
  }, []);

  const getStoredOperationKey = useCallback(
    (fingerprint: string): string | null => store.getStoredOperationKey(fingerprint),
    [store]
  );

  const writeSafeRetry = useCallback(
    async (row: OutboxRowInput): Promise<void> => {
      await store.writeSafeRetry(row);
    },
    [store]
  );

  const writeReconcileFirst = useCallback(
    (row: OutboxRowInput & { scope: string }): Promise<string> => store.writeReconcileFirst(row),
    [store]
  );

  const remove = useCallback(
    (fingerprint: string): Promise<boolean> => store.remove(fingerprint),
    [store]
  );

  const refresh = useCallback(() => {
    store.refresh();
  }, [store]);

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
