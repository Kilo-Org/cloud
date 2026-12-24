import { persistQueryClientSubscribe } from '@tanstack/react-query-persist-client';
import { useEffect } from 'react';

import { setAccountMetadata } from '@/lib/auth/account-metadata-write';
import { useAuth } from '@/lib/auth/auth-context';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { awaitSaveChain, chainSave } from '@/lib/hooks/save-chain';
import { clearScope } from '@/lib/persist/encrypted-kv';
import {
  clearCacheScopeForAccount,
  COLD_START_HINT_TIMEOUT_MS,
  type ColdStartHintResolution,
  createReadCachePersister,
  readCacheScope,
  recordActiveReadCacheUser,
  shouldPersistReadCacheQuery,
  takeOverColdStartHint,
  takeOverColdStartRestore,
} from '@/lib/persist/read-cache';
import { clearToolSummaryTranslationsForSignOut } from '@/lib/persist/tool-summary-translation-cache';
import {
  beginToolSummaryTranslationCleanupBarrier,
  clearToolSummaryTranslationMemoryForSignOut,
} from '@/lib/tool-summary-translation/tool-summary-translation-runtime';
import { queryClient } from '@/lib/query-client';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

/** FIFO queue serializing account-switch cleanup before a new subscription. */
const CACHE_CLEANUP_CHAIN_KEY = 'cache-persistence-account-cleanup';

/**
 * Waits for a pending cold-start hint lookup no longer than
 * {@link COLD_START_HINT_TIMEOUT_MS}. A lookup that never settles reports
 * unresolved ownership so the cleanup chain slot and translation barrier always
 * release instead of blocking hydration and persistence indefinitely.
 */
async function resolvePendingHintLookup(
  pendingHintLookup: Promise<ColdStartHintResolution>
): Promise<ColdStartHintResolution> {
  const { promise: timeout, resolve: resolveTimeout } =
    Promise.withResolvers<ColdStartHintResolution>();
  const timeoutId = setTimeout(() => {
    resolveTimeout({ kind: 'unresolved' });
  }, COLD_START_HINT_TIMEOUT_MS);
  try {
    return await Promise.race([pendingHintLookup, timeout]);
  } finally {
    clearTimeout(timeoutId);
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
    // blob before the sign-out cleanup finishes. The sign-out/sign-in path
    // owns the departing account's cleanup and clears the tracked identity
    // itself, so this effect leaves the tracking to that authoritative clear.
    if (!userId || isLoading || isError || isSigningOut) {
      return undefined;
    }
    const activeUserId = userId;

    // Account change: drop the previous account's read-cache scope and offline
    // translation cache. The sign-out path clears both, so this only fires on a
    // direct switch where the sign-out cleanup never ran, or on a cold-start
    // restore whose hint names another account. Tracking lives at module scope
    // so a remount does not forget the departing account, and an in-flight
    // cold-start hint read is preserved across takeover so ownership resolves
    // before translation hydration or cache publication can proceed.
    const previousUserId = recordActiveReadCacheUser(activeUserId);
    const coldStartHint = takeOverColdStartHint();
    const accountsToClear = new Set<string>();
    let ownershipUnresolved = coldStartHint.kind === 'unresolved';
    if (previousUserId !== null && previousUserId !== activeUserId) {
      accountsToClear.add(previousUserId);
    }
    if (coldStartHint.kind === 'resolved' && coldStartHint.userId !== activeUserId) {
      accountsToClear.add(coldStartHint.userId);
    }
    const pendingHintLookup = coldStartHint.kind === 'pending' ? coldStartHint.promise : null;

    // The epoch that owns this identity resolution. Every later sign-in or
    // sign-out bumps it, fencing the persister against stale writes. The
    // reactive `authEpoch` re-runs this effect on the bump, so the persister
    // is recreated even when the user id stays equal. `isSigningOut` re-runs
    // the effect too: sign-out flips it in the same render as the bump, so
    // the teardown below runs and the body returns early instead of
    // resubscribing while the old user id is still cached.
    const epoch = authEpoch;

    // Authoritative identity takes over from the cold-start hint: a still-
    // pending restore is abandoned, and a completed restore reports the scope
    // it hydrated. A scope from another account is cleared together with the
    // query client, so restored data can never render under the wrong user.
    // The hint only survives an interrupted teardown, and authoritative
    // identity wins.
    const restoredScope = takeOverColdStartRestore();
    const mismatchedRestoredScope =
      restoredScope !== null && restoredScope !== readCacheScope(activeUserId);
    if (mismatchedRestoredScope) {
      queryClient.clear();
    }

    const needsCleanupNow =
      accountsToClear.size > 0 || mismatchedRestoredScope || ownershipUnresolved;
    const needsOwnershipResolution = needsCleanupNow || pendingHintLookup !== null;
    if (needsOwnershipResolution) {
      // Arm the translation barrier synchronously: when a mismatch is already
      // known, this defers the new account's disk writes until cleanup settles;
      // when the cold-start hint read is still pending, this also holds disk
      // hydration until ownership resolves. Overlapping switches keep the
      // barrier armed through a reference-counted token until every queued
      // cleanup settles.
      const releaseTranslationBarrier = beginToolSummaryTranslationCleanupBarrier();
      const startTranslationMemoryReset = (): Promise<void> =>
        (async () => {
          try {
            await clearToolSummaryTranslationMemoryForSignOut();
          } catch {
            // A failed runtime reset must not skip the independent privacy clear.
          }
        })();
      // Reset in-memory translation state synchronously when a mismatch is
      // already known so departing summaries cannot render or drain behind the
      // new account's sibling effects.
      const immediateTranslationReset = needsCleanupNow ? startTranslationMemoryReset() : undefined;
      // Ownership resolution and cleanup are serialized through the shared FIFO
      // save chain so an older account's scope/translation clear can never
      // overlap a newer account's write or subscription. The task itself keeps
      // running if this effect is cancelled, because the privacy clear is still
      // required.
      void (async () => {
        try {
          await chainSave(CACHE_CLEANUP_CHAIN_KEY, async () => {
            try {
              if (pendingHintLookup !== null) {
                const hintResolution = await resolvePendingHintLookup(pendingHintLookup);
                if (hintResolution.kind === 'unresolved') {
                  ownershipUnresolved = true;
                } else if (
                  hintResolution.userId !== null &&
                  hintResolution.userId !== activeUserId
                ) {
                  accountsToClear.add(hintResolution.userId);
                }
              }
              if (accountsToClear.size === 0 && !mismatchedRestoredScope && !ownershipUnresolved) {
                return;
              }
              const translationReset = immediateTranslationReset ?? startTranslationMemoryReset();
              await Promise.all([
                ownershipUnresolved
                  ? clearCacheScopeForAccount(null)
                  : Promise.all(
                      [...accountsToClear].map(async account => {
                        await clearCacheScopeForAccount(account);
                      })
                    ),
                (async () => {
                  if (mismatchedRestoredScope) {
                    try {
                      await clearScope(restoredScope);
                    } catch {
                      // Best effort: a failed scope clear only costs a future warm start.
                    }
                  }
                })(),
                (async () => {
                  // The translation cache holds the previous account's tool text,
                  // so it must go too. The runtime reset settles writes it already
                  // dispatched before the disk scope is dropped, and the cleanup
                  // barrier defers any new-account translation writes until the
                  // disk clear has settled.
                  try {
                    await translationReset;
                  } catch {
                    // A failed runtime reset must not skip the independent privacy clear.
                  }
                  try {
                    await clearToolSummaryTranslationsForSignOut();
                  } catch {
                    // Best effort: cleanup must not escape as an unhandled rejection.
                  }
                })(),
              ]);
            } finally {
              releaseTranslationBarrier();
            }
          });
        } catch {
          // The cleanup steps handle their own failures; this only prevents an
          // unhandled rejection from the detached chain.
        }
      })();
    }

    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    let unsubscribe: (() => void) | undefined = undefined;

    async function subscribeActiveAccount(): Promise<void> {
      // Wait for every queued cleanup or ownership check (including one
      // enqueued by an earlier effect of this mount that was cancelled or
      // superseded) to settle before publishing the new identity or
      // subscribing its persister.
      await awaitSaveChain(CACHE_CLEANUP_CHAIN_KEY);
      if (isCancelled()) {
        return;
      }
      // Record the identity hint for the next cold start independently of
      // subscribing: `setAccountMetadata` fences the write on the auth epoch
      // and gives this key the class a locked push needs, and a slow or stuck
      // SecureStore write must not block `persistQueryClientSubscribe` (which
      // does not replay cache events that land before it attaches). Best
      // effort: a failed hint only costs a future warm start.
      void (async () => {
        try {
          await setAccountMetadata(ACTIVE_USER_ID_KEY, activeUserId);
        } catch {
          // Best effort: a failed identity hint only costs a future warm start.
        }
      })();

      const persister = createReadCachePersister({ queryClient, userId: activeUserId, epoch });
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
    }

    void subscribeActiveAccount();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [userId, isLoading, isError, authEpoch, isSigningOut]);

  return null;
}
