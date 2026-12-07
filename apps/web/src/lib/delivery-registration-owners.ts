import { TRPCError } from '@trpc/server';
import { RequestDeadlineError, withDeadline } from '@kilocode/event-service';
import { UTS_GRANTS_LIVE_MAX_PAIRS, type GrantPair } from '@kilocode/uts-contracts';
import {
  grantPairKey,
  utsGrantLiveness,
  type GrantLiveness,
} from '@kilocode/web-shared/lib/uts-bff/grant-liveness';
import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { z } from 'zod';

/**
 * A device registration (push or activity token) row of another account, exactly as read: its
 * owner, the grant that wrote it (`uts_sid`, null for a legacy or WidgetKit row) and its version.
 */
export type ForeignRegistration = {
  id: string;
  userId: string;
  utsSid: string | null;
  updatedAt: string;
};

/** How long a registration holding the token lock waits for UTS before it refuses. */
export const GRANT_LIVENESS_DEADLINE_MS = 3_000;

async function foreignRegistrationsVerdict(
  rows: readonly ForeignRegistration[],
  liveness: GrantLiveness
): Promise<'ended' | 'refused' | 'unavailable'> {
  const pairs = new Map<string, GrantPair>();
  for (const row of rows) {
    if (row.utsSid === null || !z.uuid().safeParse(row.utsSid).success) return 'refused';
    const pair = { user_id: row.userId, sid: row.utsSid };
    pairs.set(grantPairKey(pair), pair);
  }
  if (pairs.size > UTS_GRANTS_LIVE_MAX_PAIRS) return 'unavailable';
  try {
    const live = await withDeadline(GRANT_LIVENESS_DEADLINE_MS, signal =>
      liveness([...pairs.values()], signal)
    );
    if (live === null) return 'unavailable';
    return live.size === 0 ? 'ended' : 'refused';
  } catch (error) {
    if (error instanceof RequestDeadlineError) return 'unavailable';
    throw error;
  }
}

/**
 * The other accounts' registrations of one token that a UTS delivery grant may take over, read
 * inside the token lock: every one was written by a UTS grant and UTS answers none of those grants
 * live now (the old account signed out of that device). Ask with exactly the rows this lock holder
 * just read, never with a decision made before the lock. A legacy or WidgetKit row, a live grant
 * or a malformed sid refuses with CONFLICT; no complete answer from UTS within
 * `GRANT_LIVENESS_DEADLINE_MS` refuses with SERVICE_UNAVAILABLE, never a takeover.
 */
export async function foreignRegistrationsToTakeOver(
  rows: readonly ForeignRegistration[],
  what: 'Push token' | 'Activity token'
): Promise<readonly ForeignRegistration[]> {
  if (rows.length === 0) return rows;
  const verdict = await foreignRegistrationsVerdict(rows, utsGrantLiveness);
  if (verdict === 'ended') return rows;
  throw verdict === 'unavailable'
    ? new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: `${what} ownership could not be checked; retry.`,
      })
    : new TRPCError({ code: 'CONFLICT', message: `${what} is registered to another account.` });
}

/**
 * Serializes every registration of one Expo push token, as `lockActivityToken` does for activity
 * tokens. Take it before any row change.
 */
export async function lockPushToken(tx: DrizzleTransaction, token: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`user-push-token:${token}`}, 0))`
  );
}
