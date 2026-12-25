import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { and, eq, isNull, ne, sql, type SQL } from 'drizzle-orm';
import {
  device_sessions,
  kilocode_users,
  passkey_management_authorizations,
  type User,
} from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { liveDeviceSessionCondition } from '@kilocode/db/device-session-condition';

/** The one passkey-management action a grant authorizes. */
export type PasskeyManagementOperation = 'enroll' | 'rename' | 'remove';

/**
 * A management grant is redeemed within minutes of the primary proof that
 * minted it. The window covers the platform ceremony after the options step,
 * and nothing else: an abandoned or cancelled ceremony simply expires.
 */
export const PASSKEY_MANAGEMENT_AUTHORIZATION_TTL_MS = 5 * 60 * 1000;

const AUTHORIZATION_TOKEN_BYTES = 32;

/**
 * The grant is a bearer secret handed to one app session, so only its digest
 * is stored. Minting and consuming share this derivation, so they cannot
 * disagree about which row a token names.
 */
function hashAuthorizationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * The one definition of a grant token: the bytes, their encoding, the digest
 * the row stores, and the lifetime. Both minting paths build a grant through
 * it, so a grant they issue always carries the digest redemption looks for.
 */
function createPasskeyManagementGrantToken(): {
  token: string;
  tokenHash: string;
  expiresAt: string;
  expiresIn: number;
} {
  const token = randomBytes(AUTHORIZATION_TOKEN_BYTES).toString('base64url');

  return {
    token,
    tokenHash: hashAuthorizationToken(token),
    expiresAt: new Date(Date.now() + PASSKEY_MANAGEMENT_AUTHORIZATION_TTL_MS).toISOString(),
    expiresIn: Math.floor(PASSKEY_MANAGEMENT_AUTHORIZATION_TTL_MS / 1000),
  };
}

/**
 * The account's current pepper, correlated to the account in the same
 * statement, so a concurrent update cannot pair one account with another's
 * pepper. Account recovery rotates it.
 */
function accountWebSessionPepper(userId: string): SQL {
  return sql`(SELECT ${kilocode_users.web_session_pepper} FROM ${kilocode_users} WHERE ${kilocode_users.id} = ${userId})`;
}

/** A grant minted under one pepper authorizes nothing under another. */
function pepperMatchesAccount(userId: string): SQL {
  return sql`${passkey_management_authorizations.web_session_pepper} IS NOT DISTINCT FROM ${accountWebSessionPepper(userId)}`;
}

/**
 * The rows that match a presented grant. The device session is part of the
 * condition, so a grant is unusable once its session is revoked and can never
 * be replayed from another session of the same account.
 *
 * The session must be live and owned by the account. Nothing narrower: the app
 * mints its own sessions through the browser device-auth flow, which sets
 * `device_auth_request_id` (see `device-session-client.ts`), and the column is
 * a record of that sign-in rather than a client kind. The authority here is the
 * grant, which only a fresh primary proof for this account and session mints.
 */

/**
 * The session a management grant is bound to: a legacy device session row, or
 * the UTS grant (`sid`) behind a verified UTS bearer. Exactly one column of
 * the row names it, so a grant minted for one session family can never be
 * redeemed by the other.
 */
export type PasskeyManagementBinding =
  | { kind: 'device-session'; deviceSessionId: string }
  | { kind: 'uts-grant'; utsSid: string };

/** The binding an authenticated caller presents, or null when it may not manage passkeys. */
export function passkeyManagementBindingOf(auth: {
  credential?: string;
  deviceSessionId?: string;
  utsGrant?: { sid: string };
}): PasskeyManagementBinding | null {
  if (auth.utsGrant !== undefined) {
    return { kind: 'uts-grant', utsSid: auth.utsGrant.sid };
  }
  if (auth.credential === 'human_bearer' && auth.deviceSessionId) {
    return { kind: 'device-session', deviceSessionId: auth.deviceSessionId };
  }
  return null;
}

/** The row columns that store `binding`. */
function bindingColumns(binding: PasskeyManagementBinding) {
  return binding.kind === 'device-session'
    ? { device_session_id: binding.deviceSessionId, uts_sid: null }
    : { device_session_id: null, uts_sid: binding.utsSid };
}

/** The predicate that scopes a grant row to `binding`. */
function bindingCondition(binding: PasskeyManagementBinding) {
  return binding.kind === 'device-session'
    ? eq(passkey_management_authorizations.device_session_id, binding.deviceSessionId)
    : eq(passkey_management_authorizations.uts_sid, binding.utsSid);
}

function authorizationMatches(params: {
  tokenHash: string;
  userId: string;
  binding: PasskeyManagementBinding;
  operation: PasskeyManagementOperation;
  challengeId?: string;
}) {
  return and(
    eq(passkey_management_authorizations.token_hash, params.tokenHash),
    eq(passkey_management_authorizations.state, 'issued'),
    eq(passkey_management_authorizations.kilo_user_id, params.userId),
    bindingCondition(params.binding),
    eq(passkey_management_authorizations.operation, params.operation),
    isNull(passkey_management_authorizations.consumed_at),
    sql`${passkey_management_authorizations.expires_at} > NOW()`,
    ...(params.challengeId === undefined
      ? []
      : [eq(passkey_management_authorizations.passkey_challenge_id, params.challengeId)]),
    pepperMatchesAccount(params.userId),
    // A legacy grant dies with its device session. A UTS grant has no such
    // row here: the caller presents the verified bearer of that same grant on
    // every step, and the grant itself expires in minutes.
    ...(params.binding.kind === 'device-session'
      ? [
          sql`EXISTS (
      SELECT 1 FROM ${device_sessions}
      WHERE ${liveDeviceSessionCondition({ deviceSessionId: params.binding.deviceSessionId, userId: params.userId })}
    )`,
        ]
      : [])
  );
}

/**
 * The one translation from a presented check to the match predicate, so the
 * read-only validation and the consuming redemption always name the same
 * grant.
 */
function authorizationMatchParams(check: PasskeyManagementAuthorizationCheck) {
  return {
    tokenHash: hashAuthorizationToken(check.token),
    userId: check.userId,
    binding: check.binding,
    operation: check.operation,
    challengeId: check.challengeId,
  };
}

export type MintedPasskeyManagementAuthorization = {
  id: string;
  token: string;
  operation: PasskeyManagementOperation;
  expiresIn: number;
};

/**
 * Mint a single-use grant for one passkey-management operation. Callers must
 * have established a fresh primary proof for `userId` first; this function
 * itself authorizes nothing.
 */
export async function mintPasskeyManagementAuthorization(params: {
  userId: string;
  binding: PasskeyManagementBinding;
  operation: PasskeyManagementOperation;
}): Promise<MintedPasskeyManagementAuthorization> {
  const grant = createPasskeyManagementGrantToken();

  const [row] = await db
    .insert(passkey_management_authorizations)
    .values({
      token_hash: grant.tokenHash,
      kilo_user_id: params.userId,
      ...bindingColumns(params.binding),
      operation: params.operation,
      state: 'issued',
      web_session_pepper: accountWebSessionPepper(params.userId),
      expires_at: grant.expiresAt,
    })
    .returning({ id: passkey_management_authorizations.id });

  if (!row) {
    throw new Error('Passkey management authorization insert returned no row');
  }

  return {
    id: row.id,
    token: grant.token,
    operation: params.operation,
    expiresIn: grant.expiresIn,
  };
}

/**
 * Delete a grant minted by an operation that did not complete, so a failed
 * settlement never leaves a usable authorization behind.
 */
export async function discardPasskeyManagementAuthorization(id: string): Promise<void> {
  await db
    .delete(passkey_management_authorizations)
    .where(eq(passkey_management_authorizations.id, id));
}

/**
 * How long the app may wait for the browser half of an SSO proof. It covers
 * the sign-in itself, and nothing else: an abandoned approval expires.
 */
export const PASSKEY_MANAGEMENT_SSO_REQUEST_TTL_MS = 10 * 60 * 1000;

export type PasskeyManagementSsoAuthority =
  | Awaited<ReturnType<typeof resolveSsoAuthorityForDomain>>
  | { status: 'not_required' };

/**
 * The one domain-to-authority lookup for passkey-management SSO. An email
 * without a parseable domain has no SSO policy, so it never queries the
 * authority table.
 */
export async function resolvePasskeyManagementSsoAuthority(
  email: string
): Promise<PasskeyManagementSsoAuthority> {
  const domain = getLowerDomainFromEmail(email);
  return domain ? resolveSsoAuthorityForDomain(domain) : { status: 'not_required' };
}

/**
 * Whether a live SSO authority still governs the exact organization recorded
 * on a request. A missing recorded organization or a domain that moved to
 * another organization is not required.
 */
export async function isPasskeyManagementSsoOrganizationRequired(
  email: string,
  expectedOrganizationId: string | null | undefined
): Promise<boolean> {
  const authority = await resolvePasskeyManagementSsoAuthority(email);
  return (
    authority.status === 'required' &&
    Boolean(expectedOrganizationId) &&
    authority.sourceOrganizationId === expectedOrganizationId
  );
}

export type PasskeyManagementSsoRequest = {
  /** Public identifier the app polls with and the browser approves. */
  requestId: string;
  operation: PasskeyManagementOperation;
  expiresIn: number;
};

/**
 * Start an SSO proof. The row is `pending`: it authorizes nothing, so the app
 * can hold its id and the browser can hold it in a URL. The approving browser
 * session must be signed in to `ssoOrganizationId`, the organization the
 * account's domain currently requires.
 */
export async function createPasskeyManagementSsoRequest(params: {
  userId: string;
  binding: PasskeyManagementBinding;
  operation: PasskeyManagementOperation;
  ssoOrganizationId: string;
}): Promise<PasskeyManagementSsoRequest> {
  const [row] = await db
    .insert(passkey_management_authorizations)
    .values({
      kilo_user_id: params.userId,
      ...bindingColumns(params.binding),
      operation: params.operation,
      state: 'pending',
      sso_organization_id: params.ssoOrganizationId,
      web_session_pepper: accountWebSessionPepper(params.userId),
      expires_at: new Date(Date.now() + PASSKEY_MANAGEMENT_SSO_REQUEST_TTL_MS).toISOString(),
    })
    .returning({
      id: passkey_management_authorizations.id,
      operation: passkey_management_authorizations.operation,
    });

  if (!row) {
    throw new Error('Passkey management SSO request insert returned no row');
  }

  return {
    requestId: row.id,
    operation: row.operation,
    expiresIn: Math.floor(PASSKEY_MANAGEMENT_SSO_REQUEST_TTL_MS / 1000),
  };
}

export type PendingPasskeyManagementSsoRequest = {
  state: 'pending' | 'approved';
  operation: PasskeyManagementOperation;
  /** The organization the approval was recorded under. */
  ssoOrganizationId: string | null;
};

/**
 * Read an SSO request the app started, scoped to the account and the device
 * session it was started from. A row that expired, was collected, or belongs
 * to another session reads as absent.
 */
export async function readPasskeyManagementSsoRequest(params: {
  requestId: string;
  userId: string;
  binding: PasskeyManagementBinding;
}): Promise<PendingPasskeyManagementSsoRequest | null> {
  const [row] = await db
    .select({
      state: passkey_management_authorizations.state,
      operation: passkey_management_authorizations.operation,
      ssoOrganizationId: passkey_management_authorizations.sso_organization_id,
    })
    .from(passkey_management_authorizations)
    .where(
      and(
        eq(passkey_management_authorizations.id, params.requestId),
        eq(passkey_management_authorizations.kilo_user_id, params.userId),
        bindingCondition(params.binding),
        ne(passkey_management_authorizations.state, 'issued'),
        sql`${passkey_management_authorizations.expires_at} > NOW()`
      )
    )
    .limit(1);

  if (!row || row.state === 'issued') {
    return null;
  }

  return {
    state: row.state,
    operation: row.operation,
    ssoOrganizationId: row.ssoOrganizationId,
  };
}

/**
 * Record the browser's approval of one SSO request. The browser must be signed
 * in to the same account and to the required organization, and the request
 * must still be pending and unexpired. Account recovery rotates the pepper, so
 * a request started before recovery cannot be approved after it.
 *
 * Returns the operation the request authorizes, or null when nothing matched.
 */
export async function approvePasskeyManagementSsoRequest(params: {
  requestId: string;
  userId: string;
  ssoOrganizationId: string;
}): Promise<PasskeyManagementOperation | null> {
  const [approved] = await db
    .update(passkey_management_authorizations)
    .set({ state: 'approved', approved_at: sql`NOW()` })
    .where(
      and(
        eq(passkey_management_authorizations.id, params.requestId),
        eq(passkey_management_authorizations.kilo_user_id, params.userId),
        eq(passkey_management_authorizations.sso_organization_id, params.ssoOrganizationId),
        eq(passkey_management_authorizations.state, 'pending'),
        sql`${passkey_management_authorizations.expires_at} > NOW()`,
        pepperMatchesAccount(params.userId)
      )
    )
    .returning({ operation: passkey_management_authorizations.operation });

  return approved?.operation ?? null;
}

export type CollectedPasskeyManagementGrant = {
  token: string;
  operation: PasskeyManagementOperation;
  expiresIn: number;
};

/**
 * The one definition of the live-session existence read. It returns the query
 * so a caller can add row locking to it; the read itself locks nothing.
 */
function liveDeviceSessionRow(
  executor: DrizzleConnection,
  params: { deviceSessionId: string; userId: string }
) {
  return executor
    .select({ id: device_sessions.id })
    .from(device_sessions)
    .where(
      liveDeviceSessionCondition({
        deviceSessionId: params.deviceSessionId,
        userId: params.userId,
      })
    )
    .limit(1);
}

/**
 * Hold the caller's device session for the rest of the caller's transaction, so
 * a concurrent revocation either lands before that work or waits for it. The
 * row lock is the point: without it a revocation could commit between this read
 * and the write, and the change would land on a session that no longer exists.
 */
async function lockLiveDeviceSession(
  executor: DrizzleConnection,
  params: { deviceSessionId: string; userId: string }
): Promise<boolean> {
  const [session] = await liveDeviceSessionRow(executor, params).for('share');
  return session !== undefined;
}

/**
 * Exchange an approved SSO request for its grant, exactly once. The exchange
 * is atomic and runs in one transaction that also locks the device session, so
 * a concurrent revocation either lands before the grant is issued or waits for
 * it, and only one caller can collect.
 */
export async function collectPasskeyManagementSsoGrant(params: {
  requestId: string;
  userId: string;
  binding: PasskeyManagementBinding;
}): Promise<CollectedPasskeyManagementGrant | null> {
  const grant = createPasskeyManagementGrantToken();

  const collected = await db.transaction(async tx => {
    if (
      params.binding.kind === 'device-session' &&
      !(await lockLiveDeviceSession(tx, {
        deviceSessionId: params.binding.deviceSessionId,
        userId: params.userId,
      }))
    ) {
      return null;
    }

    const [issued] = await tx
      .update(passkey_management_authorizations)
      .set({
        state: 'issued',
        token_hash: grant.tokenHash,
        expires_at: grant.expiresAt,
      })
      .where(
        and(
          eq(passkey_management_authorizations.id, params.requestId),
          eq(passkey_management_authorizations.kilo_user_id, params.userId),
          bindingCondition(params.binding),
          eq(passkey_management_authorizations.state, 'approved'),
          sql`${passkey_management_authorizations.expires_at} > NOW()`,
          pepperMatchesAccount(params.userId)
        )
      )
      .returning({ operation: passkey_management_authorizations.operation });

    return issued ?? null;
  });

  if (!collected) {
    return null;
  }

  return {
    token: grant.token,
    operation: collected.operation,
    expiresIn: grant.expiresIn,
  };
}

export type PasskeyManagementSsoApprovalRequest = {
  userId: string;
  operation: PasskeyManagementOperation;
  /** The organization the approving browser must be signed in through. */
  ssoOrganizationId: string | null;
  /** The account pepper when the request started; account recovery rotates it. */
  webSessionPepper: string | null;
  /** The stored phase, so a page reports an approval that actually happened. */
  state: 'pending' | 'approved' | 'issued';
};

/**
 * Read one SSO management request for the browser half. The request id is
 * public, so this returns what the approval surface needs to name the account
 * and the operation, and nothing that could authorize a change on its own. The
 * stored phase is included so a page can report an approval that happened
 * instead of trusting a query flag.
 */
export async function readPasskeyManagementSsoRequestForApproval(
  requestId: string
): Promise<PasskeyManagementSsoApprovalRequest | null> {
  const [row] = await db
    .select({
      userId: passkey_management_authorizations.kilo_user_id,
      operation: passkey_management_authorizations.operation,
      ssoOrganizationId: passkey_management_authorizations.sso_organization_id,
      webSessionPepper: passkey_management_authorizations.web_session_pepper,
      state: passkey_management_authorizations.state,
    })
    .from(passkey_management_authorizations)
    .where(
      and(
        eq(passkey_management_authorizations.id, requestId),
        sql`${passkey_management_authorizations.expires_at} > NOW()`
      )
    )
    .limit(1);

  return row ?? null;
}

/**
 * Read whether a live device session owned by this account may manage its
 * passkeys. This reads the primary, not a replica: a revocation written by
 * another instance must refuse the very next management step. A request
 * without a device session, such as an ordinary API key, has no session to
 * read and is refused by the caller.
 */
export async function hasActiveNativeDeviceSession(params: {
  deviceSessionId: string;
  userId: string;
}): Promise<boolean> {
  const [row] = await liveDeviceSessionRow(db, params);
  return row !== undefined;
}

export type PasskeyManagementCallerAdmission =
  | { ok: true; user: User; binding: PasskeyManagementBinding }
  | { ok: false; response: NextResponse };

/**
 * Authenticate a native app session that asks to manage the account's
 * passkeys, and name the session its grants bind to.
 *
 * A cookie session is the browser's own path and a bearer without a device
 * session (legacy or UTS) is an ordinary API key: neither may manage passkeys.
 * A legacy session is read on the primary: a revocation written elsewhere must
 * refuse this request, and a CLI device-auth session may not manage passkeys.
 * A UTS bearer's grant was verified live for this request already.
 */
export async function admitPasskeyManagementCaller(
  request: Request,
  requestPathname: string
): Promise<PasskeyManagementCallerAdmission> {
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    requestPathname,
    uts: { scope: KILO_API_UTS_SCOPES.accountSecurityWrite, requiresSession: true },
  });
  if (auth.authFailedResponse) {
    return { ok: false, response: auth.authFailedResponse };
  }
  if (!auth.user) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 }),
    };
  }
  const binding = passkeyManagementBindingOf(auth);
  if (
    binding === null ||
    (binding.kind === 'device-session' &&
      !(await hasActiveNativeDeviceSession({
        deviceSessionId: binding.deviceSessionId,
        userId: auth.user.id,
      })))
  ) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED' },
        { status: 403 }
      ),
    };
  }
  return { ok: true, user: auth.user, binding };
}

/**
 * Bind the enrollment options challenge to its grant. The challenge is minted
 * by the options step, and the verify step must present the same pair, so a
 * challenge cannot be verified against a different grant.
 */
export async function bindPasskeyManagementChallenge(params: {
  token: string;
  userId: string;
  binding: PasskeyManagementBinding;
  challengeId: string;
}): Promise<boolean> {
  const bound = await db
    .update(passkey_management_authorizations)
    .set({ passkey_challenge_id: params.challengeId })
    .where(
      authorizationMatches({
        tokenHash: hashAuthorizationToken(params.token),
        userId: params.userId,
        binding: params.binding,
        operation: 'enroll',
      })
    )
    .returning({ id: passkey_management_authorizations.id });

  return bound.length > 0;
}

export type PasskeyManagementAuthorizationCheck = {
  token: string;
  userId: string;
  binding: PasskeyManagementBinding;
  operation: PasskeyManagementOperation;
  /** Required for enrollment: the challenge the options step minted. */
  challengeId?: string;
};

/**
 * Read-only check. The enrollment options step uses it so a grant can be
 * retried after a cancelled ceremony; it consumes nothing.
 */
export async function validatePasskeyManagementAuthorization(
  params: PasskeyManagementAuthorizationCheck,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  const [row] = await fromDb
    .select({ id: passkey_management_authorizations.id })
    .from(passkey_management_authorizations)
    .where(authorizationMatches(authorizationMatchParams(params)))
    .limit(1);

  return row !== undefined;
}

/**
 * Redeem the grant exactly once. The consuming write is atomic: concurrent
 * callers race on `consumed_at IS NULL`, so one succeeds and every replay
 * matches no row. It runs inside the caller's transaction when one is given,
 * so a mutation that rolls back leaves the grant unspent.
 *
 * The session is read `FOR SHARE` first. Under the caller's transaction that
 * read holds the session row until the change commits, so a concurrent
 * revocation either commits before this redemption (the read then sees
 * `revoked_at` and refuses) or waits and lands after the enrollment. Without
 * the lock, a revocation could commit between the check and the insert and the
 * enrollment would land on a session that no longer exists.
 */
export async function consumePasskeyManagementAuthorization(
  params: PasskeyManagementAuthorizationCheck & { fromDb?: DrizzleConnection }
): Promise<boolean> {
  const executor = params.fromDb ?? db;

  if (
    params.binding.kind === 'device-session' &&
    !(await lockLiveDeviceSession(executor, {
      deviceSessionId: params.binding.deviceSessionId,
      userId: params.userId,
    }))
  ) {
    return false;
  }

  const consumed = await executor
    .update(passkey_management_authorizations)
    .set({ consumed_at: sql`NOW()` })
    .where(authorizationMatches(authorizationMatchParams(params)))
    .returning({ id: passkey_management_authorizations.id });

  return consumed.length > 0;
}

/** Rows one expired grant delete statement removes at most. */
export const PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one expired-grant cleanup run issues at most. */
export const PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_MAX_BATCHES = 10;

/** Grants that can no longer authorize anything, for the passkey cron. */
export async function deleteExpiredPasskeyManagementAuthorizations(
  cutoff: string
): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${passkey_management_authorizations}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${passkey_management_authorizations}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}
