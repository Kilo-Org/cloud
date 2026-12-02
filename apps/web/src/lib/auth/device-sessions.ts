import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { device_sessions, device_refresh_tokens } from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { eq, and, isNull, lt, inArray, desc } from 'drizzle-orm';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { createHash, randomBytes } from 'node:crypto';
import { persistAttestedKey, type VerifyAdmissionOk } from './native-admission';

const REFRESH_TOKEN_BYTES = 32;

type SessionCredentialPair = { token: string; refreshToken: string; expiresIn: number };

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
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
