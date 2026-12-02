import { cli_session_retirements } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import type { SessionDeleteTransaction } from './session-delete-serialization';
import { lockSessionRetirement } from './session-row';

export type SessionRetirement = { kind: 'retired' } | { kind: 'available' };

/**
 * Whether this ID was retired by a committed personal delete. The answer is a
 * committed PostgreSQL row read under the per-ID fence, so no Durable Object
 * outage can decide a retirement.
 */
export async function sessionRetirementForCreation(
  tx: SessionDeleteTransaction,
  identity: { kiloUserId: string; sessionId: string }
): Promise<SessionRetirement> {
  await lockSessionRetirement(tx, identity.kiloUserId, [identity.sessionId]);
  const [row] = await tx
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(eq(cli_session_retirements.session_id, identity.sessionId))
    .limit(1);
  return row ? { kind: 'retired' } : { kind: 'available' };
}
