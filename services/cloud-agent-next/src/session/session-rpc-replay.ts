import type { TRPCError } from '@trpc/server';
import { logger } from '../logger.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';

export async function withSessionDOReplay<T>(
  execute: () => Promise<T>,
  budget: DOReplayBudget,
  kind: 'read' | 'send',
  rpcMethod: string,
  unavailable: (cause: unknown) => TRPCError
): Promise<T> {
  try {
    return await execute();
  } catch (error) {
    const rejectedAt = Date.now();
    const cfKind = confirmedTransientCloudflareErrorKind(error);
    if (!cfKind) throw error;
    const replay = await budget.replay(execute, rejectedAt);
    const log = logger.withFields({
      event: `session_${kind}_rpc_replay`,
      rpcMethod,
      cfKind,
      outcome: replay.outcome,
      addedWaitMs: replay.addedWaitMs,
    });
    if (replay.outcome === 'recovered') {
      log.info(`Session ${kind} replay recovered`);
      return replay.value;
    }
    log.warn(`Session ${kind} replay did not recover`);
    throw unavailable(replay.cause ?? error);
  }
}
