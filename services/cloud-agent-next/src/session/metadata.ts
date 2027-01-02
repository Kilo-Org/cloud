import { TRPCError } from '@trpc/server';
import { stubRetryForDeadline } from '@kilocode/worker-utils';
import { logger } from '../logger.js';
import { parseSessionMetadata } from '../persistence/session-metadata.js';
import type { CloudAgentSessionState } from '../persistence/types.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { Env } from '../types.js';
import type { DOReplayBudget } from '../utils/do-replay-budget.js';
import { readSessionDO } from './session-read-rpc.js';

export function assertPrefetchedMetadataIdentity(
  prefetched: CloudAgentSessionState | null | undefined,
  userId: string,
  sessionId: string
): void {
  if (prefetched == null) return;
  if (prefetched.identity.userId !== userId || prefetched.identity.sessionId !== sessionId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session metadata identity mismatch' });
  }
}

export class InvalidSessionMetadataError extends Error {
  constructor(
    public readonly userId: string,
    public readonly sessionId: string,
    public readonly details?: string
  ) {
    super(`Invalid session metadata for session ${sessionId}`);
    this.name = 'InvalidSessionMetadataError';
  }
}

export function parseFetchedSessionMetadata(
  userId: string,
  sessionId: string,
  metadata: CloudAgentSessionState | null
): CloudAgentSessionState | null {
  if (!metadata) return null;
  try {
    return parseSessionMetadata(metadata);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.withFields({ userId, sessionId, reason }).error('Invalid session metadata shape');
    throw new InvalidSessionMetadataError(userId, sessionId, reason);
  }
}

export async function fetchSessionMetadata(
  env: Pick<Env, 'SANDBOX_SESSION'>,
  userId: string,
  sessionId: string,
  options?: DOReplayBudget | { deadlineAt: number }
): Promise<CloudAgentSessionState | null> {
  const metadata =
    options !== undefined && 'replay' in options
      ? await readSessionDO(
          env,
          userId,
          sessionId,
          'getMetadata',
          async (stub): Promise<CloudAgentSessionState | null> => stub.getMetadata(),
          options
        )
      : await getSandboxSessionStub(
          env,
          userId,
          sessionId,
          options === undefined ? undefined : { retry: stubRetryForDeadline(options.deadlineAt) }
        ).getMetadata();
  return parseFetchedSessionMetadata(userId, sessionId, metadata);
}
