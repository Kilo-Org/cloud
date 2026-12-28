import 'server-only';
import { createHmac } from 'node:crypto';
import { headers } from 'next/headers';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { eq, sql } from 'drizzle-orm';
import { auth_audit_logs, kilocode_users } from '@kilocode/db/schema';
import {
  ANONYMIZED_DELETED_USER_ID,
  isSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete-reasons';
import type { AuthAuditAction, AuthAuditOutcome } from '@kilocode/db/schema-types';
import {
  clientIpFromHeaders,
  routeFromHeaders,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail, normalizeEmailVariants } from '@kilocode/web-shared/lib/email-address';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { networkIdentity } from '@kilocode/worker-utils/client-geo';
import { runAfterResponse } from '@/lib/after-response';

/**
 * Durable record of a self-service authentication action, success or failure.
 *
 * Every event is emitted as an `event:"auth_action"` structured log line
 * (Axiom `vercel` dataset), which carries a keyed hash of the request's
 * normalized network rather than the raw IP the table deliberately does not
 * store. The table `auth_audit_logs` keeps only events
 * that name a subject (a user id or an email): every such success, and every
 * such failure that no rate limit or cap refused. A code lockout is stored
 * once, for the wrong code that locked the account (design section 10 item 6,
 * Q56). Any other event is the log line alone, flagged `stored:false`, so an
 * unauthenticated flood cannot grow the table.
 *
 * Neither ever holds a token, a secret, or an email address in clear. An email
 * is stored only as {@link authAuditEmailHash}, so attempts on one address
 * correlate without revealing it. Once the attempt has resolved an account,
 * the hash is of that account's `google_user_email`, never of a provider
 * identity's address or the address the person presented; only a refusal that
 * resolved no account hashes the presented address. `method` and
 * `failureReason` must be stable codes (`google`, `magic_link`,
 * `invalid_code`), never an error message; a
 * value that is not a code is replaced with `invalid_code_value` and reported.
 * `metadata` is stored verbatim: safe ids and counts only.
 *
 * Recording never throws and never holds the response: the insert and the log
 * line run after the response is sent ({@link runAfterResponse}; inline in
 * automated tests), and the insert is cancelled after
 * {@link INSERT_STATEMENT_TIMEOUT_MS}. A failed or cancelled insert is
 * reported and flagged with `persisted:false` in the log line.
 */

type AuthAuditEntryFields = {
  action: AuthAuditAction;
  /** The subject account, when known. */
  userId?: string | null;
  /** Sign-in method, provider, or channel, e.g. `google`, `passkey`, `device_auth`. */
  method?: string | null;
  /**
   * The resolved account's `google_user_email`; the presented address only for
   * a refusal that resolved no account. Hashed here, never stored or logged in
   * clear.
   */
  email?: string | null;
  metadata?: Record<string, unknown>;
};

export type AuthAuditEntry = AuthAuditEntryFields &
  ({ outcome: 'success' } | { outcome: 'failure'; failureReason: string });

/** Request attribution for the log line. */
export type AuthAuditRequest = {
  ip: string | null;
  route: string | null;
};

export type AuthActionEvent = {
  event: 'auth_action';
  action: AuthAuditAction;
  outcome: AuthAuditOutcome;
  userId: string | null;
  method: string | null;
  failureReason: string | null;
  auditLogId: string | null;
  /** Whether the event belongs in the table; false for a failure the line alone records. */
  stored: boolean;
  /** Whether the row was written; false when it is not stored or the insert failed. */
  persisted: boolean;
  ipHash: string | null;
  route: string | null;
};

export type AuthActionSink = (event: AuthActionEvent) => void;

const defaultSink: AuthActionSink = event => logExceptInTest(JSON.stringify(event));

let currentSink: AuthActionSink = defaultSink;

/** Test-only seam; pass `null` to restore the production sink. */
export function setAuthActionSinkForTest(sink: AuthActionSink | null): void {
  currentSink = sink ?? defaultSink;
}

/** Attribution for a route handler, with the same IP derivation as the admin log line. */
export function authAuditRequestFromHeaders(
  headersList: Headers,
  route?: string
): AuthAuditRequest {
  return {
    ip: clientIpFromHeaders(headersList),
    route: route ?? routeFromHeaders(headersList),
  };
}

/** Attribution for a tRPC procedure, from the fields `createTRPCContext` and `baseProcedure` set. */
export function authAuditRequestFromTrpc(ctx: {
  ip?: string | null;
  trpcPath?: string;
}): AuthAuditRequest {
  return { ip: ctx.ip ?? null, route: ctx.trpcPath ?? null };
}

/**
 * Attribution for code that runs in a request but has no headers in hand,
 * such as a NextAuth callback. Outside a request scope it attributes nothing.
 */
export async function authAuditRequestFromCurrentRequest(): Promise<AuthAuditRequest> {
  try {
    return authAuditRequestFromHeaders(await headers());
  } catch {
    return { ip: null, route: null };
  }
}

const EMAIL_HASH_DOMAIN = 'auth-audit-email:v1:';
const IP_HASH_DOMAIN = 'auth-audit-ip:v1:';

let reportedMissingHashKey = false;

async function readAuditHashSecret(): Promise<string | null> {
  const secret = await readNextAuthSecret().catch(() => '');
  if (!secret) {
    if (!reportedMissingHashKey) {
      reportedMissingHashKey = true;
      captureException(new Error('auth audit email hash key NEXTAUTH_SECRET is empty'), {
        tags: { operation: 'auth_audit_email_hash_key' },
      });
    }
    return null;
  }
  return secret;
}

function keyedHash(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function networkHash(secret: string, network: string): string {
  return keyedHash(secret, `${IP_HASH_DOMAIN}${network}`);
}

/**
 * Keyed hash of the normalized address (HMAC-SHA256 under NEXTAUTH_SECRET,
 * base64url). The key defeats dictionary reversal of the stored hash; the
 * domain prefix keeps it distinct from other hashes under the same key.
 *
 * Null when the signer is unavailable: an unkeyed hash of an address can be
 * reversed by hashing candidate addresses, so none is made. The
 * misconfiguration is reported once per process.
 */
export async function authAuditEmailHash(email: string): Promise<string | null> {
  const secret = await readAuditHashSecret();
  return secret === null ? null : keyedHash(secret, `${EMAIL_HASH_DOMAIN}${normalizeEmail(email)}`);
}

/**
 * Keyed hashes of every normalized spelling the address may hold, including the legacy
 * domain-preserving form written before email-domain canonicalization. Used when matching stored
 * audit rows so a row written under either spelling is found.
 */
export async function authAuditEmailHashes(email: string): Promise<string[]> {
  const secret = await readAuditHashSecret();
  if (secret === null) return [];
  return normalizeEmailVariants(email)
    .map(normalized => {
      try {
        return keyedHash(secret, `${EMAIL_HASH_DOMAIN}${normalized}`);
      } catch (error) {
        captureException(error, { tags: { operation: 'auth_audit_email_hash' } });
        return null;
      }
    })
    .filter((hash): hash is string => hash !== null);
}

/**
 * Keyed hash of the client's normalized network (`/24` for IPv4, `/48` for
 * IPv6, IPv4-mapped IPv6 as IPv4 `/24`), domain-separated from the email hash.
 * Null for a missing/malformed address or when the signer is unavailable; a
 * raw address or an unkeyed digest is never emitted.
 */
export async function authAuditIpHash(ip: string | null): Promise<string | null> {
  const network = networkIdentity(ip);
  if (network === null) return null;
  const secret = await readAuditHashSecret();
  return secret === null ? null : networkHash(secret, network);
}

const AuditCode = z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,63}$/);

const INVALID_CODE = 'invalid_code_value';

function auditCode(value: string | null | undefined, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (AuditCode.safeParse(value).success) return value;
  // The value itself is not reported: a rejected value may be a message
  // carrying user data.
  captureException(new Error(`auth audit ${field} is not a stable code`), {
    tags: { operation: 'auth_audit_code' },
  });
  return INVALID_CODE;
}

/**
 * A refusal code in audit form: lower case with `_` for `-`, so the
 * `SIGNUP-STEP-UP` redirect code and the `INVALID_TOKEN` response code read
 * as `signup_step_up` and `invalid_token`. Null when the value is not a code,
 * such as a sentence meant for a person.
 */
export function authAuditCode(value: string): string | null {
  const code = value.trim().toLowerCase().replaceAll('-', '_');
  return AuditCode.safeParse(code).success ? code : null;
}

/**
 * The failure code of a thrown error. A tRPC refusal names its client-facing
 * code as its `UpstreamApiError` cause or, for a few refusals, as a message
 * that is itself a code (`PASSKEY_MANAGEMENT_REQUIRED`); any other tRPC error
 * records its tRPC code. Every other error is `internal_error`.
 */
export function authAuditErrorCode(error: unknown): string {
  if (!(error instanceof TRPCError)) return 'internal_error';
  if (error.cause instanceof UpstreamApiError) {
    const upstream = authAuditCode(error.cause.upstreamCode);
    if (upstream) return upstream;
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(error.message)) return error.message.toLowerCase();
  return error.code.toLowerCase();
}

/** The `error` code a refused JSON response carries, else `http_<status>`. */
async function responseFailureCode(response: Response): Promise<string> {
  try {
    const body: unknown = await response.clone().json();
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
      const code = authAuditCode(body.error);
      if (code) return code;
    }
  } catch {
    // A response without a JSON body names no code.
  }
  return `http_${response.status}`;
}

function subjectEmailHash(secret: string | null, email: string | null | undefined): string | null {
  if (secret === null || !email) return null;
  try {
    return keyedHash(secret, `${EMAIL_HASH_DOMAIN}${normalizeEmail(email)}`);
  } catch (error) {
    captureException(error, { tags: { operation: 'auth_audit_email_hash' } });
    return null;
  }
}

/**
 * One auth attempt that {@link auditAuthRoute} or {@link auditAuthProcedure}
 * records when it ends. The handler fills in the subject as it learns it.
 */
export type AuthAuditAttempt = AuthAuditEntryFields & {
  /**
   * The attempt failed with this code, whatever the response or error says.
   * Set it where the response carries no code, or where the attempt failed
   * although the caller is answered as if it succeeded.
   */
  failureReason?: string;
  /**
   * The outcome is not a success this wrapper records: a pending poll, or a
   * success another writer records (`recordSignInMethodChange`).
   */
  skipSuccessRow?: boolean;
  /**
   * This refusal is the wrong code that locked the account. It is stored
   * although the caller is answered with a 429; every later refusal while the
   * lock lasts is a 429 like any other, so the log line alone records it.
   */
  lockout?: boolean;
};

function attemptFields(attempt: AuthAuditAttempt): AuthAuditEntryFields {
  return {
    action: attempt.action,
    userId: attempt.userId,
    method: attempt.method,
    email: attempt.email,
    metadata: attempt.metadata,
  };
}

async function recordAttemptOutcome(
  request: AuthAuditRequest,
  attempt: AuthAuditAttempt,
  failureReason: string | null,
  rateLimited = false
): Promise<void> {
  if (failureReason !== null) {
    await writeAuthEvent(
      request,
      { ...attemptFields(attempt), outcome: 'failure', failureReason },
      rateLimited
    );
  } else if (!attempt.skipSuccessRow) {
    await writeAuthEvent(request, { ...attemptFields(attempt), outcome: 'success' }, false);
  }
}

/**
 * Lockout refusals by too many wrong codes, in audit form: `email_code_locked`
 * is the passkey enrollment code (`passkey/register`),
 * `sign_in_method_code_locked` the sign-in method change code
 * (`pending-link/complete`, the device-auth `pendingLinkCodeLocked` refusal of
 * `device-auth/tokens`, and the link and unlink procedures). A route answers
 * each with a 429. Only the attempt that locked the account is stored (it sets
 * {@link AuthAuditAttempt.lockout}); a refusal while the account stays locked
 * is the log line only, so the table holds one lockout row per lock window
 * however often the locked code is tried.
 */
const LOCKOUT_FAILURE_CODES: Record<string, true> = {
  email_code_locked: true,
  sign_in_method_code_locked: true,
};

const lockoutErrors = new WeakSet<object>();

/**
 * Marks a thrown refusal as the wrong code that locked the account, for a
 * caller that refuses by throwing: {@link auditAuthProcedure} stores it, and a
 * route that turns it into a response sets {@link AuthAuditAttempt.lockout}
 * from {@link isAuthAuditLockout}. Returns the error, to be thrown.
 */
export function markAuthAuditLockout<E extends Error>(error: E): E {
  lockoutErrors.add(error);
  return error;
}

export function isAuthAuditLockout(error: unknown): boolean {
  return error instanceof Error && lockoutErrors.has(error);
}

/**
 * Whether a refusal was answered by a limit, so the log line alone records it:
 * a 429 or `TOO_MANY_REQUESTS` whatever its code, or a lockout code, unless the
 * refusal is the one that locked the account.
 */
function refusedByLimit(
  lockout: boolean,
  failureReason: string | null,
  limitAnswered: boolean
): boolean {
  if (lockout) return false;
  return limitAnswered || (failureReason !== null && LOCKOUT_FAILURE_CODES[failureReason] === true);
}

/**
 * Runs a route handler as one auth attempt. A response below 400 is a success;
 * a refused response records the code in its `error` field, or `http_<status>`
 * when it carries none. A 429 is a rate-limit refusal whatever its code, so it
 * is the log line only, except the wrong code that locked the account
 * ({@link AuthAuditAttempt.lockout}). A throw records `internal_error` and
 * rethrows.
 */
export async function auditAuthRoute(
  request: AuthAuditRequest,
  attempt: AuthAuditAttempt,
  run: () => Promise<Response>
): Promise<Response> {
  let response: Response;
  try {
    response = await run();
  } catch (error) {
    await recordAttemptOutcome(request, attempt, attempt.failureReason ?? 'internal_error');
    throw error;
  }
  const failureReason =
    attempt.failureReason ?? (response.status >= 400 ? await responseFailureCode(response) : null);
  const rateLimited = refusedByLimit(
    attempt.lockout === true,
    failureReason,
    response.status === 429
  );
  await recordAttemptOutcome(request, attempt, failureReason, rateLimited);
  return response;
}

/**
 * Runs a tRPC resolver body as one auth attempt. A throw records
 * {@link authAuditErrorCode} of the error and rethrows it unchanged; a
 * `TOO_MANY_REQUESTS` refusal is the log line only, as a 429 is for a route.
 */
export async function auditAuthProcedure<T>(
  ctx: { ip?: string | null; trpcPath?: string },
  attempt: AuthAuditAttempt,
  run: () => Promise<T>
): Promise<T> {
  const request = authAuditRequestFromTrpc(ctx);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    const failureReason = attempt.failureReason ?? authAuditErrorCode(error);
    const rateLimited = refusedByLimit(
      attempt.lockout === true || isAuthAuditLockout(error),
      failureReason,
      error instanceof TRPCError && error.code === 'TOO_MANY_REQUESTS'
    );
    await recordAttemptOutcome(request, attempt, failureReason, rateLimited);
    throw error;
  }
  await recordAttemptOutcome(request, attempt, attempt.failureReason ?? null);
  return result;
}

/**
 * Refusals by a rate limit or cap, in audit form. Each is one more request
 * than a limit allows, so a row per refusal would let a flood fill the table.
 * `rate_limited` covers the firewall rules and the device-auth pending cap;
 * `http_429` is a 429 that names no code.
 */
const RATE_LIMIT_FAILURE_CODES: Record<string, true> = {
  rate_limited: true,
  signup_rate_limited: true,
  too_many_attempts: true,
  too_many_challenges: true,
  too_many_codes: true,
  too_many_requests: true,
  email_code_cooldown: true,
  email_code_hourly_limit: true,
  http_429: true,
};

/**
 * Whether an entry belongs in the table: an event that names a subject, and
 * for a failure, one no limit refused. An event with no subject, such as a
 * device pairing created or cancelled by the device before anyone approved it,
 * names nothing to attribute it to. `rateLimited` marks a refusal a limit
 * answered whatever its code, such as a 429 response.
 */
function isStoredEntry(
  entry: AuthAuditEntry,
  failureReason: string | null,
  rateLimited: boolean
): boolean {
  if (!entry.userId && !entry.email) return false;
  if (entry.outcome === 'success') return true;
  if (rateLimited) return false;
  return failureReason === null || RATE_LIMIT_FAILURE_CODES[failureReason] !== true;
}

export async function recordAuthEvent(
  request: AuthAuditRequest,
  entry: AuthAuditEntry
): Promise<void> {
  await writeAuthEvent(request, entry, false);
}

// A blocked or slow audit table holds a pooled connection for at most this
// long per event, never until the platform's request deadline.
const INSERT_STATEMENT_TIMEOUT_MS = 3_000;

type StoredAuthAuditRow = {
  id: string | null;
  /** The subject the row names: the request's id, or the anonymized one. */
  userId: string | null;
};

/**
 * Inserts one audit row, resolving the subject under the account row's lock.
 * Account deletion holds `FOR UPDATE` on `kilocode_users` for its whole
 * anonymization and rewrites the account's audit rows to {@link ANONYMIZED_DELETED_USER_ID}.
 * `FOR SHARE` here waits for that transaction; the reread then sees the
 * soft-delete marker, and the row keeps only the anonymized subject, with no
 * original id and no email hash to re-identify it.
 */
async function insertAuthAuditRow(
  values: typeof auth_audit_logs.$inferInsert
): Promise<StoredAuthAuditRow> {
  return db.transaction(async tx => {
    // PostgreSQL rejects a parameterized SET; the value is a constant.
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${INSERT_STATEMENT_TIMEOUT_MS}'`));
    const requestedUserId = values.user_id ?? null;
    let userId = requestedUserId;
    if (requestedUserId !== null) {
      const [subject] = await tx
        .select({ blockedReason: kilocode_users.blocked_reason })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, requestedUserId))
        .for('share')
        .limit(1);
      if (subject && isSoftDeletedBlockedReason(subject.blockedReason)) {
        userId = ANONYMIZED_DELETED_USER_ID;
      }
    }
    const anonymized = userId !== requestedUserId;
    const [row] = await tx
      .insert(auth_audit_logs)
      .values({
        ...values,
        user_id: userId,
        ...(anonymized ? { subject_email_hash: null } : {}),
      })
      .returning({ id: auth_audit_logs.id });
    return { id: row?.id ?? null, userId };
  });
}

async function writeAuthEvent(
  request: AuthAuditRequest,
  entry: AuthAuditEntry,
  rateLimited: boolean
): Promise<void> {
  const requestedUserId = entry.userId ?? null;
  let userId = requestedUserId;
  const method = auditCode(entry.method, 'method');
  const failureReason =
    entry.outcome === 'failure' ? auditCode(entry.failureReason, 'failureReason') : null;
  const stored = isStoredEntry(entry, failureReason, rateLimited);
  // Snapshot the entry before the callback runs so caller mutations after
  // return cannot alter the deferred audit record.
  const action = entry.action;
  const outcome = entry.outcome;
  const email = entry.email;
  const metadata = entry.metadata ?? null;
  const ip = request.ip;
  const route = request.route;

  await runAfterResponse(async () => {
    const network = networkIdentity(ip);
    // Read the signing key once per event, and only when a hash needs it: both
    // the email and the network hash derive from it.
    const secret = email || network !== null ? await readAuditHashSecret() : null;
    const ipHash = secret === null || network === null ? null : networkHash(secret, network);
    let auditLogId: string | null = null;
    if (stored) {
      try {
        const inserted = await insertAuthAuditRow({
          action,
          outcome,
          user_id: requestedUserId,
          method,
          failure_reason: failureReason,
          subject_email_hash: subjectEmailHash(secret, email),
          metadata,
        });
        auditLogId = inserted.id;
        // The insert may have anonymized the subject after account deletion.
        userId = inserted.userId;
      } catch (error) {
        captureException(error, {
          tags: { operation: 'auth_audit_insert' },
          extra: { action },
        });
        // The insert never established the account's post-deletion state (a
        // deletion may hold the subject row past the audit deadline), and an
        // unlocked reread can still see the old committed row. The log line
        // names no subject rather than risk a deleting account's id.
        userId = null;
      }
    }

    try {
      currentSink({
        event: 'auth_action',
        action,
        outcome,
        userId,
        method,
        failureReason,
        auditLogId,
        stored,
        persisted: auditLogId !== null,
        ipHash,
        route,
      });
    } catch (error) {
      captureException(error, { tags: { operation: 'auth_action_log' } });
    }
  });
}
