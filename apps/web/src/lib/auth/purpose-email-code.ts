import 'server-only';
import { and, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { magic_link_tokens, type MagicLinkToken } from '@kilocode/db/schema';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

/**
 * One-time email codes for one `purpose` of `magic_link_tokens`. A correct
 * code proves that the person controls the account's mailbox, not only a
 * session cookie.
 *
 * Every query is purpose-scoped: `/api/auth/native/token` accepts a live
 * `sign_in_code` as a sign-in credential, so a purpose code must never share it.
 * A row's `email` is the account's address, which is unique per account, so
 * the rows of one address are the rows of one account.
 *
 * Wrong codes are counted per account, across codes. A code row's `expires_at`
 * is the moment the code stops taking guesses: its expiry, its replacement by a
 * newer code, or the lockout. The row's wrong attempts count until the lockout
 * window has passed after that moment, so a new code does not reset the count.
 * When the count reaches the limit, every counted code ends at once, so the
 * lockout lasts the full window from the wrong code that reached the limit.
 */
export type PurposeEmailCodeConfig<Binding> = {
  purpose: MagicLinkToken['purpose'];
  codeLength: number;
  expiryMinutes: number;
  maxFailedAttempts: number;
  lockoutMinutes: number;
  resendCooldownSeconds: number;
  /**
   * Codes sent to one account within an hour, so a held session can not flood
   * the mailbox. Codes whose email failed are deleted and do not count.
   * Omitted: no hourly limit.
   */
  maxSendsPerHour?: number;
  /** The address the account's rows are stored under. */
  accountEmail: (binding: Binding) => string;
  /**
   * Equivalent stored spellings of the account address, for rows written before
   * domains were canonicalized. Defaults to just `accountEmail`.
   */
  accountEmailVariants?: (binding: Binding) => string[];
  /** The account part of the advisory-lock key `${purpose}:${account}`. */
  lockAccount: (binding: Binding) => string;
  /**
   * The HMAC input. It binds the code to what the code authorizes, and the
   * HMAC is keyed by the server secret, so a database leak does not let a
   * person test codes offline.
   */
  hashInput: (binding: Binding, code: string) => string;
};

export type PurposeEmailCodeCreation =
  | { status: 'created'; code: string; codeId: string; expiresInSeconds: number }
  | { status: 'cooldown'; retryAfterSeconds: number }
  | { status: 'hourly_limit'; retryAfterSeconds: number }
  | { status: 'locked'; retryAfterSeconds: number };

/**
 * A refused code. `locked.lockedByThisAttempt` is true for the wrong code that
 * reached the attempt limit, and false while an earlier one keeps the account
 * locked.
 */
export type PurposeEmailCodeRefusal =
  | { status: 'invalid'; attemptsLeft: number }
  | { status: 'expired' }
  | { status: 'locked'; retryAfterSeconds: number; lockedByThisAttempt: boolean };

export type PurposeEmailCodeCheck = { status: 'ok' } | PurposeEmailCodeRefusal;

export type PurposeEmailCodeStore<Binding> = {
  /**
   * Makes a new code for the binding. One code is live per account: a new code
   * ends the previous one, whose wrong attempts keep counting. No code is made
   * while the account is locked, within the resend cooldown, or once the
   * account has been sent the hourly limit of codes.
   *
   * Rows that count toward neither the lockout nor the hourly limit are removed
   * here, per account, so the table holds only the rows these rules read.
   */
  create(binding: Binding): Promise<PurposeEmailCodeCreation>;
  /**
   * Checks the code under the account lock, without using it. A wrong code, or
   * a code minted for another binding, spends one of the account's attempts;
   * at the limit every counted code ends and the account is locked. An
   * unknown, used, expired or replaced code spends nothing.
   */
  check(
    tx: DrizzleTransaction,
    binding: Binding,
    codeId: string,
    code: string
  ): Promise<PurposeEmailCodeCheck>;
  /**
   * Checks the code and uses it inside `tx`. The code is spent only when that
   * transaction commits, so a rolled-back caller leaves it usable.
   */
  consume(
    tx: DrizzleTransaction,
    binding: Binding,
    codeId: string,
    code: string
  ): Promise<PurposeEmailCodeCheck>;
  /** Removes a new code whose email was definitely not sent. */
  delete(codeId: string): Promise<void>;
  /**
   * Ends a new code whose send failed without a verdict. The row stays, so it
   * still counts toward the resend cooldown and the hourly limit.
   */
  expire(codeId: string): Promise<void>;
};

const SEND_WINDOW = sql.raw(`interval '1 hour'`);

/**
 * How long expired magic link rows are retained past `expires_at`. This must
 * exceed both the hourly send window and the longest account lockout window,
 * because active rate-limit, cooldown, and lockout state read expired rows.
 */
export const MAGIC_LINK_TOKEN_CLEANUP_GRACE_MS = 2 * 60 * 60 * 1000;
/** Rows one expired-token delete statement removes at most. */
export const MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE = 5_000;
/** Delete statements one cleanup run issues at most. */
export const MAGIC_LINK_TOKEN_CLEANUP_MAX_BATCHES = 10;

/**
 * Delete expired `magic_link_tokens` rows across every account and purpose in
 * bounded batches. Uses the existing `expires_at` index and keeps rows for a
 * grace window so rate-limit and lockout state stays readable while active.
 */
export async function cleanupExpiredMagicLinkTokens(): Promise<number> {
  const cutoff = new Date(Date.now() - MAGIC_LINK_TOKEN_CLEANUP_GRACE_MS).toISOString();
  let deleted = 0;
  for (let batch = 0; batch < MAGIC_LINK_TOKEN_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${magic_link_tokens}
      WHERE token_hash = ANY (ARRAY(
        SELECT token_hash FROM ${magic_link_tokens}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}

function codeHashesMatch(storedHash: string, candidateHash: string): boolean {
  const stored = Buffer.from(storedHash, 'hex');
  const candidate = Buffer.from(candidateHash, 'hex');
  return stored.length === candidate.length && timingSafeEqual(stored, candidate);
}

export function createPurposeEmailCodeStore<Binding>(
  config: PurposeEmailCodeConfig<Binding>
): PurposeEmailCodeStore<Binding> {
  const attemptWindow = sql.raw(`interval '${config.lockoutMinutes} minutes'`);
  const resendCooldown = sql.raw(`interval '${config.resendCooldownSeconds} seconds'`);

  async function hashCode(binding: Binding, code: string): Promise<string> {
    return createHmac('sha256', await readNextAuthSecret())
      .update(config.hashInput(binding, code))
      .digest('hex');
  }

  function codeFilter(codeId: string) {
    return and(
      eq(magic_link_tokens.challenge_id, codeId),
      eq(magic_link_tokens.purpose, config.purpose)
    );
  }

  function accountEmails(binding: Binding): string[] {
    return config.accountEmailVariants
      ? config.accountEmailVariants(binding)
      : [config.accountEmail(binding)];
  }

  function accountFilterForEmails(emails: readonly string[]) {
    return and(
      inArray(magic_link_tokens.email, [...emails]),
      eq(magic_link_tokens.purpose, config.purpose)
    );
  }

  function accountFilter(email: string) {
    return and(eq(magic_link_tokens.email, email), eq(magic_link_tokens.purpose, config.purpose));
  }

  /** The account's codes whose wrong attempts still count at `at`. */
  function attemptWindowFilter(email: string | readonly string[], at: SQL) {
    return and(
      typeof email === 'string' ? accountFilter(email) : accountFilterForEmails(email),
      sql`${magic_link_tokens.expires_at} > ${at} - ${attemptWindow}`
    );
  }

  /** Serializes code creation and code checks of one account. */
  async function lockAccountCodes(tx: DrizzleTransaction, binding: Binding): Promise<void> {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${config.purpose}:${config.lockAccount(binding)}`}, 0))`
    );
  }

  /** Seconds until the last counted wrong attempt leaves the window. */
  async function lockoutRemainingSeconds(
    tx: DrizzleTransaction,
    emails: readonly string[],
    at: SQL
  ): Promise<number> {
    const [row] = await tx
      .select({
        seconds: sql<
          number | null
        >`CEIL(EXTRACT(EPOCH FROM (MAX(${magic_link_tokens.expires_at}) + ${attemptWindow} - ${at})))::int`,
      })
      .from(magic_link_tokens)
      .where(and(attemptWindowFilter(emails, at), gt(magic_link_tokens.attempts, 0)));
    return Math.max(1, row?.seconds ?? config.lockoutMinutes * 60);
  }

  async function create(binding: Binding): Promise<PurposeEmailCodeCreation> {
    const email = config.accountEmail(binding);
    const emails = accountEmails(binding);
    const code = String(randomInt(0, 10 ** config.codeLength)).padStart(config.codeLength, '0');
    const codeId = randomUUID();
    const expiresInSeconds = config.expiryMinutes * 60;

    return db.transaction(async tx => {
      await lockAccountCodes(tx, binding);

      await tx
        .delete(magic_link_tokens)
        .where(
          and(
            accountFilterForEmails(emails),
            sql`${magic_link_tokens.expires_at} <= NOW() - ${attemptWindow}`,
            config.maxSendsPerHour === undefined
              ? undefined
              : sql`${magic_link_tokens.created_at} <= NOW() - ${SEND_WINDOW}`
          )
        );

      const [snapshot] = await tx
        .select({
          failures: sql<number>`COALESCE(SUM(${magic_link_tokens.attempts}) FILTER (WHERE ${magic_link_tokens.expires_at} > NOW() - ${attemptWindow}), 0)::int`,
          lockoutRetryAfterSeconds: sql<
            number | null
          >`CEIL(EXTRACT(EPOCH FROM (MAX(${magic_link_tokens.expires_at}) FILTER (WHERE ${magic_link_tokens.expires_at} > NOW() - ${attemptWindow} AND ${magic_link_tokens.attempts} > 0) + ${attemptWindow} - NOW())))::int`,
          cooldownRetryAfterSeconds: sql<
            number | null
          >`CEIL(EXTRACT(EPOCH FROM (MAX(${magic_link_tokens.created_at}) FILTER (WHERE ${magic_link_tokens.consumed_at} IS NULL AND ${magic_link_tokens.created_at} > NOW() - ${resendCooldown}) + ${resendCooldown} - NOW())))::int`,
          hourlySends: sql<number>`(COUNT(*) FILTER (WHERE ${magic_link_tokens.created_at} > NOW() - ${SEND_WINDOW}))::int`,
          hourlyRetryAfterSeconds: sql<
            number | null
          >`CEIL(EXTRACT(EPOCH FROM (MIN(${magic_link_tokens.created_at}) FILTER (WHERE ${magic_link_tokens.created_at} > NOW() - ${SEND_WINDOW}) + ${SEND_WINDOW} - NOW())))::int`,
        })
        .from(magic_link_tokens)
        .where(accountFilterForEmails(emails));
      if ((snapshot?.failures ?? 0) >= config.maxFailedAttempts) {
        return {
          status: 'locked',
          retryAfterSeconds: Math.max(
            1,
            snapshot?.lockoutRetryAfterSeconds ?? config.lockoutMinutes * 60
          ),
        };
      }

      const cooldownRetryAfterSeconds = snapshot?.cooldownRetryAfterSeconds;
      if (cooldownRetryAfterSeconds !== null && cooldownRetryAfterSeconds !== undefined) {
        return {
          status: 'cooldown',
          retryAfterSeconds: Math.max(1, cooldownRetryAfterSeconds),
        };
      }

      if (
        config.maxSendsPerHour !== undefined &&
        snapshot !== undefined &&
        snapshot.hourlySends >= config.maxSendsPerHour
      ) {
        return {
          status: 'hourly_limit',
          retryAfterSeconds: Math.max(1, snapshot.hourlyRetryAfterSeconds ?? 1),
        };
      }

      await tx
        .update(magic_link_tokens)
        .set({ expires_at: sql`NOW()` })
        .where(and(accountFilterForEmails(emails), sql`${magic_link_tokens.expires_at} > NOW()`));
      await tx.insert(magic_link_tokens).values({
        token_hash: await hashCode(binding, code),
        email,
        expires_at: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
        purpose: config.purpose,
        challenge_id: codeId,
      });

      return { status: 'created', code, codeId, expiresInSeconds };
    });
  }

  // The check runs in the caller's transaction, which can have started long
  // before, so it reads the clock per statement instead of the transaction start.
  async function check(
    tx: DrizzleTransaction,
    binding: Binding,
    codeId: string,
    code: string
  ): Promise<PurposeEmailCodeCheck> {
    const emails = accountEmails(binding);
    await lockAccountCodes(tx, binding);

    const [row] = await tx
      .select({
        token_hash: magic_link_tokens.token_hash,
        email: magic_link_tokens.email,
        consumed: sql<boolean>`${magic_link_tokens.consumed_at} IS NOT NULL`,
        expiresAt: magic_link_tokens.expires_at,
      })
      .from(magic_link_tokens)
      .where(codeFilter(codeId))
      .limit(1)
      .for('update');

    // This statement starts after both the account and code locks are held.
    const [snapshot] = await tx
      .select({
        failures: sql<number>`COALESCE(SUM(${magic_link_tokens.attempts}), 0)::int`,
        checkedAt: sql<string>`statement_timestamp()::text`,
        expired: sql<
          boolean | null
        >`${row?.expiresAt ?? null}::timestamptz <= statement_timestamp()`,
      })
      .from(magic_link_tokens)
      .where(attemptWindowFilter(emails, sql`statement_timestamp()`));
    if (!snapshot) throw new Error(`Missing ${config.purpose} code attempt totals`);
    const { failures, checkedAt, expired } = snapshot;
    const checkedAtSql = sql`${checkedAt}::timestamptz`;

    if (failures >= config.maxFailedAttempts) {
      return {
        status: 'locked',
        retryAfterSeconds: await lockoutRemainingSeconds(tx, emails, checkedAtSql),
        lockedByThisAttempt: false,
      };
    }

    // A code of another account is not this account's to spend.
    if (!row || !emails.includes(row.email) || row.consumed || expired) {
      return { status: 'expired' };
    }

    if (!codeHashesMatch(row.token_hash, await hashCode(binding, code))) {
      await tx
        .update(magic_link_tokens)
        .set({ attempts: sql`${magic_link_tokens.attempts} + 1` })
        .where(codeFilter(codeId));
      if (failures + 1 < config.maxFailedAttempts) {
        return { status: 'invalid', attemptsLeft: config.maxFailedAttempts - failures - 1 };
      }
      await tx
        .update(magic_link_tokens)
        .set({ expires_at: checkedAt })
        .where(attemptWindowFilter(emails, checkedAtSql));
      return {
        status: 'locked',
        retryAfterSeconds: config.lockoutMinutes * 60,
        lockedByThisAttempt: true,
      };
    }

    return { status: 'ok' };
  }

  async function consume(
    tx: DrizzleTransaction,
    binding: Binding,
    codeId: string,
    code: string
  ): Promise<PurposeEmailCodeCheck> {
    const checked = await check(tx, binding, codeId, code);
    if (checked.status !== 'ok') return checked;
    await tx
      .update(magic_link_tokens)
      .set({ consumed_at: sql`statement_timestamp()` })
      .where(codeFilter(codeId));
    return checked;
  }

  return {
    create,
    check,
    consume,
    async delete(codeId) {
      await db.delete(magic_link_tokens).where(codeFilter(codeId));
    },
    async expire(codeId) {
      await db
        .update(magic_link_tokens)
        .set({ expires_at: sql`NOW()` })
        .where(codeFilter(codeId));
    },
  };
}
