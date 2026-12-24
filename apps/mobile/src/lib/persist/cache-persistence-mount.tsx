import { persistQueryClientSubscribe } from '@tanstack/react-query-persist-client';
import { useEffect } from 'react';

import { setAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  accountBoundaryFor,
  accountTransitionCoverage,
  getLastSubscribedAccount,
  isCurrentAuthEpoch,
  resetLastSubscribedAccountForTests,
  setLastSubscribedAccount,
} from '@/lib/auth/auth-epoch';
import { useAuth } from '@/lib/auth/auth-context';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { chainSave } from '@/lib/hooks/save-chain';
import { clearScope } from '@/lib/persist/encrypted-kv';
import {
  clearCacheScopeForSignOut,
  createReadCachePersister,
  readCacheScope,
  shouldPersistReadCacheQuery,
  takeOverColdStartRestore,
} from '@/lib/persist/read-cache';
import { clearToolSummaryTranslationsForSignOut } from '@/lib/persist/tool-summary-translation-cache';
import { clearToolSummaryTranslationMemoryForSignOut } from '@/lib/tool-summary-translation/tool-summary-translation-runtime';
import { queryClient } from '@/lib/query-client';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

type PendingTranslationCleanup = {
  epoch: number;
  previousUserId: string | null;
  targetUserId: string;
};

const CACHE_PERSISTENCE_CLEANUP_KEY = 'cache-persistence-cleanup';
/** Longest a single cache clear may hold the serialized cleanup chain. */
const CACHE_PERSISTENCE_CLEAR_TIMEOUT_MS = 5000;

// Cleanup obligations are kept at module scope so they survive effect teardown
// and a replacement effect joins the same serialized chain instead of skipping
// or repeating the work.
const pendingScopeClears = new Set<string>();
const pendingLeavingUsers = new Set<string>();
let pendingAllCacheScopesClear = false;
let pendingTranslation: PendingTranslationCleanup | null = null;
// Chained promise of every in-memory translation reset dispatched so far, so
// a disk clear or activation waits for all of them, including a reset started
// by an effect that has since been torn down.
let translationDrain: Promise<void> = Promise.resolve();

export function resetCachePersistenceMountForTests(): void {
  resetLastSubscribedAccountForTests();
  pendingScopeClears.clear();
  pendingLeavingUsers.clear();
  pendingAllCacheScopesClear = false;
  pendingTranslation = null;
  translationDrain = Promise.resolve();
}

async function runBoundedClear(clear: Promise<boolean>): Promise<boolean> {
  const { promise: timeout, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => {
    resolve(false);
  }, CACHE_PERSISTENCE_CLEAR_TIMEOUT_MS);
  try {
    return await Promise.race([clear.catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function resetTranslationMemoryForSignOut(): Promise<void> {
  try {
    return clearToolSummaryTranslationMemoryForSignOut();
  } catch {
    return Promise.resolve();
  }
}

async function settleTranslationDrains(
  previous: Promise<void>,
  reset: Promise<void>
): Promise<void> {
  await Promise.allSettled([previous, reset]);
}

/**
 * Resets the translation runtime synchronously (the helper clears memory
 * before its first await) and chains its write drain so later cleanup and
 * activation wait for it.
 */
function fenceTranslationMemory(input: PendingTranslationCleanup): void {
  const reset = resetTranslationMemoryForSignOut();
  translationDrain = settleTranslationDrains(translationDrain, reset);
  pendingTranslation = input;
}

async function awaitTranslationDrain(): Promise<void> {
  const drain = translationDrain;
  await drain;
  if (drain !== translationDrain) {
    await awaitTranslationDrain();
  }
}

/**
 * Owner of the encrypted read cache for the authenticated identity. Renders
 * null. On identity resolution it takes over from the cold-start restore,
 * writes the identity hint, and subscribes one scoped persister for
 * `cache:<userId>:<SCHEMA_VERSION>`. Cleanup unsubscribes on epoch change,
 * user change, or unmount.
 */
export function CachePersistenceMount() {
  const { userId, isLoading, isError } = useCurrentUserId();
  const { authEpoch, isSigningOut } = useAuth();

  useEffect(() => {
    // While sign-out is active the old user id is still cached (the query
    // client is only cleared at the end of sign-out): refuse to subscribe so
    // a resubscription fenced on the new epoch cannot publish the old user's
    // blob before the sign-out cleanup finishes.
    if (!userId || isLoading || isError || isSigningOut) {
      return undefined;
    }

    // The epoch that owns this identity resolution. Every later sign-in or
    // sign-out bumps it, fencing the persister and any pending cleanup.
    const epoch = authEpoch;
    if (!isCurrentAuthEpoch(epoch)) {
      return undefined;
    }
    let cancelled = false;
    let unsubscribe: (() => void) | undefined = undefined;

    // Authoritative identity takes over from the cold-start hint: a still-
    // pending restore is abandoned, and a completed restore reports the scope
    // it hydrated. A scope from another account is cleared together with the
    // query client, so restored data can never render under the wrong user.
    const restoredScope = takeOverColdStartRestore();
    const mismatchedScope =
      restoredScope !== null && restoredScope !== readCacheScope(userId) ? restoredScope : null;
    if (mismatchedScope !== null) {
      pendingScopeClears.add(mismatchedScope);
      // Drop restored queries immediately, before any queued cleanup can be
      // cancelled by a teardown or held behind unrelated storage.
      queryClient.clear();
    }

    // A direct account switch (sign-in over an existing session, without a
    // sign-out) does not run the sign-out cleanup, so this mount drops the
    // previous account's read-cache scope and translation cache unless the
    // auth boundary already cleared that exact transition in this epoch.
    const subscribed = getLastSubscribedAccount();
    const previousAccount = subscribed !== null && subscribed.userId !== userId ? subscribed : null;
    const boundary = accountBoundaryFor(epoch, userId);
    const coverage =
      previousAccount !== null
        ? accountTransitionCoverage({
            epoch,
            previousEpoch: previousAccount.epoch,
            previousUserId: previousAccount.userId,
            nextUserId: userId,
          })
        : { readCache: false, translations: false };

    if (pendingTranslation !== null) {
      // A boundary that actually cleared the stored scope covers the pending
      // clear. Otherwise keep the obligation when the epoch moves, so a newer
      // epoch that failed before clearing still gets the stored scope dropped.
      if (boundary?.translationsCleared) {
        pendingTranslation = null;
      } else if (pendingTranslation.epoch !== epoch) {
        pendingTranslation = { ...pendingTranslation, epoch, targetUserId: userId };
      }
    }

    if (boundary !== null && !boundary.readCacheCleared) {
      if (boundary.fromUserId === null) {
        pendingAllCacheScopesClear = true;
      } else {
        pendingLeavingUsers.add(boundary.fromUserId);
      }
    }
    if (previousAccount !== null && !coverage.readCache) {
      pendingLeavingUsers.add(previousAccount.userId);
    }

    const pendingEpoch = pendingTranslation?.epoch;
    const pendingTargetUserId = pendingTranslation?.targetUserId;
    const pendingPreviousUserId = pendingTranslation?.previousUserId;
    const leavingUserId = previousAccount?.userId ?? boundary?.fromUserId ?? null;
    const samePendingTarget = pendingEpoch === epoch && pendingTargetUserId === userId;
    const samePendingSwitch = samePendingTarget && pendingPreviousUserId === leavingUserId;
    const needsMismatchTranslationFence =
      mismatchedScope !== null || (pendingScopeClears.size > 0 && !samePendingTarget);
    const needsSwitchTranslationFence =
      (previousAccount !== null && !coverage.translations) ||
      (boundary !== null && !boundary.translationsCleared);
    if ((needsSwitchTranslationFence && !samePendingSwitch) || needsMismatchTranslationFence) {
      // Fence memory synchronously at the identity boundary, before awaiting
      // read-cache deletion: translation consumers must not read or retry the
      // leaving account's in-memory text while unrelated storage settles.
      fenceTranslationMemory({
        epoch,
        previousUserId: leavingUserId,
        targetUserId: userId,
      });
    }

    const run = async (): Promise<void> => {
      const scopes = [...pendingScopeClears];
      if (scopes.length > 0) {
        // Best effort: a failed or hung scope clear stays pending for a retry.
        await Promise.all(
          scopes.map(async scope => {
            const cleared = await runBoundedClear(
              clearScope(scope).then(
                () => true,
                () => false
              )
            );
            if (cleared) {
              pendingScopeClears.delete(scope);
            }
          })
        );
      }
      const leavingUsers = [...pendingLeavingUsers];
      if (leavingUsers.length > 0) {
        await Promise.all(
          leavingUsers.map(async leavingUser => {
            if (await runBoundedClear(clearCacheScopeForSignOut(leavingUser))) {
              pendingLeavingUsers.delete(leavingUser);
            }
          })
        );
      }
      if (pendingAllCacheScopesClear) {
        const cleared = await runBoundedClear(clearCacheScopeForSignOut(null));
        if (cleared) {
          pendingAllCacheScopesClear = false;
        }
      }

      const pendingBeforeDrain = pendingTranslation;
      await awaitTranslationDrain();
      if (
        pendingBeforeDrain !== null &&
        pendingBeforeDrain === pendingTranslation &&
        pendingBeforeDrain.epoch === epoch &&
        isCurrentAuthEpoch(epoch)
      ) {
        // The translation cache holds the previous account's tool text; drop
        // the disk scope only after its in-memory reset settled and while this
        // epoch still owns it, so a superseded switch cannot wipe a newer
        // account's entries.
        let cleared = false;
        try {
          cleared = await runBoundedClear(clearToolSummaryTranslationsForSignOut());
        } catch {
          // Best effort: cleanup must not escape as an unhandled rejection.
          cleared = false;
        }
        if (cleared && pendingTranslation === pendingBeforeDrain) {
          pendingTranslation = null;
        }
      }

      if (cancelled || !isCurrentAuthEpoch(epoch)) {
        return;
      }

      // Record the identity hint for the next cold start. `setAccountMetadata`
      // fences the write on the auth epoch and gives this key the class a locked
      // push needs; sign-out deletes it. The write is best effort and its
      // rejection is swallowed so a SecureStore failure can never escape as an
      // unhandled rejection (a failed hint only costs a future warm start).
      void (async () => {
        try {
          await setAccountMetadata(ACTIVE_USER_ID_KEY, userId);
        } catch {
          // Best effort: a failed identity hint only costs a future warm start.
        }
      })();

      if (!isCurrentAuthEpoch(epoch)) {
        return;
      }
      setLastSubscribedAccount({ userId, epoch });
      const persister = createReadCachePersister({ queryClient, userId, epoch });
      // Subscribe-only persistence: the root layout already performed the single
      // cold-start restore via `restorePersistedCacheOnColdStart`, so the mount
      // must not restore again (a second restore would re-hydrate and rescope).
      // No `buster`: the scope segment carries the schema version, so a blob from
      // an older schema lives in another scope and is never read.
      unsubscribe = persistQueryClientSubscribe({
        queryClient,
        persister,
        dehydrateOptions: {
          shouldDehydrateQuery: shouldPersistReadCacheQuery,
          // No mutation ever enters the read cache: the library default would
          // dehydrate paused mutations, and a restored read cache must never
          // replay one (never-replay).
          shouldDehydrateMutation: () => false,
        },
      });
    };

    // Every effect joins the same serialized chain, even when it has no new
    // cleanup of its own, so activation waits for any outstanding destructive
    // clear instead of subscribing while it is still in flight.
    void (async () => {
      try {
        await chainSave(CACHE_PERSISTENCE_CLEANUP_KEY, run);
      } catch {
        // Cleanup and activation are best effort; every storage failure is
        // contained below so a failed effect cannot escape unhandled.
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [userId, isLoading, isError, authEpoch, isSigningOut]);

  return null;
}
