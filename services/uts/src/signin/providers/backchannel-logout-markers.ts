import { Buffer } from 'node:buffer';
import { UTS_SIGN_IN_FLOW_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { and, eq, gt, gte, or, sql } from 'drizzle-orm';
import type { UtsDb } from '../../db/client';
import { backchannelLogoutTokens } from '../../db/schema';
import { sha256 } from '../../token/credentials';
import type { VerifiedLogoutToken } from './backchannel-logout';

/**
 * What a back-channel logout leaves for a provider callback that is still running: a session opened
 * or a sign-up parked after the logout committed is a row the logout could not end. Each logout
 * stores a marker among its receipts (`backchannel_logout_tokens`), and `completeFlow` and
 * `beginSignUp` read it. Both sides hold the same advisory lock, so the callback's row is either
 * committed before the logout looks for it, or the callback sees the marker.
 *
 * A marker outlives every flow that started before its logout (a flow lives 10 minutes), plus a
 * five-minute safety margin.
 */
const BACKCHANNEL_LOGOUT_MARKER_LIFETIME_SECONDS = UTS_SIGN_IN_FLOW_LIFETIME_SECONDS + 300;
const m = backchannelLogoutTokens;

type MarkerKind = 'sid' | 'sub';
type Upstream = { issuer: string; clientId: string };

async function lockMarkers(
  tx: UtsDb,
  { issuer, clientId }: Upstream,
  kind: MarkerKind,
  value: string
): Promise<void> {
  const key = JSON.stringify([`bcl-${kind}`, issuer, clientId, value]);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

async function hex(value: string): Promise<string> {
  return Buffer.from(await sha256(value)).toString('hex');
}

/** The start of every marker of one `sid` or `sub`; the hash of the logout's `jti` follows. */
async function markerPrefix(kind: MarkerKind, value: string): Promise<string> {
  return `uts:bcl-${kind}:${await hex(value)}:`;
}

/** Marks the token's session (`sid`), or its user when it names no session, as logged out. */
export async function markLoggedOut(tx: UtsDb, token: VerifiedLogoutToken): Promise<void> {
  const kind = token.sid === undefined ? 'sub' : 'sid';
  const value = token.sid ?? token.sub;
  if (value === undefined) return;
  await lockMarkers(tx, token, kind, value);
  const marker = `${await markerPrefix(kind, value)}${await hex(token.jti)}`;
  // Only the columns the app role may insert: `created_at` keeps its default.
  await tx.execute(sql`
    INSERT INTO ${m} (issuer, client_id, jti, expires_at, feed_entries)
    VALUES (${token.issuer}, ${token.clientId}, ${marker}, now() + make_interval(secs => ${BACKCHANNEL_LOGOUT_MARKER_LIFETIME_SECONDS}), '[]'::jsonb)
    ON CONFLICT DO NOTHING
  `);
}

/**
 * Whether the provider logged this sign-in out: its session at any time, or its user since the
 * sign-in started. A sign-in started after a user logout is a new one and stays allowed; without a
 * start time every live marker of the user counts. The caller's transaction holds the locks until
 * its own row commits.
 */
export async function loggedOutUpstream(
  tx: UtsDb,
  signIn: Upstream & { subject: string; sid: string | null; startedAt: string | undefined }
): Promise<boolean> {
  const { issuer, clientId, subject, sid, startedAt } = signIn;
  if (sid !== null) await lockMarkers(tx, signIn, 'sid', sid);
  await lockMarkers(tx, signIn, 'sub', subject);
  const [marker] = await tx
    .select({ jti: m.jti })
    .from(m)
    .where(
      and(
        eq(m.issuer, issuer),
        eq(m.clientId, clientId),
        gt(m.expiresAt, sql`now()`),
        or(
          sid === null ? undefined : sql`starts_with(${m.jti}, ${await markerPrefix('sid', sid)})`,
          and(
            sql`starts_with(${m.jti}, ${await markerPrefix('sub', subject)})`,
            startedAt === undefined ? undefined : gte(m.createdAt, startedAt)
          )
        )
      )
    )
    .limit(1);
  return marker !== undefined;
}
