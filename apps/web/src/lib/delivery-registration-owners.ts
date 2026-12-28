import { TRPCError } from '@trpc/server';
import { RequestDeadlineError, withDeadline } from '@kilocode/event-service';
import { UTS_GRANTS_LIVE_MAX_PAIRS, type GrantPair } from '@kilocode/uts-contracts';
import {
  grantPairKey,
  utsGrantLiveness,
  type GrantLiveness,
} from '@kilocode/web-shared/lib/uts-bff/grant-liveness';
import { sql } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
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

type GrantLivenessAnswer = ReadonlySet<string> | null;

/**
 * In-flight grant-liveness checks, keyed by the exact set of (user, sid) pairs asked about.
 * Releasing the token lock before asking UTS keeps the DB transaction short, but concurrent
 * registrations of one token read the same foreign rows, so they share one in-flight check
 * instead of each minting a service token and calling UTS. Settled entries are removed at once:
 * each new registration asks UTS again, and no answer is cached across calls.
 */
const inflightLivenessChecks = new Map<string, Promise<GrantLivenessAnswer>>();

function checkGrantLiveness(
  pairs: readonly GrantPair[],
  liveness: GrantLiveness
): Promise<GrantLivenessAnswer> {
  const key = JSON.stringify(pairs.map(grantPairKey).sort());
  const inflight = inflightLivenessChecks.get(key);
  if (inflight !== undefined) return inflight;
  const check = withDeadline(GRANT_LIVENESS_DEADLINE_MS, signal => liveness(pairs, signal))
    .catch(error => {
      if (error instanceof RequestDeadlineError) return null;
      throw error;
    })
    .finally(() => {
      if (inflightLivenessChecks.get(key) === check) inflightLivenessChecks.delete(key);
    });
  inflightLivenessChecks.set(key, check);
  return check;
}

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
  const live = await checkGrantLiveness([...pairs.values()], liveness);
  if (live === null) return 'unavailable';
  return live.size === 0 ? 'ended' : 'refused';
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
 * Refuses a write when the foreign rows now present do not all match the exact rows verified as
 * ended before the lock was released. A modified or newly added foreign row refuses with CONFLICT.
 */
export function assertVerifiedForeignRegistrations(
  rows: readonly ForeignRegistration[],
  verified: readonly ForeignRegistration[],
  what: 'Push token' | 'Activity token'
): void {
  const snapshot = new Map(verified.map(row => [row.id, row]));
  for (const row of rows) {
    const expected = snapshot.get(row.id);
    if (
      expected === undefined ||
      expected.userId !== row.userId ||
      expected.utsSid !== row.utsSid ||
      expected.updatedAt !== row.updatedAt
    ) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: `${what} is registered to another account.`,
      });
    }
  }
}

type TakeoverRead<T> =
  | { done: true; value: T }
  | { done: false; rows: readonly ForeignRegistration[] };

/**
 * Takes over foreign registrations without holding the token lock or a database transaction across
 * the external grant-liveness check. The common path (no foreign rows, or a legacy bearer) runs
 * entirely in one transaction. A UTS delivery grant that finds foreign rows reads them under the
 * lock in one short transaction, asks UTS outside the transaction, then reacquires the lock in a
 * second short transaction and verifies every remaining foreign row still matches the snapshot.
 */
export async function withVerifiedForeignTakeover<T>(
  options: {
    utsSid: string | null;
    what: 'Push token' | 'Activity token';
    lock: (tx: DrizzleTransaction) => Promise<void>;
    readForeign: (tx: DrizzleTransaction) => Promise<readonly ForeignRegistration[]>;
  },
  write: (tx: DrizzleTransaction, ended: readonly ForeignRegistration[]) => Promise<T>
): Promise<T> {
  const first = await db.transaction(async (tx): Promise<TakeoverRead<T>> => {
    await options.lock(tx);
    if (options.utsSid === null) {
      return { done: true, value: await write(tx, []) };
    }
    const rows = await options.readForeign(tx);
    if (rows.length === 0) {
      return { done: true, value: await write(tx, []) };
    }
    return { done: false, rows };
  });
  if (first.done) return first.value;

  const verified = await foreignRegistrationsToTakeOver(first.rows, options.what);
  return db.transaction(async tx => {
    await options.lock(tx);
    const current = await options.readForeign(tx);
    assertVerifiedForeignRegistrations(current, verified, options.what);
    return write(tx, verified);
  });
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
