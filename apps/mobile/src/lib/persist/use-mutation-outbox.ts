import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import {
  getMutationOutboxStore,
  type MutationOutboxSnapshot,
  type MutationOutboxStore,
  type OutboxRowInput,
} from '@/lib/persist/mutation-outbox-store';

export type { OutboxRowInput } from '@/lib/persist/mutation-outbox-store';

const EMPTY_SNAPSHOT: MutationOutboxSnapshot = Object.freeze({
  rows: Object.freeze([]),
  loaded: false,
});

type OutboxStoreBinding = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: (userId: string | undefined) => MutationOutboxSnapshot;
  attach: (store: MutationOutboxStore) => void;
  detach: (store: MutationOutboxStore) => void;
  /**
   * Resolves the store for one identity. An active mismatch (the identity
   * changed before this callback ran) resolves null so stale work fails instead
   * of touching the new account. After unmount the last store is retained and
   * still services durable writes/removes for its own identity.
   */
  resolve: (userId: string | undefined) => MutationOutboxStore | null;
};

/**
 * One hook instance's view of the shared store. The shared store is acquired in
 * an effect, after commit, so a render that never commits leaves nothing in the
 * module map; the binding keeps `useSyncExternalStore` pointed at the attached
 * store for the rendered identity and retains that store after detach so
 * in-flight cleanup can still commit durable storage.
 */
function createOutboxStoreBinding(): OutboxStoreBinding {
  let store: MutationOutboxStore | null = null;
  let retained: MutationOutboxStore | null = null;
  let unsubscribe: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: userId => {
      if (store === null || store.userId !== userId) {
        return EMPTY_SNAPSHOT;
      }
      return store.getSnapshot();
    },
    attach: next => {
      if (store === next) {
        retained = next;
        return;
      }
      unsubscribe?.();
      store = next;
      retained = next;
      unsubscribe = next.subscribe(notify);
      notify();
    },
    detach: current => {
      if (store !== current) {
        return;
      }
      const stop = unsubscribe;
      unsubscribe = null;
      store = null;
      // Keep `retained` so an operation that settles after unmount still
      // performs its durable write or delete for the account that started it.
      stop?.();
    },
    resolve: userId => {
      if (store !== null) {
        return store.userId === userId ? store : null;
      }
      return retained !== null && retained.userId === userId ? retained : null;
    },
  };
}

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
 *   taxonomy. `never-replay` has no write helper and is never enqueued. Both
 *   return the row's resolved `operationKey` (the preserved stored key when one
 *   exists) so the caller POSTs the same key storage would replay.
 * - Both write helpers preserve an existing stored row's `operationKey` for the
 *   same fingerprint: a fresh in-memory key must never overwrite it, and the
 *   written row is published to every mounted instance.
 * - Operations are pinned to the identity rendered for the callback. If the
 *   identity changes while an operation is in flight, the stale operation fails
 *   (or `whenLoaded` resolves false) instead of following the new account.
 *   After unmount the retained store still performs durable writes/deletes for
 *   the account that started the operation; `remove` reports false when no
 *   durable delete committed.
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
  const [binding] = useState(createOutboxStoreBinding);
  const storeRef = useRef<MutationOutboxStore | null>(null);

  useEffect(() => {
    const store = getMutationOutboxStore(userId);
    storeRef.current = store;
    binding.attach(store);
    return () => {
      if (storeRef.current === store) {
        storeRef.current = null;
      }
      binding.detach(store);
    };
  }, [binding, userId]);

  useEffect(() => {
    const store = storeRef.current;
    if (store !== null && store.userId === userId) {
      store.syncIdentity(isLoading);
    }
  }, [isLoading, userId]);

  const getSnapshot = useCallback(
    (): MutationOutboxSnapshot => binding.getSnapshot(userId),
    [binding, userId]
  );
  const snapshot = useSyncExternalStore(binding.subscribe, getSnapshot, getSnapshot);

  const whenLoaded = useCallback((): Promise<boolean> => {
    const waitForCurrent = async (current: MutationOutboxStore): Promise<boolean> => {
      if (binding.resolve(userId) !== current || current.isRetired()) {
        return false;
      }
      await current.waitUntilLoaded();
      if (binding.resolve(userId) !== current || current.isRetired()) {
        // An identity switch retires the old store; never follow the new
        // binding. An unmounted hook's waiter also fails instead of passing.
        return false;
      }
      if (!current.getSnapshot().loaded) {
        // A revival or identity reset cleared the loaded snapshot while this
        // waiter resumed; follow the new load instead of passing as loaded.
        return waitForCurrent(current);
      }
      // A failed read must never pass as "no stored rows"; re-read so the
      // user's retry can succeed, and report the failure so the caller refuses.
      if (!current.hasLoadFailed()) {
        return true;
      }
      const outcome = await current.reload();
      if (binding.resolve(userId) !== current || current.isRetired()) {
        return false;
      }
      if (!current.getSnapshot().loaded) {
        return waitForCurrent(current);
      }
      return outcome === 'loaded';
    };
    const current = binding.resolve(userId);
    return current === null ? Promise.resolve(false) : waitForCurrent(current);
  }, [binding, userId]);

  const getStoredOperationKey = useCallback(
    (fingerprint: string): string | null =>
      binding.resolve(userId)?.getStoredOperationKey(fingerprint) ?? null,
    [binding, userId]
  );

  const writeSafeRetry = useCallback(
    (row: OutboxRowInput): Promise<string> => {
      const current = binding.resolve(userId);
      if (current === null) {
        return userId === undefined
          ? Promise.resolve(row.operationKey)
          : Promise.reject(new Error('Mutation outbox is not available for this account.'));
      }
      return current.writeSafeRetry(row);
    },
    [binding, userId]
  );

  const writeReconcileFirst = useCallback(
    (row: OutboxRowInput & { scope: string }): Promise<string> => {
      const current = binding.resolve(userId);
      if (current === null) {
        return userId === undefined
          ? Promise.resolve(row.operationKey)
          : Promise.reject(new Error('Mutation outbox is not available for this account.'));
      }
      return current.writeReconcileFirst(row);
    },
    [binding, userId]
  );

  const remove = useCallback(
    (fingerprint: string): Promise<boolean> => {
      const current = binding.resolve(userId);
      if (current === null) {
        // A user-scoped delete that could not resolve its store did not commit.
        return Promise.resolve(userId === undefined);
      }
      return current.remove(fingerprint);
    },
    [binding, userId]
  );

  const refresh = useCallback(() => {
    binding.resolve(userId)?.refresh();
  }, [binding, userId]);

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
