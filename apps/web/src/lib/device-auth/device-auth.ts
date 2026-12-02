import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { device_auth_requests } from '@kilocode/db/schema';
import { eq, and, gt, not, sql, type SQL } from 'drizzle-orm';
import { randomInt, randomBytes } from 'node:crypto';
import { hashOpaqueSecret } from '@/lib/auth/secret-hash';
import { requestingClientColumns, type RequestingClient } from './requesting-client';
import { hashPendingLinkSecret } from '@/lib/auth/pending-link';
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

/** @deprecated — ponytail: remove after all shipped clients migrate to userCode/deviceCode split */
export const generateDeviceCode = generateUserCode;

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

/**
 * Create a new device authorization request.
 *
 * `code` is a high-entropy poll secret kept by the requesting client, while
 * `user_code` is the short code shown to the user and typed into the approval
 * page. `device_code_hash` covers the device secret used by the newer
 * device-code flow.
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

  const pollSecret = generateDeviceSecret();
  const deviceSecret = generateDeviceSecret();
  const deviceCodeHash = hashDeviceSecret(deviceSecret);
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
            code: pollSecret,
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

/** The same rule as a query condition: the rows that are still live. */
function requestIsLiveAt(now: string): SQL {
  return gt(device_auth_requests.expires_at, now);
}

/**
 * Clean up expired device auth requests.
 * Should be called periodically (e.g., via cron job).
 */
export async function cleanupExpiredDeviceAuthRequests(): Promise<number> {
  const result = await db
    .delete(device_auth_requests)
    .where(not(requestIsLiveAt(new Date().toISOString())))
    .returning({ id: device_auth_requests.id });

  return result.length;
}
