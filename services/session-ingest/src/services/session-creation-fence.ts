import { withDORetry } from '@kilocode/worker-utils';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import type { Env } from '../env';
import type { SessionDeleteTransaction } from './session-delete-serialization';
import { lockSessionRetirement } from './session-row';

/** A probe that did not answer; no retirement is known, so the caller's policy decides. */
export function logUnavailableSessionRetirement(
  identity: { kiloUserId: string; sessionId: string },
  error: unknown
): void {
  console.error('Session retirement probe did not answer', {
    kiloUserId: identity.kiloUserId,
    sessionId: identity.sessionId,
    error: error instanceof Error ? error.message : String(error),
  });
}

export type SessionRetirement =
  | { kind: 'retired' }
  | { kind: 'available' }
  | { kind: 'unavailable'; error: unknown };

/**
 * The retirement state of one ID under its fence. A known tombstone always
 * refuses; `unavailable` leaves the policy to the caller, because only an
 * enabled deletion receiver can admit a new retirement.
 */
export async function sessionRetirementForCreation(
  tx: SessionDeleteTransaction,
  env: Env,
  identity: { kiloUserId: string; sessionId: string }
): Promise<SessionRetirement> {
  await lockSessionRetirement(tx, identity.kiloUserId, [identity.sessionId]);
  try {
    const retired = await withDORetry(
      () => getSessionIngestDO(env, identity),
      stub => stub.isRetired(identity.kiloUserId, identity.sessionId),
      'SessionIngestDO.isRetired'
    );
    return retired ? { kind: 'retired' } : { kind: 'available' };
  } catch (error) {
    return { kind: 'unavailable', error };
  }
}
