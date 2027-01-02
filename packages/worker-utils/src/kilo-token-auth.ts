import { getWorkerDb } from '@kilocode/db/client';
import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';
import { device_sessions, kilocode_users } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { decodeJwt } from 'jose';

import { isBlockedAccount } from './account-access';
import { getCachedSecret } from './cached-secret';
import {
  DeviceSessionLookupError,
  findActiveDeviceSession,
  isActiveDeviceSession,
  deviceSessionIdSchema,
} from './device-session-auth';
import { verifyKiloToken, type KiloTokenPayload } from './kilo-token';
import {
  isKiloTokenPepperCurrent,
  isKiloUserCredentialPepperCurrent,
  type KiloTokenPepperClaims,
} from './kilo-token-pepper';
import { verifyKiloTokenForResource, type KiloResourceAudiencePolicy } from './kilo-token-policy';
import type { CloudAgentAuthority } from './cloud-agent-authority';

export type KiloBearerAuthResult = {
  userId: string;
  botId?: string;
  deviceSessionId?: string;
  organizationId?: string;
  cloudAgentAuthority?: CloudAgentAuthority;
};

export type KiloSecretBinding = {
  get(): Promise<string | null>;
};

/** Account availability: a block recorded in either column makes the account blocked. */
export type KiloUserPepperResult = { pepper: string | null; blocked: boolean };

export type GetKiloUserPepper = (
  connectionString: string,
  userId: string
) => Promise<KiloUserPepperResult | null | undefined>;

export type GetActiveDeviceSession = (
  connectionString: string,
  deviceSessionId: string,
  userId: string
) => Promise<boolean>;

export type KiloUserAuthWithDeviceSessionResult = KiloUserPepperResult & {
  deviceSessionActive: boolean;
};

export type GetUserAuthWithDeviceSession = (
  connectionString: string,
  userId: string,
  deviceSessionId: string
) => Promise<KiloUserAuthWithDeviceSessionResult | null | undefined>;

type KiloBearerAudienceOptions =
  | {
      audience?: string;
      resourceAudience?: never;
    }
  | {
      audience?: never;
      resourceAudience?: KiloResourceAudiencePolicy;
    };

export async function findKiloUserPepper(
  connectionString: string,
  userId: string
): Promise<KiloUserPepperResult | null | undefined> {
  const db = getWorkerDb(connectionString, {
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  const rows = await db
    .select({
      api_token_pepper: kilocode_users.api_token_pepper,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  const row = rows[0];
  if (!row) return undefined;
  return {
    pepper: row.api_token_pepper ?? null,
    blocked: isBlockedAccount(row),
  };
}

/**
 * The account row and the device session's live state in one query. A failure propagates as the
 * driver raised it, SQL parameters included: only a caller that reports failures through a
 * redacting logger may use it. Everyone else uses `findKiloUserPepperWithDeviceSession`.
 */
export async function queryKiloUserPepperWithDeviceSession(
  connectionString: string,
  userId: string,
  deviceSessionId: string
): Promise<KiloUserAuthWithDeviceSessionResult | null | undefined> {
  const db = getWorkerDb(connectionString, {
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  const liveDeviceSession = liveDeviceSessionCondition({ deviceSessionId, userId });
  const deviceSessionActive = deviceSessionIdSchema.safeParse(deviceSessionId).success
    ? sql<boolean>`EXISTS (SELECT 1 FROM ${device_sessions} WHERE ${liveDeviceSession})`
    : sql<boolean>`false`;
  const rows = await db
    .select({
      api_token_pepper: kilocode_users.api_token_pepper,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      device_session_active: deviceSessionActive,
      checked_at: sql`NOW()`,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  const row = rows[0];
  if (!row) return undefined;
  return {
    pepper: row.api_token_pepper ?? null,
    blocked: isBlockedAccount(row),
    deviceSessionActive:
      typeof row.device_session_active === 'boolean'
        ? row.device_session_active
        : await isActiveDeviceSession(db, deviceSessionId, userId),
  };
}

/** `queryKiloUserPepperWithDeviceSession` with any failure scrubbed of SQL and parameters. */
export async function findKiloUserPepperWithDeviceSession(
  connectionString: string,
  userId: string,
  deviceSessionId: string
): Promise<KiloUserAuthWithDeviceSessionResult | null | undefined> {
  try {
    return await queryKiloUserPepperWithDeviceSession(connectionString, userId, deviceSessionId);
  } catch {
    throw new DeviceSessionLookupError();
  }
}

type KiloBearerVerificationParams = {
  token: string | null;
  nextAuthSecret: KiloSecretBinding | string;
  workerEnv?: string;
  connectionString: string;
  getUserPepper?: GetKiloUserPepper;
  getActiveDeviceSession?: GetActiveDeviceSession;
  getUserAuthWithDeviceSession?: GetUserAuthWithDeviceSession;
  allowBlocked?: boolean;
  onRefusal?: (reason: KiloBearerRefusal) => void;
  /** Runs after token/audience/env/device-claim checks and before any account lookup. */
  allowVerifiedPayload?: (payload: KiloTokenPayload) => boolean | Promise<boolean>;
} & KiloBearerAudienceOptions;

export type KiloBearerRefusal =
  | 'missing_token'
  | 'token_verification_failed'
  | 'environment_mismatch'
  | 'device_session_claim_invalid'
  | 'payload_refused'
  | 'account_not_found'
  | 'account_blocked'
  | 'pepper_mismatch'
  | 'device_session_revoked';

type PepperRule = (
  claims: KiloTokenPepperClaims,
  accountPepper: string | null,
  nowSeconds: number
) => boolean;

/**
 * Verify a Kilo user credential against the account's current pepper and active state. The token
 * must carry a current `apiTokenPepper` claim (`isKiloUserCredentialPepperCurrent`).
 *
 * Returns null only for a credential the caller must not retry: malformed,
 * expired, wrong env, unknown user, blocked user, or a missing or stale pepper.
 * A dependency failure (secret store, database) throws, so a caller can map an
 * outage to a retryable 503 instead of reporting it as an invalid token.
 */
export function verifyKiloBearerAgainstCurrentPepper(
  params: KiloBearerVerificationParams
): Promise<KiloBearerAuthResult | null> {
  return verifyKiloBearer(params, isKiloUserCredentialPepperCurrent);
}

/**
 * Like `verifyKiloBearerAgainstCurrentPepper`, but also accepts a short-lived internal assertion
 * without a pepper claim (`isKiloTokenPepperCurrent`). Use it only on a receiver that the web or
 * another Worker addresses such assertions to.
 */
export function verifyKiloBearerOrInternalAssertionAgainstCurrentPepper(
  params: KiloBearerVerificationParams
): Promise<KiloBearerAuthResult | null> {
  return verifyKiloBearer(params, isKiloTokenPepperCurrent);
}

async function verifyKiloBearer(
  params: KiloBearerVerificationParams,
  isPepperCurrent: PepperRule
): Promise<KiloBearerAuthResult | null> {
  if (params.audience !== undefined && params.resourceAudience !== undefined) {
    throw new Error('Bearer audience and resource audience policies are mutually exclusive');
  }
  if (!params.token) {
    params.onRefusal?.('missing_token');
    return null;
  }

  const secret =
    typeof params.nextAuthSecret === 'string'
      ? params.nextAuthSecret
      : await getCachedSecret(params.nextAuthSecret, 'NEXTAUTH_SECRET');

  let payload: Awaited<ReturnType<typeof verifyKiloToken>>;
  try {
    payload =
      params.resourceAudience === undefined
        ? await verifyKiloToken(
            params.token,
            secret,
            params.audience ? { audience: params.audience } : undefined
          )
        : await verifyKiloTokenForResource(params.token, secret, params.resourceAudience);
  } catch {
    params.onRefusal?.('token_verification_failed');
    return null;
  }

  // Env check is skipped only when the caller does not pass a workerEnv.
  // When workerEnv is set, a token without env (or with a mismatched env) fails.
  if (params.workerEnv && payload.env !== params.workerEnv) {
    params.onRefusal?.('environment_mismatch');
    return null;
  }

  // A malformed session claim is refused before any lookup.
  if (
    payload.deviceSessionId !== undefined &&
    !deviceSessionIdSchema.safeParse(payload.deviceSessionId).success
  ) {
    console.warn(JSON.stringify({ event: 'device_session_claim_invalid', stage: 'legacy_auth' }));
    params.onRefusal?.('device_session_claim_invalid');
    return null;
  }

  // Callers may refuse a verified payload (for example, a disallowed authority
  // claim) before spending any account or device-session lookup. A synchronous
  // predicate stays synchronous so existing callers pay no extra microtask.
  if (params.allowVerifiedPayload) {
    const allowed = params.allowVerifiedPayload(payload);
    const admitted = typeof allowed === 'boolean' ? allowed : await allowed;
    if (!admitted) {
      params.onRefusal?.('payload_refused');
      return null;
    }
  }

  const deviceSessionId = payload.deviceSessionId;
  let result: KiloUserPepperResult | null | undefined;
  let deviceSessionActive = true;
  if (deviceSessionId !== undefined && params.getUserAuthWithDeviceSession) {
    const combined = await params.getUserAuthWithDeviceSession(
      params.connectionString,
      payload.kiloUserId,
      deviceSessionId
    );
    result = combined;
    deviceSessionActive = combined?.deviceSessionActive ?? false;
  } else if (
    deviceSessionId !== undefined &&
    !params.getUserPepper &&
    !params.getActiveDeviceSession
  ) {
    const combined = await findKiloUserPepperWithDeviceSession(
      params.connectionString,
      payload.kiloUserId,
      deviceSessionId
    );
    result = combined;
    deviceSessionActive = combined?.deviceSessionActive ?? false;
  } else {
    // The pepper and device-session reads are independent, so they share one
    // round-trip window instead of stacking on the caller's budget.
    const getUserPepper = params.getUserPepper ?? findKiloUserPepper;
    const getActiveDeviceSession = params.getActiveDeviceSession ?? findActiveDeviceSession;
    [result, deviceSessionActive] = await Promise.all([
      getUserPepper(params.connectionString, payload.kiloUserId),
      deviceSessionId === undefined
        ? true
        : getActiveDeviceSession(params.connectionString, deviceSessionId, payload.kiloUserId),
    ]);
  }
  if (!result) {
    params.onRefusal?.('account_not_found');
    return null;
  }

  if (result.blocked && !params.allowBlocked) {
    params.onRefusal?.('account_blocked');
    return null;
  }

  // The projected payload drops `tokenPurpose` and `aud`; the signature is already verified.
  const claims = { ...decodeJwt(params.token), ...payload };
  if (!isPepperCurrent(claims, result.pepper, Math.floor(Date.now() / 1000))) {
    params.onRefusal?.('pepper_mismatch');
    return null;
  }

  // A token that claims a device session is valid only while that session is
  // active and owned by the token's user. The default lookup is always used
  // when the claim is present; the injectable form exists for tests and still
  // runs the same check.
  if (payload.deviceSessionId !== undefined && !deviceSessionActive) {
    params.onRefusal?.('device_session_revoked');
    return null;
  }

  const authResult: KiloBearerAuthResult = { userId: payload.kiloUserId };
  if (payload.botId) {
    authResult.botId = payload.botId;
  }
  if (payload.deviceSessionId !== undefined) {
    authResult.deviceSessionId = payload.deviceSessionId;
  }
  if (payload.organizationId !== undefined) {
    authResult.organizationId = payload.organizationId;
  }
  if (payload.cloudAgentAuthority !== undefined) {
    authResult.cloudAgentAuthority = payload.cloudAgentAuthority;
  }
  return authResult;
}
