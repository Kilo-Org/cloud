import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

/**
 * True while a mutation stamped with `epoch` still belongs to the account that
 * started it and no sign-out is in progress.
 */
export function isCurrentMutationEpoch(epoch: number | undefined): epoch is number {
  return epoch !== undefined && isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

/** Reject a mutation whose account or sign-out state changed before dispatch. */
export function assertCurrentMutationEpoch(epoch: number | undefined): asserts epoch is number {
  if (!isCurrentMutationEpoch(epoch)) {
    throw new Error('Mutation belongs to an inactive account');
  }
}

/**
 * Keep the outcome tied to the captured epoch: a request that resolves or
 * rejects after an account switch or sign-out must not reach the mutation's
 * success cache writes or surface its stale error.
 */
export async function settleCurrentMutation<T>(
  epoch: number | undefined,
  operation: Promise<T>
): Promise<T> {
  try {
    const result = await operation;
    assertCurrentMutationEpoch(epoch);
    return result;
  } catch (error) {
    assertCurrentMutationEpoch(epoch);
    throw error;
  }
}
