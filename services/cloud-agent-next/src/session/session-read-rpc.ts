import { TRPCError } from '@trpc/server';
import { SESSION_READ_UNAVAILABLE_MESSAGES } from '@kilocode/app-shared/cloud-agent-error';
import {
  getSandboxSessionStub,
  type SessionStub,
  type SessionStubEnv,
} from '../sandbox-session/session-stub.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';
import { withSessionDOReplay } from './session-rpc-replay.js';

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
  return withSessionDOReplay(
    () => read(getSandboxSessionStub(env, userId, sessionId, { retry: { maxRetries: 0 } })),
    budget,
    'read',
    method,
    () =>
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: SESSION_READ_UNAVAILABLE_MESSAGES[method],
      })
  );
}
