import { TRPCError } from '@trpc/server';
import { SESSION_READ_UNAVAILABLE_MESSAGES } from '@kilocode/app-shared/cloud-agent-error';
import { logger } from '../logger.js';
import {
  getSandboxSessionStub,
  type SessionStub,
  type SessionStubEnv,
} from '../sandbox-session/session-stub.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';

export async function readSessionDO<
  // The message map also names procedure reads, so a DO read is a key of both.
  Method extends keyof typeof SESSION_READ_UNAVAILABLE_MESSAGES & keyof SessionStub,
  T,
>(
  env: SessionStubEnv,
  userId: string,
  sessionId: string,
  method: Method,
  read: (stub: Pick<SessionStub, Method>) => Promise<T>,
  budget: DOReplayBudget
): Promise<T> {
  const execute = () =>
    read(getSandboxSessionStub(env, userId, sessionId, { retry: { maxRetries: 0 } }));
  try {
    return await execute();
  } catch (error) {
    const rejectedAt = Date.now();
    const cfKind = confirmedTransientCloudflareErrorKind(error);
    if (!cfKind) throw error;

    const replay = await budget.replay(execute, rejectedAt);
    const log = logger.withFields({
      event: 'session_read_rpc_replay',
      rpcMethod: method,
      cfKind,
      outcome: replay.outcome,
      addedWaitMs: replay.addedWaitMs,
    });
    if (replay.outcome === 'recovered') {
      log.info('Session read replay recovered');
      return replay.value;
    }
    log.warn('Session read replay did not recover');
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: SESSION_READ_UNAVAILABLE_MESSAGES[method],
    });
  }
}
