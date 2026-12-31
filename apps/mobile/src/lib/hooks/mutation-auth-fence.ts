import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

// Keep the epoch beside the original variables, never in the mutation input.
// Weak keys survive a hook render without retaining completed operations.
const mutationEpochs = new WeakMap<WeakKey, number>();

/** Store the captured auth epoch for a mutation's original variables object. */
export function recordMutationEpoch<TVariables extends WeakKey>(
  variables: TVariables,
  epoch: number = currentAuthEpoch()
): TVariables {
  mutationEpochs.set(variables, epoch);
  return variables;
}

/** Read the auth epoch captured for a mutation's variables, if any. */
export function getMutationEpoch(variables: WeakKey): number | undefined {
  return mutationEpochs.get(variables);
}

/** Read the captured epoch or lazily stamp the current one inside `onMutate`. */
export function ensureMutationEpoch(variables: WeakKey): number {
  const epoch = mutationEpochs.get(variables) ?? currentAuthEpoch();
  mutationEpochs.set(variables, epoch);
  return epoch;
}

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

/** Options for `withMutationAuthFence`. */
export type MutationAuthFenceOptions<TVariables extends WeakKey, TContext, TResult> = {
  mutationFn: ((variables: TVariables, context: TContext) => Promise<TResult>) | undefined;
  transform?: (operation: Promise<TResult>) => Promise<TResult>;
};

/**
 * Fence a mutation dispatch and settlement to the epoch captured for its
 * variables. An optional transform wraps the raw operation before its
 * outcome is settled, so e.g. a missing session delete still resolves while
 * stale outcomes are rejected.
 */
export function withMutationAuthFence<TVariables extends WeakKey, TContext, TResult>(
  variables: TVariables,
  context: TContext,
  options: MutationAuthFenceOptions<TVariables, TContext, TResult>
): Promise<TResult> {
  return Promise.resolve().then(() => {
    const epoch = getMutationEpoch(variables);
    assertCurrentMutationEpoch(epoch);
    const { mutationFn, transform } = options;
    if (!mutationFn) {
      throw new Error('No mutationFn found');
    }
    const operation = mutationFn(variables, context);
    return settleCurrentMutation(epoch, transform ? transform(operation) : operation);
  });
}
