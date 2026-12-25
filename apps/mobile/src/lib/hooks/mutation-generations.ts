import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

// Pure per-key generation counter, kept free of react-native so it can be
// vitest'd in node env (same reasoning as save-chain.ts). The two auth modules
// it reads are dependency-free for the same reason.

/** How long an idle key is kept before a later write sweeps it. */
export const MUTATION_GENERATION_TTL_MS = 10 * 60 * 1000;
/** The most keys kept before the least recently written entry is evicted. */
export const MUTATION_GENERATION_MAX_ENTRIES = 256;

type GenerationEntry = {
  generation: number;
  epoch: number;
  writtenAt: number;
};

/** The newest stamp of one key, and the auth epoch that made it. */
const generations = new Map<string, GenerationEntry>();

/**
 * Monotonic across every key and account for the process lifetime. Never reset
 * by clearing, pruning, or eviction: a generation issued to an in-flight
 * mutation must never be reissued to a later write, or a late rollback from an
 * old account could mistake itself for the newest mutation.
 */
let generationSequence = 0;

/** Drops every generation entry. Called at an account boundary. */
export function clearMutationGenerations(): void {
  generations.clear();
}

function pruneGenerations(now: number, epoch: number): void {
  for (const [key, entry] of generations) {
    if (entry.epoch !== epoch || now - entry.writtenAt >= MUTATION_GENERATION_TTL_MS) {
      generations.delete(key);
    }
  }
}

/**
 * Increments and returns the per-key generation counter. Call this in a
 * mutation's `onMutate` to stamp the optimistic write it is about to make.
 */
export function nextMutationGeneration(key: string): number {
  const now = Date.now();
  const epoch = currentAuthEpoch();
  // The sequence advances globally, so a cleared, expired, or evicted key
  // cannot reissue a generation number an in-flight rollback still holds.
  generationSequence += 1;
  const generation = generationSequence;
  pruneGenerations(now, epoch);
  generations.delete(key);
  while (generations.size >= MUTATION_GENERATION_MAX_ENTRIES) {
    const oldest = generations.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    generations.delete(oldest);
  }
  generations.set(key, { generation, epoch, writtenAt: now });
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
 *
 * Validity is not time-based: an in-flight mutation can outlive the TTL while
 * it is backgrounded or stalled, and its rollback must still own the key. TTL
 * only bounds map retention, swept by a later write.
 */
function isLatestGenerationForCurrentAccount(key: string, generation: number): boolean {
  const latest = generations.get(key);
  if (latest === undefined || latest.generation !== generation) {
    return false;
  }
  return isCurrentAuthEpoch(latest.epoch);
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
