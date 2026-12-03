import { TRPCError } from '@trpc/server';
import { UTS_GRANTS_LIVE_MAX_PAIRS, type GrantPair } from '@kilocode/uts-contracts';
import { grantPairKey, type GrantLiveness } from '@kilocode/web-shared/lib/uts-bff/grant-liveness';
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

/**
 * Whether a UTS delivery grant may take over these foreign registrations of the same token: only
 * when every one was written by a UTS grant and UTS answers none of those grants live now (the
 * old account signed out of that device). A legacy or WidgetKit row, a live grant or a malformed
 * sid is refused; no complete answer from UTS is `unavailable`, never a takeover.
 */
export async function foreignRegistrationsVerdict(
  rows: readonly ForeignRegistration[],
  liveness: GrantLiveness
): Promise<'none' | 'ended' | 'refused' | 'unavailable'> {
  if (rows.length === 0) return 'none';
  const pairs = new Map<string, GrantPair>();
  for (const row of rows) {
    if (row.utsSid === null || !z.uuid().safeParse(row.utsSid).success) return 'refused';
    const pair = { user_id: row.userId, sid: row.utsSid };
    pairs.set(grantPairKey(pair), pair);
  }
  if (pairs.size > UTS_GRANTS_LIVE_MAX_PAIRS) return 'unavailable';
  const live = await liveness([...pairs.values()]);
  if (live === null) return 'unavailable';
  return live.size === 0 ? 'ended' : 'refused';
}

/** The refusal of a registration that would cross accounts, or would need an answer UTS lacked. */
export function foreignRegistrationRefusal(
  verdict: 'refused' | 'unavailable',
  what: 'Push token' | 'Activity token'
): TRPCError {
  return verdict === 'unavailable'
    ? new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: `${what} ownership could not be checked; retry.`,
      })
    : new TRPCError({ code: 'CONFLICT', message: `${what} is registered to another account.` });
}

/** Whether `now` names exactly the rows `checked` named: same ids, owners, grants and versions. */
export function sameForeignRegistrations(
  checked: readonly ForeignRegistration[],
  now: readonly ForeignRegistration[]
): boolean {
  const key = (row: ForeignRegistration) =>
    JSON.stringify([row.id, row.userId, row.utsSid, row.updatedAt]);
  const before = checked.map(key).sort();
  const after = now.map(key).sort();
  return before.length === after.length && before.every((value, index) => value === after[index]);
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
