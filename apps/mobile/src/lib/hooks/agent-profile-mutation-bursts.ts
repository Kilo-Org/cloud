import { type QueryClient, type QueryKey } from '@tanstack/react-query';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isLatestMutationGeneration } from '@/lib/hooks/mutation-generations';

/** In-flight optimistic writes for one scoped mutation region. */
type OptimisticMutationBurst = {
  epoch: number;
  pending: Set<number>;
  dirty: boolean;
};

/**
 * Shared across mounted hook instances so a failure in one instance's burst
 * still reaches the latest mutation's reconciliation in another.
 */
const optimisticMutationBursts = new Map<string, OptimisticMutationBurst>();

/**
 * Build the mutation region key from an unscoped base and every scope segment
 * (owner, profile, row) that owns the cached region. Unrelated scopes never
 * share generation or burst state.
 */
export function scopedMutationKey(
  base: string,
  organizationId: string | undefined,
  ...scope: string[]
): string {
  return [base, organizationId ?? 'personal', ...scope].join(':');
}

/** Register one optimistic write in its region's burst for the current epoch. */
export function trackOptimisticBurst(
  mutationKey: string,
  generation: number,
  epoch: number = currentAuthEpoch()
): void {
  const existing = optimisticMutationBursts.get(mutationKey);
  const burst =
    existing?.epoch === epoch ? existing : { epoch, pending: new Set<number>(), dirty: false };
  burst.pending.add(generation);
  if (burst !== existing) {
    optimisticMutationBursts.set(mutationKey, burst);
  }
}

/**
 * Mark the current epoch's burst dirty so the latest generation reconciles with
 * server truth once it settles. Returns false when no burst for that epoch owns
 * the region.
 */
export function markOptimisticBurstDirty(mutationKey: string, epoch: number): boolean {
  const burst = optimisticMutationBursts.get(mutationKey);
  if (burst?.epoch !== epoch) {
    return false;
  }
  burst.dirty = true;
  return true;
}

/** Settle one optimistic write and reconcile the region once its burst drains. */
export function settleOptimisticBurst({
  mutationKey,
  generation,
  epoch,
  onDirty,
}: {
  mutationKey: string;
  generation: number;
  epoch: number;
  onDirty: () => void;
}): void {
  const burst = optimisticMutationBursts.get(mutationKey);
  if (!burst || burst.epoch !== epoch) {
    return;
  }
  burst.pending.delete(generation);
  if (burst.pending.size > 0) {
    return;
  }
  optimisticMutationBursts.delete(mutationKey);
  if (!burst.dirty || !isCurrentAuthEpoch(epoch)) {
    return;
  }
  onDirty();
}

/** The generation-stamped rollback data recorded before an optimistic write. */
export type OptimisticMutationContext = {
  generation: number;
  previous: [QueryKey, unknown][];
};

/** Restore a snapshot unless a newer mutation already owns that cache region. */
export function rollbackOptimisticMutation(
  queryClient: QueryClient,
  mutationKey: string,
  context: OptimisticMutationContext | undefined
): void {
  if (!context || !isLatestMutationGeneration(mutationKey, context.generation)) {
    return;
  }
  for (const [key, data] of context.previous) {
    queryClient.setQueryData(key, data);
  }
}
