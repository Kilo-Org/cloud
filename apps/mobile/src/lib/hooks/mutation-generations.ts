import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

// Pure per-key generation counter, kept free of react-native so it can be
// vitest'd in node env (same reasoning as save-chain.ts). The two auth modules
// it reads are dependency-free for the same reason.

/** The newest stamp of one key, and the auth epoch that made it. */
const generations = new Map<string, { generation: number; epoch: number }>();

/**
 * Increments and returns the per-key generation counter. Call this in a
 * mutation's `onMutate` to stamp the optimistic write it is about to make.
 */
export function nextMutationGeneration(key: string): number {
  const generation = (generations.get(key)?.generation ?? 0) + 1;
  generations.set(key, { generation, epoch: currentAuthEpoch() });
  return generation;
}

/**
 * True when the per-key counter still equals `generation`, i.e. no newer
 * mutation has stamped the same cache since. An older mutation's failure
 * must not roll back cache state a newer mutation already owns; the newer
 * mutation's settle-time invalidation reconciles with server truth.
 * Accepted residual: when both fail, the older optimistic value can show
 * until the settle invalidation refetches.
 *
 * A stamp also ends with the account that made it. The query cache is shared by
 * every account on the device, so a rollback that settles after a sign-out or an
 * account switch would write the previous account's snapshot into the next
 * account's cache.
 */
function isLatestGenerationForCurrentAccount(key: string, generation: number): boolean {
  const latest = generations.get(key);
  return latest?.generation === generation && isCurrentAuthEpoch(latest.epoch);
}

export function isLatestMutationGeneration(key: string, generation: number): boolean {
  return isLatestGenerationForCurrentAccount(key, generation) && !isSignOutActive();
}

/**
 * True when the generation is still the newest for the current account even
 * while a sign-out is in progress. Sign-out teardown keeps its decision to
 * avoid fetching separate from deciding whether a settling save may still mark
 * a cache that a failed sign-out keeps stale.
 */
export function isLatestMutationGenerationForAccount(key: string, generation: number): boolean {
  return isLatestGenerationForCurrentAccount(key, generation);
}
