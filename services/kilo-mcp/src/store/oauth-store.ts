import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle/migrations';
import {
  mcpAdminAuthenticators,
  mcpProtectedRequests,
  oauthRefreshTokenHistory,
  type RefreshTokenRole,
} from '../db/sqlite-schema';
import { parseRefreshToken } from '../oauth/refresh-reuse';
import type {
  RefreshReuseStore,
  RefreshTokenParts,
  VerifiedRefreshToken,
} from '../oauth/refresh-reuse';
import { verifyTotp } from '../otp/totp';
import type { TotpVerification } from '../otp/totp';
import { shouldReplaceAlarm } from '../../../../packages/worker-utils/src/durable-object-alarm';
import type { OtpSubmitOutcome, ProtectedRequestKind, ProtectedRequestsApi } from '../types';

/**
 * KiloMcpOAuthStore — the hand-rolled OAuth state the library does not own:
 * refresh-token history that expires through the alarm, the admin
 * authenticators, and the OTP-gated protected requests (o2).
 * UTS owns authorization.
 *
 * Volume is auth traffic only, not MCP tool calls.
 *
 * Every write carries `nowIso` from the caller so expiry semantics are
 * deterministic under test; the DO never reads the clock for authorization
 * decisions. Rows are structured-clone-safe plain objects.
 *
 * The store never logs a code, a secret, a payload or an identity.
 */

/** Fixed instance name for the single global registry. */
const STORE_INSTANCE_NAME = 'kilo-mcp-oauth';

/** One-time Durable Object storage marker for the refresh-token role backfill. */
const REFRESH_TOKEN_ROLE_BACKFILL_KEY = 'refresh_token_role_backfilled';

/** Durable Object storage key holding the refresh-token issuance HMAC key. */
const REFRESH_TOKEN_MAC_KEY = 'refresh_token_mac_key';

/** Version separator between a wrapped refresh token and its outer HMAC tag. */
const REFRESH_TOKEN_SIGNATURE_SEPARATOR = '.v1.';

/** Raw HMAC-SHA256/AES-GCM key, nonce and tag sizes in bytes. */
const REFRESH_TOKEN_MAC_BYTES = 32;
const REFRESH_TOKEN_SIGNATURE_BYTES = 32;
const REFRESH_TOKEN_NONCE_BYTES = 12;
const REFRESH_TOKEN_AEAD_TAG_BYTES = 16;

const REFRESH_TOKEN_ENCODER = new TextEncoder();
const REFRESH_TOKEN_DECODER = new TextDecoder();

/**
 * Early interval for a housekeeping run that hit an error. When a run finds no
 * row left, it clears the alarm; the next write arms it for that row's expiry,
 * so an idle store never wakes on a timer.
 */
const PURGE_RETRY_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Most expired rows deleted from each purgeable table per alarm turn. Kept
 * well below Cloudflare DO SQLite's 100 bound-parameter limit and small enough
 * that one housekeeping batch cannot stall concurrent OAuth and OTP RPCs on
 * this single global Durable Object.
 */
const PURGE_BATCH_SIZE = 64;

/** Short delay before the next alarm when a purge batch left expired rows behind. */
const PURGE_CONTINUATION_DELAY_MS = 1000;

/**
 * Newest refresh-token hashes kept per grant. The provider accepts the current
 * and the immediately previous refresh token, so those two rows are always
 * kept; eight rotations is the margin that retains them plus a bounded number
 * of older hashes for the whole session. Without the bound a month of rotations
 * per client would grow this single global DO forever.
 */
const REFRESH_HISTORY_KEEP_PER_GRANT = 8;

/** How long a protected request stays actionable after `call_protected` (o2). */
export const PROTECTED_REQUEST_TTL_SECONDS = 300;

/** Wrong OTP submissions one protected request accepts before it is invalidated (o2). */
export const MAX_OTP_ATTEMPTS = 5;

/**
 * Wrong OTP submissions one authenticator accepts across requests before the
 * gate locks (o2). The per-request cap alone is bypassable: `call_protected`
 * mints a fresh row with `attempts = 0` on demand, so a holder of an opted-in
 * grant could keep guessing. This count lives on the authenticator, so a new
 * request cannot reset it.
 */
export const MAX_OTP_FAILURES = 10;

/** How long an authenticator refuses submissions after `MAX_OTP_FAILURES` (o2). */
export const OTP_LOCKOUT_SECONDS = 15 * 60;

/** ISO timestamp `seconds` after `nowIso`, computed without reading the clock. */
function plusSeconds(nowIso: string, seconds: number): string {
  return new Date(Date.parse(nowIso) + seconds * 1000).toISOString();
}

/** Legacy fallback when a row predates the role column or an older writer set it. */
function legacyRefreshTokenRole(current: boolean, previous: boolean): RefreshTokenRole {
  if (current) return 'current';
  if (previous) return 'previous';
  return 'superseded';
}

/**
 * Resolve the effective role against the dual-written legacy flags. A pre-role
 * writer (rolling deploy or rollback) updates `current`/`previous` without
 * touching `role`, so non-contradictory flags are fresher than a non-null
 * `role` column. Both flags set is contradictory and only exists on legacy
 * rows; there the stored role, or legacy precedence, decides.
 */
function resolveRefreshTokenRole(
  current: boolean,
  previous: boolean,
  role: RefreshTokenRole | null
): RefreshTokenRole {
  if (current && previous) return role ?? 'current';
  return legacyRefreshTokenRole(current, previous);
}

/** Canonical unpadded base64url encoding using Web APIs available in the DO runtime. */
function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

/** Decodes canonical unpadded base64url; rejects padding, invalid characters and trailing bits. */
function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (text.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(text) || text.length % 4 === 1) return null;
  const padding = '='.repeat((4 - (text.length % 4)) % 4);
  const padded = `${text.replace(/-/g, '+').replace(/_/g, '/')}${padding}`;
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return encodeBase64Url(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

export class KiloMcpOAuthStore
  extends DurableObject<Env>
  implements RefreshReuseStore, ProtectedRequestsApi
{
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Reads only: these select rows against caller-supplied identities and
    // write nothing (not even the clock), so a duplicate delivery after a lost
    // acknowledgement answers the same state instead of repeating an effect.
    // Every write stays unmarked, including `forgetRefreshTokens`: its keyed
    // delete is replay-safe for one grant, but the mark belongs to reads.
    retryable(this.prototype.peekProtectedRequest, this.prototype.getRefreshToken);
  }
  /* oxlint-enable typescript/unbound-method */

  private readonly db: DrizzleSqliteDODatabase;
  private readonly ready: Promise<unknown>;
  private refreshTokenMacKey: CryptoKey | null = null;
  private refreshTokenAesKey: CryptoKey | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      await this.backfillRefreshTokenRoles(ctx);
      const next = this.earliestExpiryMs();
      if (next !== null && shouldReplaceAlarm(await ctx.storage.getAlarm(), next)) {
        await ctx.storage.setAlarm(next);
      }
      await this.loadRefreshTokenMacKey(ctx);
    });
  }

  /** Loads or creates the DO-persisted HMAC key used to tag issued refresh tokens. */
  private async loadRefreshTokenMacKey(ctx: DurableObjectState): Promise<void> {
    const stored = await ctx.storage.get<string>(REFRESH_TOKEN_MAC_KEY);
    let bytes = typeof stored === 'string' ? decodeBase64Url(stored) : null;
    if (bytes === null || bytes.length !== REFRESH_TOKEN_MAC_BYTES) {
      bytes = crypto.getRandomValues(new Uint8Array(REFRESH_TOKEN_MAC_BYTES));
      await ctx.storage.put(REFRESH_TOKEN_MAC_KEY, encodeBase64Url(bytes));
    }
    this.refreshTokenMacKey = await crypto.subtle.importKey(
      'raw',
      bytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
    const envelopeKey = await crypto.subtle.sign(
      'HMAC',
      this.refreshTokenMacKey,
      REFRESH_TOKEN_ENCODER.encode('refresh token envelope key v1')
    );
    this.refreshTokenAesKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(envelopeKey),
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt']
    );
  }

  private async getRefreshTokenMacKey(): Promise<CryptoKey> {
    await this.ready;
    if (this.refreshTokenMacKey === null) {
      throw new Error('refresh-token MAC key is not initialized');
    }
    return this.refreshTokenMacKey;
  }

  private async getRefreshTokenAesKey(): Promise<CryptoKey> {
    await this.ready;
    if (this.refreshTokenAesKey === null) {
      throw new Error('refresh-token encryption key is not initialized');
    }
    return this.refreshTokenAesKey;
  }

  /**
   * Populate canonical `role` on legacy rows whose column is still null after
   * the additive 0016 migration. A storage flag makes this a one-time pass, so
   * cold starts do not rescan the history table as it grows. Rows a pre-role
   * writer inserts during a rolling deploy or rollback are still read
   * correctly because `resolveRefreshTokenRole` reconciles the legacy flags.
   */
  private async backfillRefreshTokenRoles(ctx: DurableObjectState): Promise<void> {
    if (await ctx.storage.get<boolean>(REFRESH_TOKEN_ROLE_BACKFILL_KEY)) return;
    this.db
      .update(oauthRefreshTokenHistory)
      .set({
        role: sql<RefreshTokenRole>`CASE WHEN ${oauthRefreshTokenHistory.current} = 1 THEN 'current' WHEN ${oauthRefreshTokenHistory.previous} = 1 THEN 'previous' ELSE 'superseded' END`,
      })
      .where(isNull(oauthRefreshTokenHistory.role))
      .run();
    await ctx.storage.put(REFRESH_TOKEN_ROLE_BACKFILL_KEY, true);
  }

  /**
   * Delete one bounded batch of expired rows from each purgeable table; called
   * by the alarm. Returns true when a table hit the batch cap and may still
   * hold expired rows, so the alarm can continue promptly instead of waiting
   * for the retry interval.
   */
  private purgeExpired(nowIso: string): boolean {
    const expiredHistory = this.db
      .select({ token_hash: oauthRefreshTokenHistory.token_hash })
      .from(oauthRefreshTokenHistory)
      .where(lt(oauthRefreshTokenHistory.expires_at, nowIso))
      .orderBy(oauthRefreshTokenHistory.expires_at)
      .limit(PURGE_BATCH_SIZE)
      .all();
    if (expiredHistory.length > 0) {
      this.db
        .delete(oauthRefreshTokenHistory)
        .where(
          inArray(
            oauthRefreshTokenHistory.token_hash,
            expiredHistory.map(row => row.token_hash)
          )
        )
        .run();
    }
    // A protected request's payload goes away with its row; nothing else
    // retains it. Authenticator rows are long-lived and never purged: the
    // recorded single-use step must outlive the requests it guarded.
    const expiredRequests = this.db
      .select({ id: mcpProtectedRequests.id })
      .from(mcpProtectedRequests)
      .where(lt(mcpProtectedRequests.expires_at, nowIso))
      .orderBy(mcpProtectedRequests.expires_at)
      .limit(PURGE_BATCH_SIZE)
      .all();
    if (expiredRequests.length > 0) {
      this.db
        .delete(mcpProtectedRequests)
        .where(
          inArray(
            mcpProtectedRequests.id,
            expiredRequests.map(row => row.id)
          )
        )
        .run();
    }
    return (
      expiredHistory.length === PURGE_BATCH_SIZE || expiredRequests.length === PURGE_BATCH_SIZE
    );
  }

  async createProtectedRequest(input: {
    sessionId: string;
    kiloUserId: string;
    clientId: string;
    path: string;
    kind: ProtectedRequestKind;
    inputJson: string | null;
    nowIso: string;
  }): Promise<{ id: string; expiresAt: string }> {
    const id = crypto.randomUUID();
    const expiresAt = plusSeconds(input.nowIso, PROTECTED_REQUEST_TTL_SECONDS);
    this.db
      .insert(mcpProtectedRequests)
      .values({
        id,
        session_id: input.sessionId,
        kilo_user_id: input.kiloUserId,
        client_id: input.clientId,
        path: input.path,
        kind: input.kind,
        input_json: input.inputJson,
        status: 'pending',
        attempts: 0,
        created_at: input.nowIso,
        expires_at: expiresAt,
      })
      .run();
    await this.armForExpiry(expiresAt);
    return { id, expiresAt };
  }

  async peekProtectedRequest(
    id: string,
    sessionId: string,
    nowIso: string
  ): Promise<
    | { status: 'pending' }
    | { status: 'expired' }
    | { status: 'invalidated' }
    | { status: 'gone' }
    | { status: 'locked'; retryAfterSeconds: number }
  > {
    const row = this.db
      .select()
      .from(mcpProtectedRequests)
      .where(and(eq(mcpProtectedRequests.id, id), eq(mcpProtectedRequests.session_id, sessionId)))
      .get();
    // An unknown id, another session's id and an already-used row answer the
    // uniform `gone`. The owning connection already holds the id, so telling it
    // why its own request is no longer submittable discloses nothing new.
    if (!row || row.status === 'used') {
      return { status: 'gone' };
    }
    // Same order as `claimProtectedRequest`, so a peek and a claim agree on a
    // row that is both cancelled and past its TTL.
    if (row.status === 'invalidated') {
      return { status: 'invalidated' };
    }
    if (row.expires_at <= nowIso) {
      return { status: 'expired' };
    }
    // The account-wide wrong-code lock follows the owner, not the row, so a
    // fresh request cannot sidestep it. Reporting it here lets the handler
    // refuse before it spends an upstream admin re-check on a locked account;
    // `claimProtectedRequest` checks it again for the peek/claim race.
    const lock = this.authenticatorLockState(row.kilo_user_id, nowIso);
    if (lock.locked) {
      return { status: 'locked', retryAfterSeconds: lock.retryAfterSeconds };
    }
    return { status: 'pending' };
  }

  async cancelProtectedRequest(id: string, sessionId: string): Promise<void> {
    // Delete the pending row rather than reusing status='invalidated' (which is
    // reserved for exhausted wrong-OTP attempts) so any later replay reports
    // "no longer pending" instead of falsely blaming incorrect OTP codes.
    this.db
      .delete(mcpProtectedRequests)
      .where(
        and(
          eq(mcpProtectedRequests.id, id),
          eq(mcpProtectedRequests.session_id, sessionId),
          eq(mcpProtectedRequests.status, 'pending')
        )
      )
      .run();
  }

  async verifyOtpAndClaim(input: {
    id: string;
    sessionId: string;
    kiloUserId: string;
    code: string;
    nowIso: string;
  }): Promise<OtpSubmitOutcome> {
    // `verifyTotp` is async (WebCrypto) and `transactionSync` cannot await, so
    // the HMAC comparison is computed first. The secret is immutable once
    // enrolled and no method here changes it, so this is the same verification
    // the transaction would perform; every row read and every state change
    // (including the attempt count and the single-use step) still happens
    // inside the transaction.
    // Only a verified row is usable (`verified_at` is the schema's invariant):
    // an authenticator that never proved possession is treated as none at all,
    // so a half-finished enrollment can never approve an execution.
    const authenticator = this.db
      .select({ secret: mcpAdminAuthenticators.secret })
      .from(mcpAdminAuthenticators)
      .where(
        and(
          eq(mcpAdminAuthenticators.kilo_user_id, input.kiloUserId),
          isNotNull(mcpAdminAuthenticators.verified_at)
        )
      )
      .get();
    const verification = authenticator
      ? await verifyTotp(authenticator.secret, input.code, Date.parse(input.nowIso))
      : null;
    return this.ctx.storage.transactionSync(() => this.claimProtectedRequest(input, verification));
  }

  /**
   * The synchronous body of `verifyOtpAndClaim`: resolve the caller's row, apply
   * the attempt accounting and claim the request exactly once. Runs inside one
   * storage transaction, so two submissions can never both claim a row.
   */
  private claimProtectedRequest(
    input: { id: string; sessionId: string; kiloUserId: string; nowIso: string },
    verification: TotpVerification | null
  ): OtpSubmitOutcome {
    const row = this.db
      .select()
      .from(mcpProtectedRequests)
      .where(
        and(
          eq(mcpProtectedRequests.id, input.id),
          eq(mcpProtectedRequests.session_id, input.sessionId)
        )
      )
      .get();
    // An unknown id, another session's id, another admin's id and an
    // already-used row share one uniform refusal that names no path, kind,
    // client or owner: enumerating ids learns nothing.
    if (!row || row.status === 'used' || row.kilo_user_id !== input.kiloUserId) {
      return { status: 'not_pending' };
    }
    // Only the owner reaches the informative answers below; they already hold
    // the id and the row, so nothing new is disclosed.
    if (row.status === 'invalidated') {
      return { status: 'invalidated' };
    }
    if (row.expires_at <= input.nowIso) {
      return { status: 'expired' };
    }
    if (!verification) {
      return { status: 'no_authenticator' };
    }
    // The account-wide wrong-code limiter. `call_protected` can mint fresh
    // requests without bound, so the per-request `attempts` cap alone would let
    // a holder of an opted-in grant keep guessing; this count is on the
    // authenticator and survives a new request. A live lock refuses even a
    // correct code, and an expired lock starts a fresh window.
    const lock = this.authenticatorLockState(input.kiloUserId, input.nowIso);
    if (lock.locked) {
      return { status: 'locked', retryAfterSeconds: lock.retryAfterSeconds };
    }
    // A code from the recorded step or an earlier one is a replay of an
    // already-accepted execution code and must never run a second call.
    if (verification.ok) {
      const lastUsedStep = this.lastUsedStep(input.kiloUserId);
      if (lastUsedStep !== null && verification.step <= lastUsedStep) {
        return { status: 'reused_code' };
      }
    }
    if (!verification.ok) {
      const attempts = row.attempts + 1;
      const invalidated = attempts >= MAX_OTP_ATTEMPTS;
      const failures = lock.failures + 1;
      const lockedOut = failures >= MAX_OTP_FAILURES;
      this.db
        .update(mcpProtectedRequests)
        .set({ attempts, status: invalidated ? 'invalidated' : row.status })
        .where(eq(mcpProtectedRequests.id, row.id))
        .run();
      this.db
        .update(mcpAdminAuthenticators)
        .set({
          failed_attempts: failures,
          locked_until: lockedOut ? plusSeconds(input.nowIso, OTP_LOCKOUT_SECONDS) : null,
          updated_at: input.nowIso,
        })
        .where(eq(mcpAdminAuthenticators.kilo_user_id, input.kiloUserId))
        .run();
      if (lockedOut) {
        return { status: 'locked', retryAfterSeconds: OTP_LOCKOUT_SECONDS };
      }
      return {
        status: 'bad_code',
        // The tighter of the per-request and per-account budgets, so the count
        // the caller sees is never larger than the one that will refuse it.
        attemptsRemaining: Math.max(
          0,
          Math.min(MAX_OTP_ATTEMPTS - attempts, MAX_OTP_FAILURES - failures)
        ),
      };
    }
    // A verified code clears the account-wide failure count: the admin proved
    // possession, so earlier mistypes must not count toward a future lockout.
    this.db
      .update(mcpAdminAuthenticators)
      .set({
        last_used_step: verification.step,
        failed_attempts: 0,
        locked_until: null,
        updated_at: input.nowIso,
      })
      .where(eq(mcpAdminAuthenticators.kilo_user_id, input.kiloUserId))
      .run();
    const claimed = this.db
      .update(mcpProtectedRequests)
      .set({ status: 'used' })
      .where(and(eq(mcpProtectedRequests.id, row.id), eq(mcpProtectedRequests.status, 'pending')))
      .returning({ id: mcpProtectedRequests.id })
      .get();
    if (!claimed) {
      return { status: 'not_pending' };
    }
    return { status: 'ok', path: row.path, inputJson: row.input_json };
  }

  /** The admin's recorded single-use step, or null when none has been accepted. */
  private lastUsedStep(kiloUserId: string): number | null {
    return (
      this.db
        .select({ last_used_step: mcpAdminAuthenticators.last_used_step })
        .from(mcpAdminAuthenticators)
        .where(eq(mcpAdminAuthenticators.kilo_user_id, kiloUserId))
        .get()?.last_used_step ?? null
    );
  }

  /**
   * The authenticator's account-wide wrong-code state at `nowIso`. A
   * `locked_until` still in the future locks the gate; an expired one starts a
   * fresh window with no carried-over failures, so waiting out the lockout is
   * not punished with an immediate re-lock on the next mistype.
   */
  private authenticatorLockState(
    kiloUserId: string,
    nowIso: string
  ): { locked: false; failures: number } | { locked: true; retryAfterSeconds: number } {
    const row = this.db
      .select({
        failed_attempts: mcpAdminAuthenticators.failed_attempts,
        locked_until: mcpAdminAuthenticators.locked_until,
      })
      .from(mcpAdminAuthenticators)
      .where(eq(mcpAdminAuthenticators.kilo_user_id, kiloUserId))
      .get();
    if (row?.locked_until) {
      const remainingMs = Date.parse(row.locked_until) - Date.parse(nowIso);
      if (remainingMs > 0) {
        return { locked: true, retryAfterSeconds: Math.ceil(remainingMs / 1000) };
      }
      return { locked: false, failures: 0 };
    }
    return { locked: false, failures: row?.failed_attempts ?? 0 };
  }

  async getRefreshToken(hash: string, nowIso: string) {
    const row = this.db
      .select()
      .from(oauthRefreshTokenHistory)
      .where(
        and(
          eq(oauthRefreshTokenHistory.token_hash, hash),
          gt(oauthRefreshTokenHistory.expires_at, nowIso)
        )
      )
      .get();
    if (!row) return null;
    const role = resolveRefreshTokenRole(row.current, row.previous, row.role);
    return { userId: row.user_id, grantId: row.grant_id, role };
  }

  /** True when the grant still has an unexpired history row. */
  async hasActiveRefreshTokens(parts: RefreshTokenParts, nowIso: string): Promise<boolean> {
    await this.ready;
    const row = this.db
      .select({ token_hash: oauthRefreshTokenHistory.token_hash })
      .from(oauthRefreshTokenHistory)
      .where(
        and(
          eq(oauthRefreshTokenHistory.user_id, parts.userId),
          eq(oauthRefreshTokenHistory.grant_id, parts.grantId),
          gt(oauthRefreshTokenHistory.expires_at, nowIso)
        )
      )
      .limit(1)
      .get();
    return row !== undefined;
  }

  /** Wraps a raw provider refresh token with an authenticated encrypted envelope. */
  async signRefreshToken(rawToken: string): Promise<string> {
    const macKey = await this.getRefreshTokenMacKey();
    const parts = parseRefreshToken(rawToken);
    if (parts === null) {
      const tag = await crypto.subtle.sign('HMAC', macKey, REFRESH_TOKEN_ENCODER.encode(rawToken));
      return `${rawToken}${REFRESH_TOKEN_SIGNATURE_SEPARATOR}${encodeBase64Url(
        new Uint8Array(tag)
      )}`;
    }
    const aesKey = await this.getRefreshTokenAesKey();
    const nonce = crypto.getRandomValues(new Uint8Array(REFRESH_TOKEN_NONCE_BYTES));
    const aad = REFRESH_TOKEN_ENCODER.encode(`${parts.userId}:${parts.grantId}:`);
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aad },
        aesKey,
        REFRESH_TOKEN_ENCODER.encode(rawToken)
      )
    );
    const envelopeBytes = new Uint8Array(nonce.length + sealed.length);
    envelopeBytes.set(nonce);
    envelopeBytes.set(sealed, nonce.length);
    const envelope = `${parts.userId}:${parts.grantId}:${encodeBase64Url(envelopeBytes)}`;
    const tag = await crypto.subtle.sign('HMAC', macKey, REFRESH_TOKEN_ENCODER.encode(envelope));
    return `${envelope}${REFRESH_TOKEN_SIGNATURE_SEPARATOR}${encodeBase64Url(new Uint8Array(tag))}`;
  }

  private async verifyRefreshTokenTag(envelope: string, encodedTag: string): Promise<boolean> {
    const tag = decodeBase64Url(encodedTag);
    if (tag === null || tag.length !== REFRESH_TOKEN_SIGNATURE_BYTES) return false;
    const key = await this.getRefreshTokenMacKey();
    return crypto.subtle.verify('HMAC', key, tag, REFRESH_TOKEN_ENCODER.encode(envelope));
  }

  private async decryptRefreshTokenEnvelope(
    envelope: string
  ): Promise<{ token: string; parts: RefreshTokenParts } | null> {
    const first = envelope.indexOf(':');
    if (first <= 0) return null;
    const second = envelope.indexOf(':', first + 1);
    if (second <= first + 1 || second === envelope.length - 1) return null;
    if (envelope.indexOf(':', second + 1) !== -1) return null;
    const envelopeBytes = decodeBase64Url(envelope.slice(second + 1));
    if (
      envelopeBytes === null ||
      envelopeBytes.length < REFRESH_TOKEN_NONCE_BYTES + REFRESH_TOKEN_AEAD_TAG_BYTES
    ) {
      return null;
    }
    const nonce = envelopeBytes.slice(0, REFRESH_TOKEN_NONCE_BYTES);
    const sealed = envelopeBytes.slice(REFRESH_TOKEN_NONCE_BYTES);
    const aad = REFRESH_TOKEN_ENCODER.encode(envelope.slice(0, second + 1));
    const aesKey = await this.getRefreshTokenAesKey();
    try {
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aad },
        aesKey,
        sealed
      );
      const rawToken = REFRESH_TOKEN_DECODER.decode(plaintext);
      const parts = parseRefreshToken(rawToken);
      if (parts === null) return null;
      if (`${parts.userId}:${parts.grantId}:` !== envelope.slice(0, second + 1)) return null;
      return { token: rawToken, parts };
    } catch {
      return null;
    }
  }

  /** Authenticates and unwraps a wrapped token; anything else is returned untouched. */
  async verifyRefreshToken(presentedToken: string): Promise<VerifiedRefreshToken> {
    const separatorIndex = presentedToken.lastIndexOf(REFRESH_TOKEN_SIGNATURE_SEPARATOR);
    const envelope = separatorIndex > 0 ? presentedToken.slice(0, separatorIndex) : presentedToken;
    const decrypted = await this.decryptRefreshTokenEnvelope(envelope);
    if (decrypted !== null) {
      if (separatorIndex > 0) {
        const encodedTag = presentedToken.slice(
          separatorIndex + REFRESH_TOKEN_SIGNATURE_SEPARATOR.length
        );
        const validTag = await this.verifyRefreshTokenTag(envelope, encodedTag);
        if (!validTag) {
          return { authenticated: true, ...decrypted, tampered: true };
        }
      }
      return { authenticated: true, ...decrypted };
    }
    if (separatorIndex <= 0) {
      return { authenticated: false, token: presentedToken, parts: null };
    }
    const encodedTag = presentedToken.slice(
      separatorIndex + REFRESH_TOKEN_SIGNATURE_SEPARATOR.length
    );
    const parts = parseRefreshToken(envelope);
    if (parts === null || !(await this.verifyRefreshTokenTag(envelope, encodedTag))) {
      return { authenticated: false, token: presentedToken, parts: null };
    }
    return { authenticated: true, token: envelope, parts };
  }

  async rememberRefreshToken(
    hash: string,
    parts: RefreshTokenParts,
    expiresAt: string,
    presentedHash: string | null,
    presentedLegacy = false
  ): Promise<void> {
    let effectiveExpiresAt = expiresAt;
    this.ctx.storage.transactionSync(() => {
      if (presentedHash !== null) {
        const earliest = this.db
          .select({ expires_at: oauthRefreshTokenHistory.expires_at })
          .from(oauthRefreshTokenHistory)
          .where(
            and(
              eq(oauthRefreshTokenHistory.user_id, parts.userId),
              eq(oauthRefreshTokenHistory.grant_id, parts.grantId)
            )
          )
          .orderBy(oauthRefreshTokenHistory.expires_at)
          .limit(1)
          .get();
        if (earliest !== undefined) {
          const earliestMs = Date.parse(earliest.expires_at);
          const requestedMs = Date.parse(expiresAt);
          if (Number.isFinite(earliestMs) && earliestMs <= requestedMs) {
            effectiveExpiresAt = earliest.expires_at;
          }
        }
      }
      this.db
        .update(oauthRefreshTokenHistory)
        .set({
          role: 'superseded',
          current: false,
          previous: false,
          // Every row of a grant shares the deadline of its oldest row, so a
          // late rotation cannot slide the history past the grant deadline.
          ...(presentedHash === null ? {} : { expires_at: effectiveExpiresAt }),
        })
        .where(
          and(
            eq(oauthRefreshTokenHistory.user_id, parts.userId),
            eq(oauthRefreshTokenHistory.grant_id, parts.grantId)
          )
        )
        .run();
      // The provider accepts the token it rotated away from once more. Keep it
      // as the grant's previous token without extending the grant deadline.
      if (presentedHash !== null) {
        this.db
          .update(oauthRefreshTokenHistory)
          .set(
            presentedLegacy
              ? { role: 'previous', current: false, previous: true, legacy: true }
              : { role: 'previous', current: false, previous: true }
          )
          .where(
            and(
              eq(oauthRefreshTokenHistory.token_hash, presentedHash),
              eq(oauthRefreshTokenHistory.user_id, parts.userId),
              eq(oauthRefreshTokenHistory.grant_id, parts.grantId)
            )
          )
          .run();
      }
      this.db
        .insert(oauthRefreshTokenHistory)
        .values({
          token_hash: hash,
          user_id: parts.userId,
          grant_id: parts.grantId,
          role: 'current',
          current: true,
          previous: false,
          expires_at: effectiveExpiresAt,
          legacy: false,
        })
        .onConflictDoUpdate({
          target: oauthRefreshTokenHistory.token_hash,
          set: {
            role: 'current',
            current: true,
            previous: false,
            expires_at: effectiveExpiresAt,
            legacy: false,
          },
        })
        .run();
      // `rowid` breaks a tie between two writes in the same millisecond, which
      // `expires_at` alone cannot; a LIMIT over that tie could otherwise keep
      // older rows and drop the newest ones. The current and previous rows are
      // added explicitly: the provider accepts them, so the guard must never
      // forget them. Pre-wrapper rows are always kept until their own expiry
      // so a raw legacy token remains recognizable after newer rows are pruned.
      const kept = this.db
        .select({ token_hash: oauthRefreshTokenHistory.token_hash })
        .from(oauthRefreshTokenHistory)
        .where(
          and(
            eq(oauthRefreshTokenHistory.user_id, parts.userId),
            eq(oauthRefreshTokenHistory.grant_id, parts.grantId),
            eq(oauthRefreshTokenHistory.legacy, false)
          )
        )
        .orderBy(desc(oauthRefreshTokenHistory.expires_at), desc(sql`rowid`))
        .limit(REFRESH_HISTORY_KEEP_PER_GRANT)
        .all()
        .map(row => row.token_hash);
      const legacy = this.db
        .select({ token_hash: oauthRefreshTokenHistory.token_hash })
        .from(oauthRefreshTokenHistory)
        .where(
          and(
            eq(oauthRefreshTokenHistory.user_id, parts.userId),
            eq(oauthRefreshTokenHistory.grant_id, parts.grantId),
            eq(oauthRefreshTokenHistory.legacy, true)
          )
        )
        .all();
      for (const row of legacy) {
        if (!kept.includes(row.token_hash)) kept.push(row.token_hash);
      }
      if (presentedHash !== null && !kept.includes(presentedHash)) kept.push(presentedHash);
      this.db
        .delete(oauthRefreshTokenHistory)
        .where(
          and(
            eq(oauthRefreshTokenHistory.user_id, parts.userId),
            eq(oauthRefreshTokenHistory.grant_id, parts.grantId),
            notInArray(oauthRefreshTokenHistory.token_hash, kept)
          )
        )
        .run();
    });
    await this.armForExpiry(effectiveExpiresAt);
  }

  /**
   * Drop every hash recorded for a grant. The reuse guard calls this after it
   * revokes a grant: a dead grant can never authenticate another replay, so its
   * rows must not sit in the single global DO until the history TTL would have
   * removed them.
   */
  async forgetRefreshTokens(parts: RefreshTokenParts): Promise<void> {
    this.db
      .delete(oauthRefreshTokenHistory)
      .where(
        and(
          eq(oauthRefreshTokenHistory.user_id, parts.userId),
          eq(oauthRefreshTokenHistory.grant_id, parts.grantId)
        )
      )
      .run();
  }

  /**
   * One alarm per DO: purge rows past their own expiry, then arm for the next
   * one that will expire. A run that failed arms the early interval; a store
   * with no rows left clears the alarm entirely, and the next write arms it
   * again for that row's expiry.
   */
  async alarm(): Promise<void> {
    let failed = false;
    let batchCapped = false;
    try {
      batchCapped = this.purgeExpired(new Date().toISOString());
    } catch (error) {
      console.warn(
        `[kilo-mcp] oauth store housekeeping incomplete; next run scheduled shortly: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      failed = true;
    }
    if (failed) {
      await this.ctx.storage.setAlarm(Date.now() + PURGE_RETRY_INTERVAL_MS);
      return;
    }
    const next = this.earliestExpiryMs();
    if (next === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const now = Date.now();
    // A capped batch with expired rows still behind the clock drains the
    // backlog across short continuation turns, yielding the event loop between
    // batches instead of blocking the global DO for the whole backlog.
    if (batchCapped && next <= now) {
      await this.ctx.storage.setAlarm(now + PURGE_CONTINUATION_DELAY_MS);
      return;
    }
    // An expiry already behind us means the purge missed it only for this run;
    // the early interval retries instead of firing the alarm in a tight loop.
    await this.ctx.storage.setAlarm(next > now ? next : now + PURGE_RETRY_INTERVAL_MS);
  }

  /** The earliest `expires_at` any purgeable table holds, or null when all are empty. */
  private earliestExpiryMs(): number | null {
    const candidates = [
      this.db
        .select({ at: oauthRefreshTokenHistory.expires_at })
        .from(oauthRefreshTokenHistory)
        .orderBy(oauthRefreshTokenHistory.expires_at)
        .limit(1)
        .get()?.at,
      this.db
        .select({ at: mcpProtectedRequests.expires_at })
        .from(mcpProtectedRequests)
        .orderBy(mcpProtectedRequests.expires_at)
        .limit(1)
        .get()?.at,
    ];
    let earliest = Number.POSITIVE_INFINITY;
    for (const at of candidates) {
      if (at === null || at === undefined) continue;
      const ms = Date.parse(at);
      if (Number.isFinite(ms)) earliest = Math.min(earliest, ms);
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  /** Arm housekeeping no later than this row's expiry, unless an earlier run is already set. */
  private async armForExpiry(expiresAtIso: string): Promise<void> {
    const at = Date.parse(expiresAtIso);
    if (!Number.isFinite(at)) return;
    if (shouldReplaceAlarm(await this.ctx.storage.getAlarm(), at)) {
      await this.ctx.storage.setAlarm(at);
    }
  }
}

/** Repo DO convention: a single stub helper so callers never touch the namespace directly. */
export function getKiloMcpOAuthStoreStub(env: Env) {
  const namespace = env.KILO_MCP_OAUTH_STORE;
  if (!namespace) {
    throw new Error(
      'KILO_MCP_OAUTH_STORE is not bound for this worker environment (wrangler.jsonc durable_objects).'
    );
  }
  return namespace.getByName(STORE_INSTANCE_NAME);
}
