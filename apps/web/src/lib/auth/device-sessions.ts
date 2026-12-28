import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { device_sessions, device_refresh_tokens, kilocode_users } from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { eq, and, isNull, gte, ne, sql, getTableColumns } from 'drizzle-orm';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { createHash, randomBytes } from 'node:crypto';
import { persistAttestedKey, type VerifyAdmissionOk } from './native-admission';
import { checkDomainSignInEligibility } from './email-signin-eligibility';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { scheduleDeviceSessionRealtimeClose } from './device-session-realtime';
import type { SsoDomainAuthority } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { legacyDeliveryTokenCleanupCtes } from '@/lib/user/session-revocation';
import {
  ssoAuthorityForUser,
  ssoClaimsJoinCondition,
  ssoClaimsLateral,
  userEmailDomain,
} from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
import type { RefreshRefusalCode } from '@kilocode/app-shared/auth';
import * as z from 'zod';

const REFRESH_TOKEN_BYTES = 32;

type SessionCredentialPair = { token: string; refreshToken: string; expiresIn: number };

/** Row counts of the three writes in the ordinary-rotation CTE. */
const rotationWriteCountsSchema = z.object({
  consumed_count: z.number(),
  touched_count: z.number(),
  inserted_count: z.number(),
});

/**
 * How long a consumed refresh token can rotate again while the pair it was
 * exchanged for was never used. A mobile client loses a rotation response
 * when the OS suspends the app mid-request, the connection drops, or the
 * keychain write fails. The client then retries with the token it still holds.
 * Without this window, that retry is reuse and revokes the session.
 *
 * The window stays short on purpose: nothing records use of the replacement
 * access token (it is a stateless JWT), so a stolen consumed token replayed
 * inside the window mints a fresh pair and retires the legitimate one. A
 * lost-response retry is immediate; a retry after the window falls back to
 * re-sign-in instead of extending that replay opportunity to a day.
 */
const LOST_ROTATION_GRACE_MS = 10 * 60 * 1000;

function isWithinLostRotationGrace(consumedAt: string, atMs = Date.now()): boolean {
  return atMs - new Date(consumedAt).getTime() < LOST_ROTATION_GRACE_MS;
}

async function revokeForReuse(deviceSessionId: string, revokedAt: string): Promise<void> {
  const transitioned = await revokeDeviceSession(
    deviceSessionId,
    'refresh_reuse_detected',
    revokedAt
  );
  if (transitioned) {
    console.warn('[native-refresh] refresh token reuse detected; session revoked', {
      deviceSessionId,
    });
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

type RenewalDomainPolicy = 'allow' | 'revoke' | 'unavailable';

/**
 * Decides whether a session may renew against the domain policy of the
 * account's current email. `revoke` means the domain is refused; `unavailable`
 * means the policy could not be evaluated and the caller must not treat it as
 * a refusal.
 *
 * A WorkOS link row for the account is not session SSO proof: a session that
 * signed in before SSO became mandatory does not gain provenance from the
 * account's link, so renewal is refused and the user reauthenticates through
 * the supported SSO flow.
 */
async function evaluateRenewalDomainPolicy(
  user: {
    id: string;
    google_user_email: string;
  },
  preloadedSsoAuthority?: SsoDomainAuthority
): Promise<RenewalDomainPolicy> {
  const eligibility = await checkDomainSignInEligibility(user.google_user_email, {
    knownExistingUser: { google_user_email: user.google_user_email },
    ...(preloadedSsoAuthority !== undefined ? { preloadedSsoAuthority } : {}),
  });
  if (eligibility.ok) {
    return 'allow';
  }

  if (eligibility.status >= 500) {
    return 'unavailable';
  }

  if (eligibility.errorCode === 'BLOCKED') {
    return 'revoke';
  }

  return 'revoke';
}

function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
}

/**
 * A guard the caller runs inside the transaction that creates a device
 * session, after the insert and the session-limit enforcement. Returning a
 * falsy value throws {@link DeviceSessionClaimLostError}, so the claim the
 * guard settles — a single-use ticket, a slot, a token — is issued only when
 * the session it authorizes commits.
 */
export type DeviceSessionClaim = (tx: DrizzleTransaction) => Promise<unknown>;

/**
 * The claim a session's guard settled was lost to a competing request, so the
 * session (and every write the same transaction made, such as a session-limit
 * eviction) rolled back with it. Helpers translate this to `null` instead of
 * throwing, so callers answer a refusal, not a fault.
 */
export class DeviceSessionClaimLostError extends Error {
  constructor() {
    super('Device session claim was lost to a concurrent request');
    this.name = 'DeviceSessionClaimLostError';
  }
}

/**
 * The account that owns a new device session is missing, blocked, or its
 * peppers rotated since the caller read it, so no session may be issued for
 * it. Distinct from a lost claim: claim callers map it to the same clean
 * refusal, but non-claim callers (whose return type is non-nullable) receive
 * this throw instead of a `null` they cannot type.
 */
export class DeviceSessionOwnerUnavailableError extends Error {
  constructor() {
    super('Device session owner is unavailable');
    this.name = 'DeviceSessionOwnerUnavailableError';
  }
}

/**
 * Run one claim guard inside the transaction. A falsy result is a lost claim.
 */
async function runSessionClaim(
  tx: DrizzleTransaction,
  claim: DeviceSessionClaim | undefined
): Promise<void> {
  if (claim && !(await claim(tx))) {
    throw new DeviceSessionClaimLostError();
  }
}

/**
 * Map a caught transaction error to its outcome. A lost claim resolves to
 * `null` only for a caller that supplied one; an unavailable owner likewise
 * refuses cleanly for claim callers. Non-claim callers keep throwing on both,
 * so a non-nullable overload never resolves `null`.
 */
function isSessionCreationRefusal(error: unknown, hasClaim: boolean): boolean {
  if (!hasClaim) return false;
  return (
    error instanceof DeviceSessionClaimLostError ||
    error instanceof DeviceSessionOwnerUnavailableError
  );
}

/**
 * Live app sessions one account may keep. A sign-in beyond the cap signs out
 * the least recently used session instead of being refused: an uninstalled
 * app leaves its rows behind for the refresh-token lifetime, so refusing at
 * the cap would lock the account out of every new device.
 */
export const MAX_LIVE_APP_SESSIONS = 20;

/**
 * Revoke the account's app sessions beyond {@link MAX_LIVE_APP_SESSIONS},
 * least recently active first. Device-auth (CLI) sessions are neither counted
 * nor revoked: this cap bounds the rows the app sign-in surfaces create.
 *
 * Runs in the transaction that inserted the new session, so a sign-in never
 * leaves the account above the cap once it commits.
 */
async function enforceLiveAppSessionLimit(
  executor: typeof db | DrizzleTransaction,
  userId: string
): Promise<string[]> {
  const result = await executor.execute(sql`
    WITH
      evicted_sessions AS (
        UPDATE device_sessions
        SET revoked_at = now(), revoked_reason = 'session_limit'
        WHERE id IN (
          SELECT id FROM device_sessions
          WHERE kilo_user_id = ${userId}
            AND revoked_at IS NULL
            AND device_auth_request_id IS NULL
          ORDER BY last_seen_at DESC, created_at DESC
          OFFSET ${MAX_LIVE_APP_SESSIONS}
        )
        RETURNING id, kilo_user_id
      ),
      ${legacyDeliveryTokenCleanupCtes(sql`SELECT kilo_user_id FROM evicted_sessions`)}
    SELECT id FROM evicted_sessions
  `);

  return (result.rows as Array<{ id: string }>).map(row => row.id);
}

type DeviceSessionOwnerPeppers = {
  webSessionPepper?: string | null;
  apiTokenPepper?: string | null;
};

/**
 * Serializes device-session issuance per account and rechecks the owner's
 * lifecycle under that lock. Recovery and block rotate the owner's peppers
 * on the same row, so an issuance racing either waits, then either sees the
 * rotated peppers / block and refuses, or committed first and is revoked by
 * the reset that follows. The lock also serializes the cap enforcement, so
 * concurrent issuances cannot each miss the other's row.
 */
async function lockDeviceSessionOwner(
  tx: DrizzleTransaction,
  userId: string,
  expectedPeppers?: DeviceSessionOwnerPeppers
): Promise<void> {
  const [owner] = await tx
    .select({
      id: kilocode_users.id,
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
      webSessionPepper: kilocode_users.web_session_pepper,
      apiTokenPepper: kilocode_users.api_token_pepper,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('update')
    .limit(1);
  if (!owner) throw new DeviceSessionOwnerUnavailableError();
  if (isBlockedAccount(owner)) throw new DeviceSessionOwnerUnavailableError();
  if (
    (expectedPeppers?.webSessionPepper !== undefined &&
      expectedPeppers.webSessionPepper !== owner.webSessionPepper) ||
    (expectedPeppers?.apiTokenPepper !== undefined &&
      expectedPeppers.apiTokenPepper !== owner.apiTokenPepper)
  ) {
    throw new DeviceSessionOwnerUnavailableError();
  }
}

async function insertDeviceSession(
  tx: DrizzleTransaction,
  params: {
    userId: string;
    userAgent?: string;
    deviceAuthRequestId?: string;
    expectedPeppers?: DeviceSessionOwnerPeppers;
    skipOwnerLock?: boolean;
  }
): Promise<{ sessionId: string; evictedSessionIds: string[] }> {
  if (!params.skipOwnerLock) {
    await lockDeviceSessionOwner(tx, params.userId, params.expectedPeppers);
  }
  const [session] = await tx
    .insert(device_sessions)
    .values({
      kilo_user_id: params.userId,
      user_agent: params.userAgent,
      device_auth_request_id: params.deviceAuthRequestId,
    })
    .returning({ id: device_sessions.id });

  if (!session) {
    throw new Error('Failed to create device session');
  }

  // A device-auth session is minted by the CLI flow, so it neither counts
  // toward the app-session cap nor evicts one.
  const evictedSessionIds =
    params.deviceAuthRequestId === undefined
      ? await enforceLiveAppSessionLimit(tx, params.userId)
      : [];

  return { sessionId: session.id, evictedSessionIds };
}

/**
 * Drop the cached auth of evicted sessions. Must run after the transaction commits.
 */
export async function closeEvictedSessions(
  kiloUserId: string,
  evictedSessionIds: string[]
): Promise<void> {
  for (const evictedSessionId of evictedSessionIds) {
    invalidateDeviceSession(evictedSessionId);
  }
  await scheduleDeviceSessionRealtimeClose(
    evictedSessionIds.map(deviceSessionId => ({ kiloUserId, deviceSessionId }))
  );
}

export async function createDeviceSession(params: {
  userId: string;
  userAgent?: string;
  deviceAuthRequestId?: string;
  expectedPeppers?: DeviceSessionOwnerPeppers;
}): Promise<string>;
export async function createDeviceSession(params: {
  userId: string;
  userAgent?: string;
  deviceAuthRequestId?: string;
  expectedPeppers?: DeviceSessionOwnerPeppers;
  claim: DeviceSessionClaim;
}): Promise<string | null>;
/**
 * Create a device session in its own transaction and enforce the app-session
 * cap.
 *
 * With `claim`, the guard runs inside that transaction after the insert and
 * the cap enforcement: a guard that reports a lost claim rolls the session
 * and its eviction back and the helper resolves `null` instead of returning a
 * session id, so a caller without its proof neither mints a session nor
 * displaces one.
 */
export async function createDeviceSession(
  params: {
    userId: string;
    userAgent?: string;
    deviceAuthRequestId?: string;
    expectedPeppers?: DeviceSessionOwnerPeppers;
  } & {
    claim?: DeviceSessionClaim;
  }
): Promise<string | null> {
  // Both locals are assigned by the transaction, whose only early exit is a
  // throw; the catch returns before the locals are read.
  let sessionId!: string;
  let evictedSessionIds!: string[];
  try {
    ({ sessionId, evictedSessionIds } = await db.transaction(async tx => {
      const inserted = await insertDeviceSession(tx, params);
      await runSessionClaim(tx, params.claim);
      return inserted;
    }));
  } catch (error) {
    if (!isSessionCreationRefusal(error, params.claim !== undefined)) {
      throw error;
    }
    return null;
  }

  await closeEvictedSessions(params.userId, evictedSessionIds);

  return sessionId;
}

/**
 * Mint an access token + refresh token pair for a device session and persist the
 * refresh token's hash, through `executor` so a transaction caller keeps the
 * insert atomic with the rows around it.
 *
 * The access token is short-lived (one hour). The refresh token is 30 days.
 */
async function mintSessionCredentials(
  executor: typeof db | DrizzleTransaction,
  user: User,
  deviceSessionId: string,
  secret?: string
): Promise<SessionCredentialPair> {
  const token = await generateApiToken(
    user,
    { deviceSessionId },
    { expiresIn: TOKEN_EXPIRY.oneHour, secret }
  );
  const refreshToken = generateRefreshToken();

  await executor.insert(device_refresh_tokens).values({
    token_hash: hashToken(refreshToken),
    device_session_id: deviceSessionId,
    expires_at: new Date(Date.now() + TOKEN_EXPIRY.thirtyDays * 1000).toISOString(),
  });

  return { token, refreshToken, expiresIn: TOKEN_EXPIRY.oneHour };
}

/**
 * Rotate a refresh token. On success, returns a new token pair.
 *
 * Precondition checks (session validity, user blocked_reason, and the domain
 * policy of the account's current email) happen BEFORE the atomic consume, so a
 * refusal does not consume the token. A domain that requires SSO refuses
 * renewal for a session without SSO provenance, WorkOS link row notwithstanding;
 * a refused domain revokes the session. A policy that cannot be evaluated
 * throws without revoking. An unknown or expired token is refused without
 * revocation.
 *
 * A domain-policy refusal is reported as `USER_BLOCKED`, the same error a
 * blocked account gets: the native refresh response contract allows only
 * `INVALID_REFRESH_TOKEN`, `SESSION_REVOKED` and `USER_BLOCKED`, so the cause
 * travels in the session's `revoked_reason` (`domain_ineligible`) and in the
 * log line instead of the error member.
 *
 * Reuse detection: a consumed token is a replay, and the session is revoked,
 * when the session chain has advanced past it (a later token was consumed),
 * it was consumed more than `LOST_ROTATION_GRACE_MS` ago, or it was already
 * recovered once. Otherwise the pair it was exchanged for was never used: the
 * client lost the response. The token then rotates again and the unused pair
 * is retired. A retired token is stamped with the original consume time, so a
 * later use of it is a replay and revokes the session. The session keeps one
 * live refresh token.
 *
 * Stale requests: a request that read the token before the consume that won
 * is refused without revocation and retires nothing. After a client timeout,
 * the aborted request can reach the session lock after the retry. It must not
 * retire the pair that the retry delivered.
 *
 * Each consume is stamped with the database time of the request's first read
 * (`firstReadAt`), not with the time it got the lock. A request writes only if
 * its first read came after the consume it replaces, so the consume times of
 * a session are ordered, and a stale request is identified in either lock
 * order.
 *
 * The session validity check is repeated INSIDE the transaction under a row
 * lock, so a session revoked concurrently with the rotation cannot receive a
 * replacement pair. The same lock serializes every rotation of the session.
 *
 * The consume and the replacement issuance run in one transaction. If issuing
 * the replacement fails, the transaction rolls back so the old token stays
 * usable instead of leaving the client with a permanently dead refresh path.
 */
export async function rotateRefreshToken(
  refreshToken: string
): Promise<({ ok: true } & SessionCredentialPair) | { ok: false; error: RefreshRefusalCode }> {
  const tokenHash = hashToken(refreshToken);
  const now = new Date().toISOString();

  // Steps 1-3: Look up the token, its parent session, and the user in one
  // joined read BEFORE consuming. `firstReadAt` is the database time of this
  // request's first read. The joins are inner: a missing session or user row
  // yields no row, which refuses without revocation, and the full user row
  // read here is the one token generation consumes later.
  // The SSO claims for the account's domain ride along in the same read (one
  // aggregated row per token, so the lateral never multiplies it), guarded by
  // the ASCII/`gmail.com` rules in `ssoAuthorityForUser` below: when that
  // guard cannot prove the SQL match equals the JS-normalized domain, the
  // renewal policy resolves the authority live instead.
  const ssoClaims = ssoClaimsLateral(db);

  const [row] = await db
    .select({
      ...getTableColumns(device_refresh_tokens),
      firstReadAt: sql<string>`clock_timestamp()::text`,
      session: device_sessions,
      user: kilocode_users,
      ssoClaims: ssoClaims.claims,
      ssoDomain: userEmailDomain,
    })
    .from(device_refresh_tokens)
    .innerJoin(device_sessions, eq(device_sessions.id, device_refresh_tokens.device_session_id))
    .innerJoin(kilocode_users, eq(kilocode_users.id, device_sessions.kilo_user_id))
    .leftJoinLateral(ssoClaims, ssoClaimsJoinCondition)
    .where(eq(device_refresh_tokens.token_hash, tokenHash))
    .limit(1);

  // Unknown token, or a token whose session or user no longer exists: refuse
  // without revocation.
  if (!row) {
    return { ok: false, error: 'INVALID_REFRESH_TOKEN' };
  }
  const { firstReadAt, session, user } = row;

  // Expired token: refuse without revocation.
  if (new Date(row.expires_at) <= new Date()) {
    return { ok: false, error: 'INVALID_REFRESH_TOKEN' };
  }

  // Consumed outside the lost-rotation grace: refuse AND revoke the session.
  // A consume inside the grace is decided under the session lock below.
  if (row.consumed_at && !isWithinLostRotationGrace(row.consumed_at)) {
    await revokeForReuse(row.device_session_id, now);
    return { ok: false, error: 'INVALID_REFRESH_TOKEN' };
  }

  // Parent session validity BEFORE consuming.
  if (session.revoked_at) {
    return { ok: false, error: 'SESSION_REVOKED' };
  }

  // Blocked account BEFORE consuming.
  if (isBlockedAccount(user)) {
    return { ok: false, error: 'USER_BLOCKED' };
  }

  // Step 3b: Apply the domain policy that governs renewal, before the consume,
  // so a refusal leaves the token untouched. A verdict that could not be
  // evaluated throws: renewal stops instead of proceeding unverified.
  const renewalPolicy = await evaluateRenewalDomainPolicy(
    user,
    ssoAuthorityForUser(user, row.ssoClaims, row.ssoDomain)
  );
  if (renewalPolicy === 'unavailable') {
    throw new Error('Domain sign-in policy could not be evaluated for refresh rotation');
  }
  if (renewalPolicy === 'revoke') {
    await revokeDeviceSession(session.id, 'domain_ineligible');
    console.warn('[native-refresh] domain not eligible; session revoked', {
      deviceSessionId: session.id,
    });
    return { ok: false, error: 'USER_BLOCKED' };
  }

  // Anchor the lost-rotation grace check before waiting on STS secret revalidation so a slow
  // prefetch right at the grace boundary never turns an eligible retry into reuse revocation.
  const graceCheckAtMs = Date.now();
  // Prefetch the signing secret outside the row-locked transaction so STS revalidation never
  // stalls under the session lock, while deferring any read error until Step 7 so non-minting
  // outcomes (`reuse_detected` revocation, `session_revoked`, `invalid_token`, `stale_request`)
  // still execute even during a secret outage.
  const prefetchedSecret: { ok: true; value: string } | { ok: false; error: unknown } =
    await readNextAuthSecret().then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error })
    );

  // Steps 4-7:
  const outcome = await db.transaction(async tx => {
    // Step 4: Lock the parent session row and recheck revoked_at INSIDE the
    // transaction, before consuming. The pre-transaction session check above
    // can be raced by a revokeDeviceSession that commits between that read and
    // this point; holding the session row lock until this transaction commits
    // closes the gap — the revoke either commits first and this recheck refuses,
    // or it blocks until this rotation commits.
    const [lockedSession] = await tx
      .select()
      .from(device_sessions)
      .where(eq(device_sessions.id, session.id))
      .for('update')
      .limit(1);

    if (!lockedSession) {
      return { kind: 'missing_session' } as const;
    }

    if (lockedSession.revoked_at) {
      return { kind: 'session_revoked' } as const;
    }

    // Re-run the renewal policy now that the session lock is held: a domain
    // that became SSO-required (or otherwise ineligible) between the
    // pre-transaction verdict and this lock must refuse this rotation, not
    // ride the earlier verdict through the consume below.
    const lockedRenewalPolicy = await evaluateRenewalDomainPolicy(user);
    if (lockedRenewalPolicy === 'unavailable') {
      throw new Error('Domain sign-in policy could not be evaluated for refresh rotation');
    }
    if (lockedRenewalPolicy === 'revoke') {
      return { kind: 'domain_ineligible' } as const;
    }

    // Step 5: Re-read the token under the session lock. Every rotation of
    // this session holds the same lock, so this read sees the result of any
    // rotation that ran concurrently with the checks above.
    const [current] = await tx
      .select({
        expires_at: device_refresh_tokens.expires_at,
        consumed_at: device_refresh_tokens.consumed_at,
        consumedAfterFirstRead: sql<boolean>`${device_refresh_tokens.consumed_at} >= ${firstReadAt}::timestamptz`,
      })
      .from(device_refresh_tokens)
      .where(eq(device_refresh_tokens.token_hash, tokenHash))
      .limit(1);

    if (!current || new Date(current.expires_at) <= new Date()) {
      return { kind: 'invalid_token' } as const;
    }

    if (current.consumed_at) {
      // The consume that won happened after this request read the token:
      // this request is stale. Refuse it and change nothing.
      if (current.consumedAfterFirstRead) {
        return { kind: 'stale_request' } as const;
      }

      const consumedAt = current.consumed_at;
      // Recoveries stamp the retired rows with the presented token's consume
      // time. Consume stamps are per-request database reads, so two rows of a
      // session share a consume time only through such a recovery. A shared
      // consume time on a later presentation therefore means this token was
      // already recovered.
      const [matchingConsume] = await tx
        .select({ token_hash: device_refresh_tokens.token_hash })
        .from(device_refresh_tokens)
        .where(
          and(
            eq(device_refresh_tokens.device_session_id, lockedSession.id),
            gte(device_refresh_tokens.consumed_at, consumedAt),
            ne(device_refresh_tokens.token_hash, tokenHash)
          )
        )
        .limit(1);

      if (matchingConsume || !isWithinLostRotationGrace(consumedAt, graceCheckAtMs)) {
        return { kind: 'reuse_detected' } as const;
      }

      // Lost rotation: retire the unused replacement with this token's
      // consume time. This token keeps its consume time, so the recovery
      // window stays anchored to it.
      await tx
        .update(device_refresh_tokens)
        .set({ consumed_at: consumedAt })
        .where(
          and(
            eq(device_refresh_tokens.device_session_id, lockedSession.id),
            isNull(device_refresh_tokens.consumed_at)
          )
        );
      console.info('[native-refresh] lost rotation recovered', {
        deviceSessionId: lockedSession.id,
      });

      // Step 6: Update last_seen_at on the session.
      await tx
        .update(device_sessions)
        .set({ last_seen_at: now })
        .where(eq(device_sessions.id, lockedSession.id));

      // Step 7: Issue the replacement pair in the same transaction.
      if (!prefetchedSecret.ok) {
        throw prefetchedSecret.error;
      }
      const pair = await mintSessionCredentials(tx, user, lockedSession.id, prefetchedSecret.value);

      return { kind: 'ok', pair } as const;
    }

    // Ordinary rotation: consume, touch and replacement insert land in one
    // data-modifying CTE, gated on the consume so a lost consume writes
    // nothing. The replacement pair is generated and signed in memory before
    // the statement runs, so a signing failure throws with no writes made and
    // the transaction rolls back with the token still usable — the same
    // signing-failure rollback the sequential writes gave.
    if (!prefetchedSecret.ok) {
      throw prefetchedSecret.error;
    }
    const replacementRefreshToken = generateRefreshToken();
    const replacementExpiresAt = new Date(
      Date.now() + TOKEN_EXPIRY.thirtyDays * 1000
    ).toISOString();
    const accessToken = await generateApiToken(
      user,
      { deviceSessionId: lockedSession.id },
      { expiresIn: TOKEN_EXPIRY.oneHour, secret: prefetchedSecret.value }
    );

    const { rows } = await tx.execute(sql`
      WITH consumed AS (
        UPDATE device_refresh_tokens
        SET consumed_at = ${firstReadAt}::timestamptz
        WHERE token_hash = ${tokenHash}
          AND consumed_at IS NULL
          AND expires_at > ${now}::timestamptz
        RETURNING token_hash
      ),
      touched AS (
        UPDATE device_sessions
        SET last_seen_at = ${now}::timestamptz
        WHERE id = ${lockedSession.id}::uuid
          AND EXISTS (SELECT 1 FROM consumed)
        RETURNING id
      ),
      inserted AS (
        INSERT INTO device_refresh_tokens (token_hash, device_session_id, expires_at)
        SELECT ${hashToken(replacementRefreshToken)}::text, ${lockedSession.id}::uuid, ${replacementExpiresAt}::timestamptz
        WHERE EXISTS (SELECT 1 FROM consumed)
        RETURNING token_hash
      )
      SELECT
        (SELECT count(*)::int FROM consumed) AS consumed_count,
        (SELECT count(*)::int FROM touched) AS touched_count,
        (SELECT count(*)::int FROM inserted) AS inserted_count
    `);

    const writeCounts = rotationWriteCountsSchema.parse(rows[0]);
    if (writeCounts.consumed_count === 0) {
      return { kind: 'invalid_token' } as const;
    }
    if (
      writeCounts.consumed_count !== 1 ||
      writeCounts.touched_count !== 1 ||
      writeCounts.inserted_count !== 1
    ) {
      // The consume landed but a gated write did not: roll the whole rotation
      // back rather than deliver a pair whose refresh token was not persisted.
      throw new Error('Refresh rotation writes did not land as expected');
    }

    return {
      kind: 'ok',
      pair: {
        token: accessToken,
        refreshToken: replacementRefreshToken,
        expiresIn: TOKEN_EXPIRY.oneHour,
      },
    } as const;
  });

  if (outcome.kind === 'domain_ineligible') {
    await revokeDeviceSession(session.id, 'domain_ineligible');
    console.warn('[native-refresh] domain not eligible; session revoked', {
      deviceSessionId: session.id,
    });
    return { ok: false, error: 'USER_BLOCKED' };
  }

  if (outcome.kind === 'session_revoked') {
    return { ok: false, error: 'SESSION_REVOKED' };
  }

  if (outcome.kind === 'reuse_detected') {
    await revokeForReuse(session.id, now);
    return { ok: false, error: 'INVALID_REFRESH_TOKEN' };
  }

  if (outcome.kind === 'stale_request') {
    console.info('[native-refresh] stale rotation request refused', {
      deviceSessionId: session.id,
    });
    return { ok: false, error: 'INVALID_REFRESH_TOKEN' };
  }

  if (outcome.kind !== 'ok') {
    return { ok: false, error: 'INVALID_REFRESH_TOKEN' };
  }

  return { ok: true, ...outcome.pair };
}

/**
 * Create a device session and persist the attested key in a single transaction.
 *
 * Key persistence, the session insert and the credential mint run in one
 * transaction, so a partial failure commits none of them and rolls all of them
 * back. A caller that prefers a plain session without an attested-key binding
 * chooses {@link createDeviceSessionWithCredentials} instead; this function
 * makes no such choice itself.
 *
 * The session, the attested key and the minted credentials all name the account
 * of `params.user`, so they cannot disagree.
 *
 * Returns the session ID and credential pair on success.
 * Throws KeyCollisionError if the key already belongs to a different user.
 */
export async function createDeviceSessionWithAttestedKey(params: {
  userAgent?: string;
  user: User;
  verification: VerifyAdmissionOk;
  signingSecret?: Promise<string>;
}): Promise<SessionCredentialPair & { sessionId: string }> {
  const secret = await (params.signingSecret ?? readNextAuthSecret());
  const { credentials, evictedSessionIds } = await db.transaction(async tx => {
    const expectedPeppers = {
      webSessionPepper: params.user.web_session_pepper,
      apiTokenPepper: params.user.api_token_pepper,
    };
    await lockDeviceSessionOwner(tx, params.user.id, expectedPeppers);
    await persistAttestedKey(params.user.id, params.verification, tx);

    const { sessionId, evictedSessionIds } = await insertDeviceSession(tx, {
      userId: params.user.id,
      userAgent: params.userAgent,
      expectedPeppers,
      skipOwnerLock: true,
    });

    const credentials = {
      ...(await mintSessionCredentials(tx, params.user, sessionId, secret)),
      sessionId,
    };

    return { credentials, evictedSessionIds };
  });

  await closeEvictedSessions(params.user.id, evictedSessionIds);

  return credentials;
}

type DeviceSessionCredentialInput = {
  userId: string;
  userAgent?: string;
  user: User;
  deviceAuthRequestId?: string;
  signingSecret?: Promise<string>;
};

/**
 * Create a device session and mint its credential pair in a single transaction.
 *
 * Minting the refresh token in the session's transaction means a mint failure
 * cannot leave a committed session row without its refresh token. The cache of
 * evicted sessions is invalidated only after the transaction commits.
 *
 * With `claim`, the guard runs inside the transaction after the insert and the
 * cap enforcement, before the credentials are minted: a guard that reports a
 * lost claim rolls the session and its eviction back and the helper resolves
 * `null` instead of delivering credentials, so a caller without its proof
 * neither mints a session nor displaces one.
 *
 * Returns the session ID and credential pair, or `null` for a lost claim.
 */
export async function createDeviceSessionWithCredentials(
  params: DeviceSessionCredentialInput
): Promise<SessionCredentialPair & { sessionId: string }>;
export async function createDeviceSessionWithCredentials(
  params: DeviceSessionCredentialInput & { claim: DeviceSessionClaim }
): Promise<(SessionCredentialPair & { sessionId: string }) | null>;
export async function createDeviceSessionWithCredentials(
  params: DeviceSessionCredentialInput & { claim?: DeviceSessionClaim }
): Promise<(SessionCredentialPair & { sessionId: string }) | null> {
  // Both locals are assigned by the transaction, whose only early exit is a
  // throw; the catch returns before the locals are read.
  let credentials!: SessionCredentialPair & { sessionId: string };
  let evictedSessionIds!: string[];
  // Prefetch outside the transaction so STS revalidation never holds row locks, while deferring
  // any error until after `runSessionClaim` so a lost claim still returns `null` (401).
  type PrefetchedSecret = { ok: true; value: string } | { ok: false; error: unknown };
  const prefetchedSecret = await (params.signingSecret ?? readNextAuthSecret()).then<
    PrefetchedSecret,
    PrefetchedSecret
  >(
    value => ({ ok: true, value }),
    error => ({ ok: false, error })
  );
  try {
    ({ credentials, evictedSessionIds } = await db.transaction(async tx => {
      const { sessionId, evictedSessionIds } = await insertDeviceSession(tx, {
        userId: params.userId,
        userAgent: params.userAgent,
        deviceAuthRequestId: params.deviceAuthRequestId,
        expectedPeppers: {
          webSessionPepper: params.user.web_session_pepper,
          apiTokenPepper: params.user.api_token_pepper,
        },
      });

      await runSessionClaim(tx, params.claim);

      if (!prefetchedSecret.ok) {
        throw prefetchedSecret.error;
      }
      return {
        credentials: {
          ...(await mintSessionCredentials(tx, params.user, sessionId, prefetchedSecret.value)),
          sessionId,
        },
        evictedSessionIds,
      };
    }));
  } catch (error) {
    if (!isSessionCreationRefusal(error, params.claim !== undefined)) {
      throw error;
    }
    return null;
  }

  await closeEvictedSessions(params.user.id, evictedSessionIds);

  return credentials;
}

/**
 * Create a device session and mint its credential pair inside the caller's
 * transaction, for a caller that already holds the owner row lock there (the
 * device-auth redemption pipeline locks `kilocode_users` before claiming the
 * request, in the same lock order account recovery takes). The signing
 * secret is already read, so no credential read stalls inside the caller's
 * transaction. Evicted sessions are returned for the caller to close after
 * its transaction commits.
 */
export async function createDeviceSessionWithCredentialsInTransaction(
  tx: DrizzleTransaction,
  params: {
    userId: string;
    userAgent?: string;
    user: User;
    deviceAuthRequestId?: string;
    signingSecret: string;
  }
): Promise<SessionCredentialPair & { sessionId: string; evictedSessionIds: string[] }> {
  const { sessionId, evictedSessionIds } = await insertDeviceSession(tx, {
    userId: params.userId,
    userAgent: params.userAgent,
    deviceAuthRequestId: params.deviceAuthRequestId,
    skipOwnerLock: true,
  });
  const credentials = await mintSessionCredentials(
    tx,
    params.user,
    sessionId,
    params.signingSecret
  );
  return { ...credentials, sessionId, evictedSessionIds };
}

/**
 * Revoke a device session and all its refresh tokens.
 * `revokedAt` stamps the revocation; callers that must record the request time
 * (refresh-token reuse) pass it explicitly.
 */
export async function revokeDeviceSession(
  sessionId: string,
  reason: string,
  revokedAt?: string
): Promise<boolean> {
  // An abandoned sign-in never delivered its credentials, so discarding that
  // new session must not clear the legacy delivery rows of the account's
  // other live sessions.
  const deliveryCleanup =
    reason === 'sign_in_not_completed'
      ? sql``
      : sql`,
      ${legacyDeliveryTokenCleanupCtes(sql`SELECT kilo_user_id FROM revoked_sessions`)}`;
  // Only the live-to-revoked transition writes: a repeated revocation never
  // rewrites an already-revoked row's timestamp or reason, and dispatches
  // close work only for the row that changed.
  const result = await db.execute(sql`
    WITH
      revoked_sessions AS (
        UPDATE device_sessions
        SET revoked_at = ${revokedAt ?? new Date().toISOString()},
            revoked_reason = ${reason}
        WHERE id = ${sessionId} AND revoked_at IS NULL
        RETURNING kilo_user_id
      )${deliveryCleanup}
    SELECT kilo_user_id FROM revoked_sessions
  `);
  const revoked = (result.rows as Array<{ kilo_user_id: string }>)[0];
  if (!revoked) return false;
  invalidateDeviceSession(sessionId);

  await scheduleDeviceSessionRealtimeClose({
    kiloUserId: revoked.kilo_user_id,
    deviceSessionId: sessionId,
  });
  return true;
}

/** Rows one expired refresh-token delete statement removes at most. */
export const DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one refresh-token cleanup run issues at most. */
export const DEVICE_REFRESH_TOKEN_CLEANUP_MAX_BATCHES = 10;

/**
 * Delete refresh tokens whose expiry has passed in bounded, indexed batches.
 * Expired tokens are refused before any other check, so removing them changes
 * no rotation outcome.
 * @returns the number of deleted rows.
 */
export async function cleanupExpiredDeviceRefreshTokens(): Promise<number> {
  const cutoff = new Date().toISOString();
  let deleted = 0;
  for (let batch = 0; batch < DEVICE_REFRESH_TOKEN_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${device_refresh_tokens}
      WHERE token_hash = ANY (ARRAY(
        SELECT token_hash FROM ${device_refresh_tokens}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}
