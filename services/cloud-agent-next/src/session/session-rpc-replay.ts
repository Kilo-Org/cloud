import type { TRPCError } from '@trpc/server';
import { withCallScope } from '@kilocode/worker-utils';
import { logger } from '../logger.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';

const SESSION_READ_CALL_DEADLINE_MS = 10_000;
const SESSION_SEND_CALL_DEADLINE_MS = 30_000;

export async function withSessionDOReplay<T>(
  execute: () => Promise<T>,
  budget: DOReplayBudget,
  kind: 'read' | 'send',
  rpcMethod: string,
  unavailable: (cause: unknown) => TRPCError
): Promise<T> {
  const defaultDeadlineAt =
    Date.now() + (kind === 'read' ? SESSION_READ_CALL_DEADLINE_MS : SESSION_SEND_CALL_DEADLINE_MS);
  const callerDeadlineAt = budget.callerDeadlineAt;
  const deadlineAt =
    callerDeadlineAt === undefined || callerDeadlineAt === Infinity
      ? defaultDeadlineAt
      : Math.min(defaultDeadlineAt, callerDeadlineAt);
  let scopeSignal: AbortSignal | undefined;

  try {
    return await withCallScope(
      {
        deadlineAt,
        ...(budget.signal === undefined ? {} : { signal: budget.signal }),
      },
      signal => {
        scopeSignal = signal;
        return execute();
      }
    );
  } catch (error) {
    const rejectedAt = Date.now();
    // Invalid caller deadlines are caller defects, not unavailable outcomes.
    if (!Number.isFinite(deadlineAt)) throw error;
    const cfKind = confirmedTransientCloudflareErrorKind(error);
    const cancelled = budget.signal?.aborted === true;
    const scopeAborted = cancelled || scopeSignal?.aborted === true;
    const timedOut = Number.isFinite(deadlineAt) && Date.now() >= deadlineAt;
    if (scopeAborted || timedOut) {
      const outcome = cancelled ? 'cancelled' : 'timed_out';
      logger
        .withFields({
          event: `session_${kind}_rpc_replay`,
          rpcMethod,
          cfKind,
          outcome,
          addedWaitMs: 0,
        })
        .warn(`Session ${kind} call ${outcome}`);
      throw unavailable(error);
    }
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
