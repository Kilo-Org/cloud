import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  device_sessions,
  device_refresh_tokens,
  kilocode_users,
  user_auth_provider,
} from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { eq, and, isNull, gt, gte, lt, ne, inArray, desc, sql, getTableColumns } from 'drizzle-orm';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { createHash, randomBytes } from 'node:crypto';
import { persistAttestedKey, type VerifyAdmissionOk } from './native-admission';
import { checkDomainSignInEligibility } from './email-signin-eligibility';

const REFRESH_TOKEN_BYTES = 32;

type SessionCredentialPair = { token: string; refreshToken: string; expiresIn: number };

/**
 * How long a consumed refresh token can rotate again while the pair it was
 * exchanged for was never used. A mobile client loses a rotation response
 * when the OS suspends the app mid-request, the connection drops, or the
 * keychain write fails. The client then retries with the token it still holds.
 * Without this window, that retry is reuse and revokes the session.
 */
const LOST_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

function isWithinLostRotationGrace(consumedAt: string): boolean {
  return Date.now() - new Date(consumedAt).getTime() < LOST_ROTATION_GRACE_MS;
}

async function revokeForReuse(deviceSessionId: string, revokedAt: string): Promise<void> {
  await revokeDeviceSession(deviceSessionId, 'refresh_reuse_detected', revokedAt);
  console.warn('[native-refresh] refresh token reuse detected; session revoked', {
    deviceSessionId,
  });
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
 * A domain that requires SSO allows renewal when the account is linked to that
 * domain's SSO authority, since such an account signs in through SSO.
 */
async function evaluateRenewalDomainPolicy(user: {
  id: string;
  google_user_email: string;
}): Promise<RenewalDomainPolicy> {
  const eligibility = await checkDomainSignInEligibility(user.google_user_email);
  if (eligibility.ok) {
    return 'allow';
  }

  if (eligibility.status >= 500) {
    return 'unavailable';
  }

  if (eligibility.errorCode === 'BLOCKED') {
    return 'revoke';
  }

  const domain = getLowerDomainFromEmail(user.google_user_email);
  if (domain) {
    const ssoLink = await db.query.user_auth_provider.findFirst({
      where: and(
        eq(user_auth_provider.kilo_user_id, user.id),
        eq(user_auth_provider.provider, 'workos'),
        eq(user_auth_provider.hosted_domain, domain)
      ),
      columns: { kilo_user_id: true },
    });
    if (ssoLink) {
      return 'allow';
    }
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
 * Map a caught transaction error to its outcome: a lost claim is a null
 * result, everything else keeps throwing.
 */
function rethrowUnlessClaimLost(error: unknown): void {
  if (!(error instanceof DeviceSessionClaimLostError)) {
    throw error;
  }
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
  const evicted = await executor
    .update(device_sessions)
    .set({ revoked_at: new Date().toISOString(), revoked_reason: 'session_limit' })
    .where(
      inArray(
        device_sessions.id,
        executor
          .select({ id: device_sessions.id })
          .from(device_sessions)
          .where(
            and(
              eq(device_sessions.kilo_user_id, userId),
              isNull(device_sessions.revoked_at),
              isNull(device_sessions.device_auth_request_id)
            )
          )
          .orderBy(desc(device_sessions.last_seen_at), desc(device_sessions.created_at))
          .offset(MAX_LIVE_APP_SESSIONS)
      )
    )
    .returning({ id: device_sessions.id });

  return evicted.map(row => row.id);
}

/**
 * Insert one device session inside the caller's transaction and enforce the
 * app-session cap when the session counts toward it.
 *
 * Runs in that transaction so a sign-in never commits above the cap. Returns
 * the evicted session ids for post-commit invalidation.
 */
async function insertDeviceSession(
  tx: DrizzleTransaction,
  params: { userId: string; userAgent?: string; deviceAuthRequestId?: string }
): Promise<{ sessionId: string; evictedSessionIds: string[] }> {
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
function invalidateEvictedSessions(evictedSessionIds: string[]): void {
  for (const evictedSessionId of evictedSessionIds) {
    invalidateDeviceSession(evictedSessionId);
  }
}

export async function createDeviceSession(params: {
  userId: string;
  userAgent?: string;
  deviceAuthRequestId?: string;
}): Promise<string>;
export async function createDeviceSession(params: {
  userId: string;
  userAgent?: string;
  deviceAuthRequestId?: string;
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
  params: { userId: string; userAgent?: string; deviceAuthRequestId?: string } & {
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
    rethrowUnlessClaimLost(error);
    return null;
  }

  invalidateEvictedSessions(evictedSessionIds);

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
  deviceSessionId: string
): Promise<SessionCredentialPair> {
  const token = await generateApiToken(
    user,
    { deviceSessionId },
    { expiresIn: TOKEN_EXPIRY.oneHour }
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
 * Issue an access token + refresh token pair for a device session.
 */
export async function issueSessionCredentials(
  user: User,
  deviceSessionId: string
): Promise<SessionCredentialPair> {
  return mintSessionCredentials(db, user, deviceSessionId);
}

/**
 * Rotate a refresh token. On success, returns a new token pair.
 *
 * Precondition checks (session validity, user blocked_reason, and the domain
 * policy of the account's current email) happen BEFORE the atomic consume, so a
 * refusal does not consume the token. A domain that requires SSO keeps renewing
 * for an account linked to that domain's SSO authority; a refused domain
 * revokes the session. A policy that cannot be evaluated throws without
 * revoking. An unknown or expired token is refused without revocation.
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
): Promise<
  | ({ ok: true } & SessionCredentialPair)
  | { ok: false; error: 'INVALID_REFRESH_TOKEN' | 'SESSION_REVOKED' | 'USER_BLOCKED' }
> {
  const tokenHash = hashToken(refreshToken);
  const now = new Date().toISOString();

  // Steps 1-3: Look up the token, its parent session, and the user in one
  // joined read BEFORE consuming. `firstReadAt` is the database time of this
  // request's first read. The joins are inner: a missing session or user row
  // yields no row, which refuses without revocation, and the full user row
  // read here is the one token generation consumes later.
  const [row] = await db
    .select({
      ...getTableColumns(device_refresh_tokens),
      firstReadAt: sql<string>`clock_timestamp()::text`,
      session: device_sessions,
      user: kilocode_users,
    })
    .from(device_refresh_tokens)
    .innerJoin(device_sessions, eq(device_sessions.id, device_refresh_tokens.device_session_id))
    .innerJoin(kilocode_users, eq(kilocode_users.id, device_sessions.kilo_user_id))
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
  const renewalPolicy = await evaluateRenewalDomainPolicy(user);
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

      if (matchingConsume || !isWithinLostRotationGrace(consumedAt)) {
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
    } else {
      // Atomic consume — only after the in-transaction revocation check.
      const [consumed] = await tx
        .update(device_refresh_tokens)
        .set({ consumed_at: firstReadAt })
        .where(
          and(
            eq(device_refresh_tokens.token_hash, tokenHash),
            isNull(device_refresh_tokens.consumed_at),
            gt(device_refresh_tokens.expires_at, now)
          )
        )
        .returning({ token_hash: device_refresh_tokens.token_hash });

      if (!consumed) {
        return { kind: 'invalid_token' } as const;
      }
    }

    // Step 6: Update last_seen_at on the session.
    await tx
      .update(device_sessions)
      .set({ last_seen_at: now })
      .where(eq(device_sessions.id, lockedSession.id));

    // Step 7: Issue the replacement pair in the same transaction.
    const pair = await mintSessionCredentials(tx, user, lockedSession.id);

    return { kind: 'ok', pair } as const;
  });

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
}): Promise<SessionCredentialPair & { sessionId: string }> {
  const { credentials, evictedSessionIds } = await db.transaction(async tx => {
    await persistAttestedKey(params.user.id, params.verification, tx);

    const { sessionId, evictedSessionIds } = await insertDeviceSession(tx, {
      userId: params.user.id,
      userAgent: params.userAgent,
    });

    const credentials = {
      ...(await mintSessionCredentials(tx, params.user, sessionId)),
      sessionId,
    };

    return { credentials, evictedSessionIds };
  });

  invalidateEvictedSessions(evictedSessionIds);

  return credentials;
}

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
export async function createDeviceSessionWithCredentials(params: {
  userId: string;
  userAgent?: string;
  user: User;
  deviceAuthRequestId?: string;
}): Promise<SessionCredentialPair & { sessionId: string }>;
export async function createDeviceSessionWithCredentials(params: {
  userId: string;
  userAgent?: string;
  user: User;
  deviceAuthRequestId?: string;
  claim: DeviceSessionClaim;
}): Promise<(SessionCredentialPair & { sessionId: string }) | null>;
export async function createDeviceSessionWithCredentials(
  params: {
    userId: string;
    userAgent?: string;
    user: User;
    deviceAuthRequestId?: string;
  } & { claim?: DeviceSessionClaim }
): Promise<(SessionCredentialPair & { sessionId: string }) | null> {
  // Both locals are assigned by the transaction, whose only early exit is a
  // throw; the catch returns before the locals are read.
  let credentials!: SessionCredentialPair & { sessionId: string };
  let evictedSessionIds!: string[];
  try {
    ({ credentials, evictedSessionIds } = await db.transaction(async tx => {
      const { sessionId, evictedSessionIds } = await insertDeviceSession(tx, {
        userId: params.userId,
        userAgent: params.userAgent,
        deviceAuthRequestId: params.deviceAuthRequestId,
      });

      await runSessionClaim(tx, params.claim);

      return {
        credentials: {
          ...(await mintSessionCredentials(tx, params.user, sessionId)),
          sessionId,
        },
        evictedSessionIds,
      };
    }));
  } catch (error) {
    rethrowUnlessClaimLost(error);
    return null;
  }

  invalidateEvictedSessions(evictedSessionIds);

  return credentials;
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
): Promise<void> {
  await db
    .update(device_sessions)
    .set({
      revoked_at: revokedAt ?? new Date().toISOString(),
      revoked_reason: reason,
    })
    .where(eq(device_sessions.id, sessionId));
  invalidateDeviceSession(sessionId);
}

/**
 * What a refresh-token revocation settled. Every member is a definitive answer:
 * either the session is no longer live, or the token names no session this
 * server knows, so a client retrying it can stop.
 */
export type RevokeByRefreshTokenOutcome =
  | { readonly outcome: 'revoked' }
  | { readonly outcome: 'already_revoked' }
  | { readonly outcome: 'unknown_token' };

/**
 * Revoke the device session a refresh token belongs to, for a client that
 * signed out but could not reach the authenticated revoke (offline, a deadline,
 * a 5xx, or an access token that already expired). The token is the credential
 * the client still holds: it already authorizes rotating that session, so
 * revoking the session it names grants no new authority and only reduces
 * access.
 *
 * Any row for the token counts — consumed, rotated away from, or expired —
 * because every one of them names the same device session. That matters: the
 * server's Home widget verifier keeps accepting the widget credential while the
 * session is unrevoked and has a live refresh row, so a client that lost its
 * pair must still be able to end it.
 *
 * The first revocation wins: the conditional update keeps the timestamp and
 * reason of a revocation that already happened (reuse detection, a security
 * incident), the same guarantee `revokeCurrentDeviceSession` gives.
 */
export async function revokeDeviceSessionByRefreshToken(
  refreshToken: string
): Promise<RevokeByRefreshTokenOutcome> {
  const [row] = await db
    .select({ sessionId: device_sessions.id, revokedAt: device_sessions.revoked_at })
    .from(device_refresh_tokens)
    .innerJoin(device_sessions, eq(device_sessions.id, device_refresh_tokens.device_session_id))
    .where(eq(device_refresh_tokens.token_hash, hashToken(refreshToken)))
    .limit(1);

  if (!row) {
    return { outcome: 'unknown_token' };
  }
  if (row.revokedAt) {
    return { outcome: 'already_revoked' };
  }

  const revoked = await db
    .update(device_sessions)
    .set({ revoked_at: new Date().toISOString(), revoked_reason: 'logout' })
    .where(and(eq(device_sessions.id, row.sessionId), isNull(device_sessions.revoked_at)))
    .returning({ id: device_sessions.id });
  invalidateDeviceSession(row.sessionId);

  return revoked.length > 0 ? { outcome: 'revoked' } : { outcome: 'already_revoked' };
}

/**
 * Delete refresh tokens whose expiry has passed. Expired tokens are refused
 * before any other check, so removing them changes no rotation outcome.
 * @returns the number of deleted rows.
 */
export async function cleanupExpiredDeviceRefreshTokens(): Promise<number> {
  const deleted = await db
    .delete(device_refresh_tokens)
    .where(lt(device_refresh_tokens.expires_at, new Date().toISOString()))
    .returning({ token_hash: device_refresh_tokens.token_hash });

  return deleted.length;
}
