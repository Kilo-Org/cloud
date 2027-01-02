import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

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
  getSnapshot: (userId: string | undefined, generation: number) => MutationOutboxSnapshot;
  attach: (store: MutationOutboxStore, generation: number) => void;
  detach: (store: MutationOutboxStore) => void;
  /**
   * Resolves the store for one identity session. Comparing the hook's
   * transition generation as well as the user id means a stale callback stays
   * stale even after an identity round trip (for example u1 -> u2 -> u1). An
   * active mismatch resolves null so stale work fails instead of touching the
   * new session's outbox. After unmount the last store is retained and still
   * services durable writes/removes for the session that started them.
   */
  resolve: (userId: string | undefined, generation: number) => MutationOutboxStore | null;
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
  let storeGeneration: number | null = null;
  let retained: { store: MutationOutboxStore; generation: number } | null = null;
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
    getSnapshot: (userId, generation) => {
      if (store === null || store.userId !== userId || storeGeneration !== generation) {
        return EMPTY_SNAPSHOT;
      }
      return store.getSnapshot();
    },
    attach: (next, generation) => {
      if (store === next) {
        storeGeneration = generation;
        retained = { store: next, generation };
        return;
      }
      unsubscribe?.();
      store = next;
      storeGeneration = generation;
      retained = { store: next, generation };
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
      storeGeneration = null;
      // Keep `retained` so an operation that settles after unmount still
      // performs its durable write or delete for the account that started it.
      stop?.();
    },
    resolve: (userId, generation) => {
      if (store !== null) {
        return store.userId === userId && storeGeneration === generation ? store : null;
      }
      if (
        retained === null ||
        retained.store.userId !== userId ||
        retained.generation !== generation
      ) {
        return null;
      }
      return retained.store;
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
 * - Operations are pinned to the identity session rendered for the callback.
 *   Any identity transition, including a round trip back to the same user,
 *   invalidates earlier callbacks so an in-flight operation fails (or
 *   `whenLoaded` resolves false) instead of following the new session. After
 *   unmount the retained store still performs durable writes/deletes for the
 *   session that started the operation; `remove` reports false when no durable
 *   delete committed.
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
  // Bump the generation whenever the rendered identity changes, so callbacks
  // from an earlier session stay invalid even if the user id comes back.
  const [identity, setIdentity] = useState(() => ({ userId, generation: 0 }));
  const session =
    identity.userId === userId ? identity : { userId, generation: identity.generation + 1 };
  if (session !== identity) {
    setIdentity(session);
  }
  const generation = session.generation;

  useEffect(() => {
    const store = getMutationOutboxStore(userId);
    binding.attach(store, generation);
    return () => {
      binding.detach(store);
    };
  }, [binding, generation, userId]);

  useEffect(() => {
    const store = binding.resolve(userId, generation);
    if (store !== null) {
      store.syncIdentity(isLoading);
    }
  }, [binding, generation, isLoading, userId]);

  const getSnapshot = useCallback(
    (): MutationOutboxSnapshot => binding.getSnapshot(userId, generation),
    [binding, generation, userId]
  );
  const snapshot = useSyncExternalStore(binding.subscribe, getSnapshot, getSnapshot);

  const whenLoaded = useCallback((): Promise<boolean> => {
    const waitForCurrent = async (current: MutationOutboxStore): Promise<boolean> => {
      const lifecycleEpoch = current.getLifecycleEpoch();
      if (binding.resolve(userId, generation) !== current || current.isRetired()) {
        return false;
      }
      await current.waitUntilLoaded();
      if (
        binding.resolve(userId, generation) !== current ||
        current.isRetired() ||
        current.getLifecycleEpoch() !== lifecycleEpoch
      ) {
        // An identity switch retires the old store; never follow the new
        // binding. A detached waiter also fails if the same instance is
        // revived by a later hook instead of passing against its new load.
        return false;
      }
      if (!current.getSnapshot().loaded) {
        // An identity reset cleared the loaded snapshot while this waiter
        // resumed; follow the new load instead of passing as loaded.
        return waitForCurrent(current);
      }
      // A failed read must never pass as "no stored rows"; re-read so the
      // user's retry can succeed, and report the failure so the caller refuses.
      if (!current.hasLoadFailed()) {
        return true;
      }
      const outcome = await current.reload();
      if (
        binding.resolve(userId, generation) !== current ||
        current.isRetired() ||
        current.getLifecycleEpoch() !== lifecycleEpoch
      ) {
        return false;
      }
      if (!current.getSnapshot().loaded) {
        return waitForCurrent(current);
      }
      return outcome === 'loaded';
    };
    const current = binding.resolve(userId, generation);
    return current === null ? Promise.resolve(false) : waitForCurrent(current);
  }, [binding, generation, userId]);

  const getStoredOperationKey = useCallback(
    (fingerprint: string): string | null =>
      binding.resolve(userId, generation)?.getStoredOperationKey(fingerprint) ?? null,
    [binding, generation, userId]
  );

  const writeSafeRetry = useCallback(
    (row: OutboxRowInput): Promise<string> => {
      const current = binding.resolve(userId, generation);
      if (current === null) {
        return userId === undefined
          ? Promise.resolve(row.operationKey)
          : Promise.reject(new Error('Mutation outbox is not available for this account.'));
      }
      return current.writeSafeRetry(row);
    },
    [binding, generation, userId]
  );

  const writeReconcileFirst = useCallback(
    (row: OutboxRowInput & { scope: string }): Promise<string> => {
      const current = binding.resolve(userId, generation);
      if (current === null) {
        return userId === undefined
          ? Promise.resolve(row.operationKey)
          : Promise.reject(new Error('Mutation outbox is not available for this account.'));
      }
      return current.writeReconcileFirst(row);
    },
    [binding, generation, userId]
  );

  const remove = useCallback(
    (fingerprint: string): Promise<boolean> => {
      const current = binding.resolve(userId, generation);
      if (current === null) {
        // A user-scoped delete that could not resolve its store did not commit.
        return Promise.resolve(userId === undefined);
      }
      return current.remove(fingerprint);
    },
    [binding, generation, userId]
  );

  const refresh = useCallback(() => {
    binding.resolve(userId, generation)?.refresh();
  }, [binding, generation, userId]);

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
