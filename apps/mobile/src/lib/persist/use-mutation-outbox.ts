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
  getSnapshot: () => MutationOutboxSnapshot;
  attach: (store: MutationOutboxStore) => void;
  detach: (store: MutationOutboxStore) => void;
  current: () => MutationOutboxStore | null;
};

/**
 * One hook instance's view of the shared store. The shared store is acquired in
 * an effect, after commit, so a render that never commits leaves nothing in the
 * module map; the binding keeps `useSyncExternalStore` pointed at the attached
 * store and lets an identity change hand this instance to the new one.
 */
function createOutboxStoreBinding(): OutboxStoreBinding {
  let store: MutationOutboxStore | null = null;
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
    getSnapshot: () => store?.getSnapshot() ?? EMPTY_SNAPSHOT,
    attach: next => {
      if (store === next) {
        return;
      }
      const previous = store?.getSnapshot() ?? EMPTY_SNAPSHOT;
      unsubscribe?.();
      store = next;
      unsubscribe = next.subscribe(notify);
      if (next.getSnapshot() !== previous) {
        notify();
      }
    },
    detach: current => {
      if (store !== current) {
        return;
      }
      const stop = unsubscribe;
      unsubscribe = null;
      store = null;
      stop?.();
    },
    current: () => store,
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

  const snapshot = useSyncExternalStore(
    binding.subscribe,
    binding.getSnapshot,
    binding.getSnapshot
  );

  const whenLoaded = useCallback((): Promise<boolean> => {
    const waitForCurrent = async (): Promise<boolean> => {
      const current = binding.current();
      if (current === null) {
        return false;
      }
      await current.waitUntilLoaded();
      if (current.isRetired()) {
        // An identity switch retires the old store; follow the new one. An
        // unmounted hook has no identity to switch to, so a waiter settles.
        const next = binding.current();
        return next === null ? false : waitForCurrent();
      }
      const next = binding.current();
      if (next !== current) {
        return next === null ? false : waitForCurrent();
      }
      if (!current.getSnapshot().loaded) {
        // A revival or identity reset cleared the loaded snapshot while this
        // waiter resumed; follow the new load instead of passing as loaded.
        return waitForCurrent();
      }
      // A failed read must never pass as "no stored rows"; re-read so the
      // user's retry can succeed, and report the failure so the caller refuses.
      if (!current.hasLoadFailed()) {
        return true;
      }
      const outcome = await current.reload();
      if (current.isRetired()) {
        const nextAfterReload = binding.current();
        return nextAfterReload === null ? false : waitForCurrent();
      }
      const nextAfterReload = binding.current();
      if (nextAfterReload !== current) {
        return nextAfterReload === null ? false : waitForCurrent();
      }
      if (!current.getSnapshot().loaded) {
        return waitForCurrent();
      }
      return outcome === 'loaded';
    };
    return waitForCurrent();
  }, [binding]);

  const getStoredOperationKey = useCallback(
    (fingerprint: string): string | null =>
      binding.current()?.getStoredOperationKey(fingerprint) ?? null,
    [binding]
  );

  const writeSafeRetry = useCallback(
    async (row: OutboxRowInput): Promise<void> => {
      await binding.current()?.writeSafeRetry(row);
    },
    [binding]
  );

  const writeReconcileFirst = useCallback(
    (row: OutboxRowInput & { scope: string }): Promise<string> => {
      const current = binding.current();
      return current === null
        ? Promise.resolve(row.operationKey)
        : current.writeReconcileFirst(row);
    },
    [binding]
  );

  const remove = useCallback(
    (fingerprint: string): Promise<boolean> => {
      const current = binding.current();
      return current === null ? Promise.resolve(true) : current.remove(fingerprint);
    },
    [binding]
  );

  const refresh = useCallback(() => {
    binding.current()?.refresh();
  }, [binding]);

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
