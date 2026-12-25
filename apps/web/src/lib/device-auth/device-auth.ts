import 'server-only';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  device_auth_requests,
  kilocode_users,
  legacy_device_auth_issuance,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { eq, and, gt, gte, inArray, isNull, isNotNull, sql, type SQL } from 'drizzle-orm';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { createHash, randomInt, randomBytes } from 'node:crypto';
import {
  closeEvictedSessions,
  createDeviceSessionWithCredentialsInTransaction,
} from '@/lib/auth/device-sessions';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { hashOpaqueSecret } from '@/lib/auth/secret-hash';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import {
  hasNonAsciiCodePoint,
  normalizeSsoDomain,
} from '@kilocode/app-shared/organizations/sso-domain';
import { liveSsoDomainClaimPredicate } from '@kilocode/worker-utils/organization-sso';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import {
  requestingClientColumns,
  requestingClientOfRow,
  type RequestingClient,
} from './requesting-client';
import {
  getLivePendingLinkByHash,
  hashPendingLinkSecret,
  resolveStoredPendingLinkForUser,
  type PendingLinkResult,
} from '@/lib/auth/pending-link';
import { consumeSignInMethodChangeCode } from '@/lib/auth/sign-in-method-change-email-code';
import { markAuthAuditLockout } from '@/lib/auth/auth-audit';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  DEVICE_AUTH_PENDING_LIMIT_MESSAGE,
  DEVICE_AUTH_REFUSAL_CODES,
  DeviceAuthRefusalError,
} from './refusal-codes';
import { normalizeDeviceAuthUserCode } from './user-code';

export type { RequestingClient } from './requesting-client';
export {
  DEVICE_AUTH_PENDING_LIMIT_MESSAGE,
  DEVICE_AUTH_REFUSAL_CODES,
  DeviceAuthRefusalError,
  deviceAuthRefusalCopy,
  refusalCopyFor,
  type DeviceAuthRefusalCode,
} from './refusal-codes';
export { normalizeDeviceAuthUserCode } from './user-code';

export type DeviceAuthPendingLink = {
  provider: AuthProviderId;
  email: string;
  displayName: string | null;
  /**
   * Whether adding it needs the code emailed to the account. An explicit link
   * spent its code when it started; a link to an existing account did not.
   */
  needsEmailedCode: boolean;
};

/** The live pending link an already-loaded request row carries, without a second request read. */
export async function getDeviceAuthPendingLinkForRequest(
  request:
    | Pick<DeviceAuthRequestRow, 'status' | 'expires_at' | 'pending_link_secret_hash'>
    | null
    | undefined
): Promise<DeviceAuthPendingLink | null> {
  if (
    !request ||
    request.status !== 'pending' ||
    isDeviceAuthRequestExpired(request) ||
    !request.pending_link_secret_hash
  ) {
    return null;
  }
  const pending = await getLivePendingLinkByHash(request.pending_link_secret_hash);
  if (!pending) return null;
  return {
    provider: pending.provider,
    email: pending.email,
    displayName: pending.display_name,
    needsEmailedCode: pending.kind === 'existing_account',
  };
}

/**
 * What the approver presents to add a pending link: the emailed code for that
 * link, bound to the approving browser session.
 */
export type DeviceAuthPendingLinkProof = {
  email: string;
  webSessionId: string | undefined;
  code?: string;
  challengeId?: string;
};

/**
 * Spends the emailed code that authorizes adding a pending link to an existing
 * account. A device approval comes from a browser session, and a session
 * cookie alone does not prove the mailbox, so it is held to the same code as a
 * link started from Connected accounts.
 */
async function spendPendingLinkCode(
  tx: DrizzleTransaction,
  requestId: string,
  userId: string,
  provider: AuthProviderId,
  proof: DeviceAuthPendingLinkProof | undefined
): Promise<DeviceAuthRefusalError | undefined> {
  if (!proof?.webSessionId) {
    throw new DeviceAuthRefusalError(
      DEVICE_AUTH_REFUSAL_CODES.pendingLinkReauthRequired,
      requestId
    );
  }
  if (!proof.code || !proof.challengeId) {
    throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid, requestId);
  }
  const result = await consumeSignInMethodChangeCode(
    { userId, email: proof.email, change: 'link', provider, webSessionId: proof.webSessionId },
    proof.code,
    proof.challengeId,
    tx
  );
  if (result === 'invalid') {
    return new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid, requestId);
  }
  if (result === 'locked_now') {
    return markAuthAuditLockout(
      new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeLocked, requestId)
    );
  }
  if (result === 'locked') {
    return new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeLocked, requestId);
  }
  return undefined;
}

const CODE_LENGTH = 8;
const CODE_EXPIRATION_MINUTES = 10;
/** The whole life of a device authorization code, in seconds. */
export const DEVICE_AUTH_CODE_LIFETIME_SECONDS = CODE_EXPIRATION_MINUTES * 60;
const MAX_PENDING_REQUESTS_PER_IP = 5;
const MAX_USER_CODE_ATTEMPTS = 5;
/** Advisory-lock namespace for the per-address pending count and insert. */
const PENDING_LIMIT_LOCK_NAMESPACE = 'device_auth_request_pending';
/**
 * Bound on the wait for the per-address lock.
 *
 * A request holds a database connection while it waits for the lock, so the wait
 * is bounded and a request that cannot take the lock within the bound is refused
 * with {@link DeviceAuthPendingLimitError}. The bound is far longer than the
 * serialized section it guards (one count plus one insert).
 */
export const DEVICE_AUTH_PENDING_LOCK_WAIT_MS = 5_000;
/** SQLSTATE of a statement cancelled because it waited for a lock too long. */
const LOCK_NOT_AVAILABLE = '55P03';

/** Rate-limit error thrown when an IP has too many live pending requests. */
export class DeviceAuthPendingLimitError extends Error {
  /** Seconds until the address's oldest live pending row expires. */
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number = DEVICE_AUTH_CODE_LIFETIME_SECONDS) {
    super(DEVICE_AUTH_PENDING_LIMIT_MESSAGE);
    this.name = 'DeviceAuthPendingLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * The retry advisory a pending-limit refusal reports, in seconds. A count that
 * cannot report the address's oldest live row (so the block's real end is not
 * known) falls back to the full code lifetime, so the copy never promises a
 * shorter wait than the block lasts. A known remaining life is clamped to
 * `1..DEVICE_AUTH_CODE_LIFETIME_SECONDS`, rounded up, for the same reason: a
 * second-long remainder is still a wait the client must respect.
 */
function pendingRetryAfterSeconds(remaining: number | null): number {
  if (remaining === null || !Number.isFinite(remaining)) return DEVICE_AUTH_CODE_LIFETIME_SECONDS;
  return Math.min(Math.max(Math.ceil(remaining), 1), DEVICE_AUTH_CODE_LIFETIME_SECONDS);
}

/**
 * Generate a random human-readable device authorization code.
 * Uses only unambiguous characters for better UX.
 */
export function generateUserCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += chars.charAt(randomInt(chars.length));
  }
  // Format as XXXX-XXXX (8 characters total)
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * Generate a high-entropy device secret for polling.
 * 256-bit random value encoded as base64url.
 */
export function generateDeviceSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hash a device secret with SHA-256.
 * The secret is already high-entropy, so a plain digest is sufficient.
 */
export function hashDeviceSecret(secret: string): string {
  return hashOpaqueSecret(secret);
}

function derivePollSecret(deviceSecret: string): string {
  return createHash('sha256')
    .update('kilo:device-auth:poll-secret:v2:')
    .update(deviceSecret)
    .digest('base64url');
}

// A poll secret's digest must never match the unprefixed POST lookup for older rows.
function hashPollSecret(pollSecret: string): string {
  return `v2:${hashDeviceSecret(pollSecret)}`;
}

function legacyPollIdentity(pollSecret: string): SQL {
  return sql`(${eq(device_auth_requests.device_code_hash, hashPollSecret(pollSecret))} OR ${eq(device_auth_requests.code, pollSecret)})`;
}

/**
 * Create a new device authorization request.
 *
 * The client keeps two secrets: `code` for legacy GET polling/cancel and `deviceCode`
 * for POST redemption (which can mint a refresh session). The short `user_code` is
 * only for the approval page. A GET secret cannot be used to recover the POST secret.
 *
 * A request that already has `MAX_PENDING_REQUESTS_PER_IP` live pending rows from
 * the same address is refused before any row is written, with a
 * `retryAfterSeconds` advisory read from its oldest live row. The count and the
 * insert run inside one transaction that holds a per-address advisory lock, so
 * the limit is evaluated against the rows committed by the requests that came
 * before.
 * `pg_advisory_xact_lock` releases on commit or rollback, so the lock never
 * outlives the transaction. The wait for that lock is bounded by
 * {@link DEVICE_AUTH_PENDING_LOCK_WAIT_MS}; a request that cannot take the lock
 * within the bound is refused with {@link DeviceAuthPendingLimitError}.
 */
export async function createDeviceAuthRequest(params: {
  userAgent?: string;
  ipAddress?: string;
  requestingClient?: RequestingClient;
  pendingLinkToken?: string;
}): Promise<{
  /** The row id, for the audit row; never shown to the device. */
  requestId: string;
  code: string;
  userCode: string;
  deviceCode: string;
  expiresAt: Date;
  requestingClient: RequestingClient | null;
}> {
  const { userAgent, ipAddress, requestingClient = null } = params;

  // Validate IP address on Production
  if (process.env['NODE_ENV'] === 'production' && !ipAddress) {
    throw new Error('IP address is required in production');
  }

  // Hash-only writes, always: the row stores `code = null` and only the
  // `v2:`-prefixed poll digest, so a table reader cannot poll or redeem an
  // approved request. Rows written before this change keep their plaintext
  // `code` and stay pollable through `legacyPollIdentity` until they expire
  // (minutes), which bounds the dual-read window to the code lifetime.
  const deviceSecret = generateDeviceSecret();
  const pollSecret = derivePollSecret(deviceSecret);
  const deviceCodeHash = hashPollSecret(pollSecret);
  const expiresAt = new Date(Date.now() + CODE_EXPIRATION_MINUTES * 60 * 1000);

  try {
    return await db.transaction(async tx => {
      if (ipAddress) {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${DEVICE_AUTH_PENDING_LOCK_WAIT_MS}'`));

        // The count and the insert below are one serialized unit for this
        // address. The first key namespaces the surface so it cannot contend with
        // another feature's advisory locks.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${PENDING_LIMIT_LOCK_NAMESPACE}), hashtext(${ipAddress}))`
        );

        // One instant for both the live-row predicate and the retry advisory,
        // captured after the lock: taking the lock can wait up to
        // DEVICE_AUTH_PENDING_LOCK_WAIT_MS, and rows that expire during that
        // wait must not count as live, nor the advisory promise their time.
        const now = new Date().toISOString();

        const [result] = await tx
          .select({
            count: sql<number>`count(*)::int`,
            // Remaining seconds of the OLDEST live counted row, by the same clock
            // as the count: when the count is at the limit, this is when the
            // block ends.
            retryAfterSeconds: sql<
              number | null
            >`ceil(extract(epoch from min(${device_auth_requests.expires_at}) - ${now}::timestamptz))::int`,
          })
          .from(device_auth_requests)
          .where(
            and(
              eq(device_auth_requests.ip_address, ipAddress),
              eq(device_auth_requests.status, 'pending'),
              requestIsLiveAt(now)
            )
          );

        if (result && result.count >= MAX_PENDING_REQUESTS_PER_IP) {
          throw new DeviceAuthPendingLimitError(pendingRetryAfterSeconds(result.retryAfterSeconds));
        }
      }

      for (let attempt = 0; attempt < MAX_USER_CODE_ATTEMPTS; attempt++) {
        const userCode = generateUserCode();
        const [inserted] = await tx
          .insert(device_auth_requests)
          .values({
            code: null,
            user_code: userCode,
            device_code_hash: deviceCodeHash,
            status: 'pending',
            expires_at: expiresAt.toISOString(),
            user_agent: userAgent,
            ip_address: ipAddress,
            pending_link_secret_hash: params.pendingLinkToken
              ? hashPendingLinkSecret(params.pendingLinkToken)
              : null,
            ...requestingClientColumns(requestingClient),
          })
          .onConflictDoNothing({
            target: device_auth_requests.user_code,
            where: sql`${device_auth_requests.user_code} IS NOT NULL`,
          })
          .returning({ id: device_auth_requests.id });

        if (inserted) {
          return {
            requestId: inserted.id,
            code: pollSecret,
            userCode,
            deviceCode: deviceSecret,
            expiresAt,
            requestingClient,
          };
        }
      }

      throw new Error('Unable to allocate a device authorization user code');
    });
  } catch (error) {
    // A wait that exceeds the bound gets the same refusal as a caller at the
    // limit: the address's lock is held by requests that are still in flight.
    if (isLockWaitTimeout(error)) throw new DeviceAuthPendingLimitError();
    throw error;
  }
}

/**
 * Whether the failure is a statement cancelled by `lock_timeout`. Drizzle wraps
 * query errors, so the SQLSTATE sits on the wrapped cause rather than the thrown
 * error.
 */
function isLockWaitTimeout(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4; depth++) {
    if (!current || typeof current !== 'object') return false;
    if ('code' in current && current.code === LOCK_NOT_AVAILABLE) return true;
    if (!('cause' in current)) return false;
    current = current.cause;
  }
  return false;
}

/**
 * Get a device auth request by its displayed user code (approval side).
 *
 * The argument is normalized here, so every approval-side lookup accepts a code
 * as a person typed it.
 */
export async function getDeviceAuthRequest(userCode: string) {
  const [request] = await db
    .select()
    .from(device_auth_requests)
    .where(eq(device_auth_requests.user_code, normalizeDeviceAuthUserCode(userCode)))
    .limit(1);

  return request;
}

type DeviceAuthRequestRow = typeof device_auth_requests.$inferSelect;
type DeviceAuthUserRow = typeof kilocode_users.$inferSelect;
type DeviceAuthRequestStatus = DeviceAuthRequestRow['status'];

/**
 * The one device-request expiry rule: a request is live while its deadline is
 * after the instant, so it expires at the deadline. The approval action, the
 * pending-request count, both redemption predicates, the approval page and
 * cleanup compare with it.
 */
function isExpiredAt(expiresAt: string, now = new Date().toISOString()): boolean {
  return new Date(expiresAt).getTime() <= Date.parse(now);
}

/** The same rule as a query condition: the rows that are still live. */
function requestIsLiveAt(now: string): SQL {
  return gt(device_auth_requests.expires_at, now);
}

/**
 * Check if a device auth request has expired. This is the expiry rule.
 *
 * `now` is the instant the caller acts on, so a caller that also writes with a
 * captured instant decides liveness against that same instant and a request it
 * refuses is never approved later in the same call.
 */
export function isDeviceAuthRequestExpired(
  request: {
    expires_at: string;
    status: DeviceAuthRequestStatus;
  },
  now = new Date().toISOString()
): boolean {
  return request.status === 'expired' || isExpiredAt(request.expires_at, now);
}

/** The approved request as its approval notice describes the requester. */
export type ApprovedDeviceAuthRequest = {
  id: string;
  requestingClientName: string | null;
  userAgent: string | null;
  ipAddress: string | null;
};

export class LegacyDeviceApprovalRetiredError extends Error {}

/**
 * Approve a device authorization request by its displayed user code. Returns
 * the request only to the call whose conditional update approved it; a refusal
 * names the row it refused when one matched.
 */
export async function approveDeviceAuthRequest(
  userCode: string,
  userId: string,
  options: {
    confirmedClientId?: string;
    addPendingLink?: boolean;
    /** Required to add a pending link to an existing account. */
    pendingLinkProof?: DeviceAuthPendingLinkProof;
  } = {}
): Promise<ApprovedDeviceAuthRequest> {
  const code = normalizeDeviceAuthUserCode(userCode);
  const outcome = await db.transaction(async tx => {
    // Hold the shared lock through commit. The cutover UPDATE must wait for
    // existing approvals; approvals queued behind it see the retired row.
    const [barrier] = await tx
      .select({ retired: legacy_device_auth_issuance.retired })
      .from(legacy_device_auth_issuance)
      .where(eq(legacy_device_auth_issuance.id, 1))
      .for('share');
    if (!barrier) throw new Error('Legacy device issuance barrier is missing');
    if (barrier.retired) throw new LegacyDeviceApprovalRetiredError();

    // Account anonymization locks the user before touching device and proof rows.
    const [approver] = await tx
      .select({
        blocked_at: kilocode_users.blocked_at,
        blocked_reason: kilocode_users.blocked_reason,
        email: kilocode_users.google_user_email,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('share');
    if (!approver || isBlockedAccount(approver)) {
      throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.approverUnavailable);
    }

    const [existing] = await tx
      .select()
      .from(device_auth_requests)
      .where(eq(device_auth_requests.user_code, code))
      .for('no key update');
    if (!existing) throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotFound);
    if (existing.status !== 'pending') {
      throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotPending, existing.id);
    }

    const now = new Date().toISOString();
    const requestId = eq(device_auth_requests.id, existing.id);
    if (isDeviceAuthRequestExpired(existing, now)) {
      await tx.update(device_auth_requests).set({ status: 'expired' }).where(requestId);
      return new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestExpired, existing.id);
    }

    const confirmed =
      existing.requesting_client_id !== null &&
      confirmRequestingClient(
        existing.id,
        existing.requesting_client_id,
        options.confirmedClientId
      );

    let clearPendingLink = false;
    if (existing.pending_link_secret_hash) {
      const livePending = await getLivePendingLinkByHash(existing.pending_link_secret_hash, tx);
      if (livePending) {
        if (options.addPendingLink === undefined) {
          throw new DeviceAuthRefusalError(
            DEVICE_AUTH_REFUSAL_CODES.pendingLinkChoiceRequired,
            existing.id
          );
        }
        clearPendingLink = options.addPendingLink === false;
        if (options.addPendingLink && livePending.kind === 'existing_account') {
          if (options.pendingLinkProof && options.pendingLinkProof.email !== approver.email) {
            throw new DeviceAuthRefusalError(
              DEVICE_AUTH_REFUSAL_CODES.pendingLinkReauthRequired,
              existing.id
            );
          }
          const refusal = await spendPendingLinkCode(
            tx,
            existing.id,
            userId,
            livePending.provider,
            options.pendingLinkProof
          );
          // Commit wrong-code attempt accounting but never approve on a refusal.
          if (refusal) return refusal;
        }
      }
    }

    await tx
      .update(device_auth_requests)
      .set({
        status: 'approved',
        kilo_user_id: userId,
        approved_at: now,
        ...(confirmed ? { client_confirmed_at: now } : {}),
        ...(clearPendingLink ? { pending_link_secret_hash: null } : {}),
      })
      .where(requestId);

    return {
      id: existing.id,
      requestingClientName: existing.requesting_client_name,
      userAgent: existing.user_agent,
      ipAddress: existing.ip_address,
    };
  });

  if (outcome instanceof DeviceAuthRefusalError) throw outcome;
  return outcome;
}

function confirmRequestingClient(
  requestId: string,
  requestingClientId: string,
  confirmedClientId?: string
): true {
  if (confirmedClientId !== requestingClientId) {
    throw new DeviceAuthRefusalError(
      DEVICE_AUTH_REFUSAL_CODES.clientConfirmationMismatch,
      requestId
    );
  }
  return true;
}

/**
 * Deny a device authorization request by its displayed user code. Returns the
 * denied row's id; a refusal names the row it refused when one matched.
 */
export async function denyDeviceAuthRequest(userCode: string): Promise<{ requestId: string }> {
  const code = normalizeDeviceAuthUserCode(userCode);
  const request = await getDeviceAuthRequest(code);

  if (!request) {
    throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotFound);
  }

  if (request.status !== 'pending') {
    throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotPending, request.id);
  }

  const [denied] = await db
    .update(device_auth_requests)
    .set({ status: 'denied' })
    .where(
      and(eq(device_auth_requests.user_code, code), eq(device_auth_requests.status, 'pending'))
    )
    .returning({ id: device_auth_requests.id });

  if (!denied) {
    throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotPending, request.id);
  }
  return { requestId: denied.id };
}

/**
 * Cancel a request from the device that started it. The poll secret is that
 * device's proof of ownership: it already authorises polling the request and
 * no browser session exists in the client that started it. Returns the
 * cancelled row's id, and whether this call cancelled it (`changed`) or found
 * it already denied or expired.
 */
export async function cancelDeviceAuthRequest(
  code: string
): Promise<{ requestId: string; changed: boolean }> {
  const identity = legacyPollIdentity(code);
  const [cancelled] = await db
    .update(device_auth_requests)
    .set({ status: 'denied' })
    .where(and(identity, eq(device_auth_requests.status, 'pending')))
    .returning({ id: device_auth_requests.id });

  if (cancelled) {
    return { requestId: cancelled.id, changed: true };
  }

  const [request] = await db
    .select({ id: device_auth_requests.id, status: device_auth_requests.status })
    .from(device_auth_requests)
    .where(identity)
    .limit(1);

  if (!request) {
    throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotFound);
  }

  // A request the approver denied, or that already expired, is cancelled.
  if (request.status === 'denied' || request.status === 'expired') {
    return { requestId: request.id, changed: false };
  }

  throw new DeviceAuthRefusalError(DEVICE_AUTH_REFUSAL_CODES.requestNotPending, request.id);
}

/**
 * The outcome of the shared redemption pipeline. Each redeemer maps it into its
 * own response, because their status vocabularies and extra fields differ.
 */
type RedeemOutcome<TCredentials> =
  | {
      outcome: 'redeemed';
      credentials: TCredentials;
      request: DeviceAuthRequestRow;
      userId: string;
      /** The owner's peppers as locked at claim time, for the post-commit link guard. */
      claimPeppers: { webSessionPepper: string | null; apiTokenPepper: string | null };
      pendingLink?: PendingLinkResult;
    }
  | { outcome: 'denied'; requestId: string; userId: string }
  | { outcome: 'not-redeemed'; status: DeviceAuthRequestStatus; requestId?: string };

/**
 * The current status of a request a caller could not consume. A request past
 * its deadline is marked expired here, so both redeemers leave the same state.
 */
async function describeNotRedeemed(identity: SQL): Promise<RedeemOutcome<never>> {
  const [request] = await db.select().from(device_auth_requests).where(identity).limit(1);

  // A missing row reports expired too, so a caller cannot enumerate requests.
  if (!request) return { outcome: 'not-redeemed', status: 'expired' };

  if (!isDeviceAuthRequestExpired(request)) {
    return { outcome: 'not-redeemed', status: request.status, requestId: request.id };
  }

  if (request.status !== 'expired') {
    await db
      .update(device_auth_requests)
      .set({ status: 'expired' })
      .where(eq(device_auth_requests.id, request.id));
  }
  return { outcome: 'not-redeemed', status: 'expired', requestId: request.id };
}

/** Whether a live organization claimed the account's email domain for SSO at or after the approval. */
async function ssoEnforcedSinceApproval(
  tx: DrizzleTransaction,
  email: string,
  approvedAt: string | null
): Promise<boolean> {
  const rawDomain = getLowerDomainFromEmail(email);
  const domain = rawDomain === null ? null : normalizeSsoDomain(rawDomain);
  if (!domain) return false;
  const claims = await tx
    .select({ domain: organization_sso_domains.domain })
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .where(
      and(
        liveSsoDomainClaimPredicate([domain], {
          includeNonAsciiLegacy: rawDomain !== null && hasNonAsciiCodePoint(rawDomain),
        }),
        approvedAt === null ? undefined : gte(organization_sso_domains.created_at, approvedAt)
      )
    );
  return claims.some(claim => (normalizeSsoDomain(claim.domain) ?? claim.domain) === domain);
}

/**
 * The one redemption pipeline both redeemers use. It owns the single atomic
 * transaction both redeemers share: lock the account row `FOR UPDATE`, claim
 * the request (`approved` → `consumed`), and mint the credentials the caller
 * supplies, all in one commit. That order matches account recovery, which
 * locks the account first and then denies its approved requests, so a
 * recovery either commits first — the claim then finds the request denied,
 * or the account blocked under the lock — or waits for this transaction and
 * revokes the session it minted. No window lets a recovery epoch commit
 * between the claim and the mint. A mint failure rolls the claim back with
 * the transaction, leaving the request approved for a retry; a blocked owner
 * denies the request inside the same transaction instead of restoring it.
 * The pending link completes only after that commit, so a rolled-back mint
 * never reports a link result for an attach that never happened.
 */
async function redeemApprovedRequest<TCredentials>(params: {
  /** Identifies the single row this caller redeems: its device-code hash, or its poll secret. */
  identity: SQL;
  /** Extra consume condition; the legacy poll redeems only a request that names its user. */
  consumeGuard?: SQL;
  mint: (context: {
    tx: DrizzleTransaction;
    user: DeviceAuthUserRow;
    request: DeviceAuthRequestRow;
    signingSecret: string;
  }) => Promise<TCredentials>;
}): Promise<RedeemOutcome<TCredentials>> {
  // Locate the candidate so its account can be locked first. The claim
  // below, not this read, decides who redeems the row.
  const [candidate] = await db
    .select()
    .from(device_auth_requests)
    .where(and(params.identity, params.consumeGuard))
    .limit(1);

  if (!candidate) {
    return describeNotRedeemed(params.identity);
  }

  // A candidate that names no owner yet is still pending (or terminal
  // without one): there is no account to lock and nothing to claim. Return
  // its status now instead of waiting out the secret prefetch below — an
  // approval landing during that wait would otherwise claim under a null
  // owner and throw. The next poll re-reads the row and redeems it.
  if (!candidate.kilo_user_id) {
    if (isDeviceAuthRequestExpired(candidate)) {
      return describeNotRedeemed(params.identity);
    }
    return { outcome: 'not-redeemed', status: candidate.status, requestId: candidate.id };
  }
  const lockedUserId = candidate.kilo_user_id;

  // Capture the owner's peppers before the transaction: a rotation that
  // commits before the lock below is a new account epoch, and the locked
  // re-read must refuse it exactly as device-session issuance refuses a
  // stale owner read.
  const [owner] = await db
    .select({
      webSessionPepper: kilocode_users.web_session_pepper,
      apiTokenPepper: kilocode_users.api_token_pepper,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, lockedUserId))
    .limit(1);
  const expectedPeppers = owner;

  // Prefetch the signing secret outside the transaction so its read never
  // stalls under the account lock, while deferring any error until after the
  // claim so a not-redeemed request still reports its status during an outage.
  type PrefetchedSecret = { ok: true; value: string } | { ok: false; error: unknown };
  const prefetchedSecret = await readNextAuthSecret().then<PrefetchedSecret, PrefetchedSecret>(
    value => ({ ok: true, value }),
    error => ({ ok: false, error })
  );

  const outcome = await db.transaction(async tx => {
    // Lock order is the recovery lock order: account row first, request row
    // second. Account recovery takes the same order, so the two transactions
    // serialize on the account row with no deadlock and no epoch window.
    const [user] = await tx
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, lockedUserId))
      .for('update')
      .limit(1);

    // Sample the database wall clock AFTER acquiring the owner lock: PostgreSQL
    // `NOW()` is fixed at transaction start, so it cannot observe an approval
    // expiring while waiting on the `FOR UPDATE` lock. One `clock_timestamp()`
    // sample feeds both the expiry predicate and `consumed_at`.
    const claimClock = await tx.execute<{ claim_at: string }>(
      sql`SELECT clock_timestamp()::timestamptz::text AS claim_at`
    );
    const claimAt = claimClock.rows[0]?.claim_at;
    if (!claimAt) {
      throw new Error('Failed to read database claim timestamp');
    }

    // Atomic claim — UPDATE … RETURNING guarantees at most one caller succeeds.
    const [claimed] = await tx
      .update(device_auth_requests)
      .set({ status: 'consumed', consumed_at: claimAt })
      .where(
        and(
          eq(device_auth_requests.id, candidate.id),
          eq(device_auth_requests.kilo_user_id, lockedUserId),
          params.consumeGuard,
          eq(device_auth_requests.status, 'approved'),
          gt(device_auth_requests.expires_at, claimAt),
          isNull(device_auth_requests.consumed_at)
        )
      )
      .returning();

    if (!claimed) {
      const [current] = await tx
        .select()
        .from(device_auth_requests)
        .where(eq(device_auth_requests.id, candidate.id))
        .limit(1);
      if (!current) return { outcome: 'not-redeemed', status: 'expired' } as const;
      if (isDeviceAuthRequestExpired(current)) {
        if (current.status !== 'expired') {
          await tx
            .update(device_auth_requests)
            .set({ status: 'expired' })
            .where(eq(device_auth_requests.id, current.id));
        }
        return { outcome: 'not-redeemed', status: 'expired', requestId: current.id } as const;
      }
      return { outcome: 'not-redeemed', status: current.status, requestId: current.id } as const;
    }

    if (!user) {
      throw new Error('User not found');
    }
    const pepperRotated =
      expectedPeppers !== undefined &&
      (user.web_session_pepper !== expectedPeppers.webSessionPepper ||
        user.api_token_pepper !== expectedPeppers.apiTokenPepper);
    if (isBlockedAccount(user) || pepperRotated) {
      await tx
        .update(device_auth_requests)
        .set({ status: 'denied' })
        .where(eq(device_auth_requests.id, claimed.id));
      return { outcome: 'denied', requestId: claimed.id, userId: user.id } as const;
    }

    // Recheck domain admission at redemption, under the account lock: a
    // domain blacklisted after approval must not redeem the approval, the
    // same refusal every other credential path applies at mint time. The same
    // holds for a domain an organization put under mandatory SSO after the
    // approval: the browser session that approved it proved no SSO sign-in. An
    // approval made under enforcement stays redeemable, or no SSO member could
    // sign in a device.
    if (
      (await isUserBlacklistedByDomain(user)) ||
      (await ssoEnforcedSinceApproval(tx, user.google_user_email, claimed.approved_at))
    ) {
      await tx
        .update(device_auth_requests)
        .set({ status: 'denied' })
        .where(eq(device_auth_requests.id, claimed.id));
      return { outcome: 'denied', requestId: claimed.id, userId: user.id } as const;
    }

    if (!prefetchedSecret.ok) {
      throw prefetchedSecret.error;
    }

    const credentials = await params.mint({
      tx,
      user,
      request: claimed,
      signingSecret: prefetchedSecret.value,
    });
    return {
      outcome: 'redeemed',
      credentials,
      request: claimed,
      userId: user.id,
      claimPeppers: {
        webSessionPepper: user.web_session_pepper,
        apiTokenPepper: user.api_token_pepper,
      },
    } as const;
  });

  if (outcome.outcome !== 'redeemed') return outcome;

  // The pending link completes after the redemption commit, outside the
  // account lock. If a recovery rotated the peppers in between, the claimed
  // link belongs to the pre-reset account and must not attach now: recovery
  // deletes the pending row, and this re-read refuses the completion even
  // if the delete lands after this check would have read it live.
  let pendingLink: PendingLinkResult | undefined;
  if (outcome.request.pending_link_secret_hash) {
    const [current] = await db
      .select({
        webSessionPepper: kilocode_users.web_session_pepper,
        apiTokenPepper: kilocode_users.api_token_pepper,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, outcome.userId))
      .limit(1);
    const rotatedAfterClaim =
      !current ||
      current.webSessionPepper !== outcome.claimPeppers.webSessionPepper ||
      current.apiTokenPepper !== outcome.claimPeppers.apiTokenPepper;
    if (!rotatedAfterClaim) {
      pendingLink = await resolveStoredPendingLinkForUser(
        outcome.request.pending_link_secret_hash,
        outcome.userId
      );
    }
  }
  return { ...outcome, ...(pendingLink ? { pendingLink } : {}) };
}

/**
 * Atomically consume an approved request by device code.
 * Returns the appropriate status and mints a token only once per row.
 *
 * A failed mint rolls the claim back to `approved` unless the owner is no
 * longer authorized, in which case redemption is denied.
 */
export async function consumeDeviceAuthByDeviceCode(
  deviceCode: string,
  options?: { supportsRefresh?: boolean }
): Promise<{
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'consumed';
  /** The redeemed or refused row's id, when one matched; for the audit row only. */
  requestId?: string;
  token?: string;
  refreshToken?: string;
  expiresIn?: number;
  userId?: string;
  userEmail?: string;
  pendingLink?: PendingLinkResult;
}> {
  const pollSecret = derivePollSecret(deviceCode);
  let evictedSessionIds: string[] = [];

  const outcome = await redeemApprovedRequest<{
    token: string;
    refreshToken?: string;
    expiresIn?: number;
    userId: string;
    userEmail: string;
  }>({
    identity: inArray(device_auth_requests.device_code_hash, [
      hashDeviceSecret(deviceCode),
      hashPollSecret(pollSecret),
    ]),
    mint: async ({ tx, user, request, signingSecret }) => {
      if (!options?.supportsRefresh) {
        return {
          token: await generateApiToken(
            user,
            { deviceAuthRequestCode: request.code ?? pollSecret },
            { expiresIn: TOKEN_EXPIRY.thirtyDays, secret: signingSecret }
          ),
          userId: user.id,
          userEmail: user.google_user_email,
        };
      }
      const credentials = await createDeviceSessionWithCredentialsInTransaction(tx, {
        userId: user.id,
        userAgent: request.user_agent ?? undefined,
        user,
        deviceAuthRequestId: request.id,
        signingSecret,
      });
      evictedSessionIds = credentials.evictedSessionIds;
      return {
        token: credentials.token,
        refreshToken: credentials.refreshToken,
        expiresIn: credentials.expiresIn,
        userId: user.id,
        userEmail: user.google_user_email,
      };
    },
  });

  switch (outcome.outcome) {
    case 'redeemed':
      await closeEvictedSessions(outcome.userId, evictedSessionIds);
      return {
        status: 'approved',
        requestId: outcome.request.id,
        ...outcome.credentials,
        ...(outcome.pendingLink ? { pendingLink: outcome.pendingLink } : {}),
      };
    case 'denied':
      return { status: 'denied', requestId: outcome.requestId, userId: outcome.userId };
    case 'not-redeemed':
      return { status: outcome.status, requestId: outcome.requestId };
  }
}

/**
 * Poll for device authorization status and return token if approved.
 * Legacy path — matches the poll secret's digest or the raw `code` of an older row.
 * Redeems through the shared pipeline, which consumes atomically to prevent
 * double-spend. An unavailable owner denies the request instead of restoring it.
 */
export async function pollDeviceAuthRequest(code: string): Promise<{
  status: 'pending' | 'approved' | 'denied' | 'expired';
  /** The redeemed or refused row's id, when one matched; for the audit row only. */
  requestId?: string;
  token?: string;
  userId?: string;
  userEmail?: string;
  /** The client the request named, when it named one. */
  requestingClient?: RequestingClient | null;
  /** Whether the approval confirmed that exact client. */
  clientConfirmed?: boolean;
  pendingLink?: PendingLinkResult;
}> {
  const outcome = await redeemApprovedRequest<{
    token: string;
    userId: string;
    userEmail: string;
  }>({
    identity: legacyPollIdentity(code),
    consumeGuard: isNotNull(device_auth_requests.kilo_user_id),
    mint: async ({ user, signingSecret }) => {
      const token = await generateApiToken(
        user,
        { deviceAuthRequestCode: code },
        { expiresIn: TOKEN_EXPIRY.thirtyDays, secret: signingSecret }
      );
      return { token, userId: user.id, userEmail: user.google_user_email };
    },
  });

  switch (outcome.outcome) {
    case 'redeemed':
      return {
        status: 'approved',
        requestId: outcome.request.id,
        ...outcome.credentials,
        requestingClient: requestingClientOfRow(outcome.request),
        clientConfirmed: outcome.request.client_confirmed_at !== null,
        ...(outcome.pendingLink ? { pendingLink: outcome.pendingLink } : {}),
      };
    case 'denied':
      return { status: 'denied', requestId: outcome.requestId, userId: outcome.userId };
    case 'not-redeemed':
      // A consumed request is spent, so the legacy response reports it expired.
      return {
        status: outcome.status === 'consumed' ? 'expired' : outcome.status,
        requestId: outcome.requestId,
      };
  }
}

/** Rows one expired device-auth-request delete statement removes at most. */
export const DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one device-auth-request cleanup run issues at most. */
export const DEVICE_AUTH_REQUEST_CLEANUP_MAX_BATCHES = 10;

/**
 * Clean up expired device auth requests in bounded, indexed batches.
 * Should be called periodically (e.g., via cron job).
 */
export async function cleanupExpiredDeviceAuthRequests(): Promise<number> {
  const cutoff = new Date().toISOString();
  let deleted = 0;
  for (let batch = 0; batch < DEVICE_AUTH_REQUEST_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${device_auth_requests}
      WHERE id = ANY (ARRAY(
        SELECT id FROM ${device_auth_requests}
        WHERE expires_at <= ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}
