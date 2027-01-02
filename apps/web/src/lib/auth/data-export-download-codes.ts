import 'server-only';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { magic_link_tokens } from '@kilocode/db/schema';
import { randomInt, randomUUID, createHmac } from 'crypto';
import { DOWNLOAD_CODE_LENGTH } from '@/app/(app)/data-exports/data-export-contract';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail, normalizeEmailVariants } from '@kilocode/web-shared/lib/email-address';
import {
  EMAIL_CODE_POLICY_DEFAULTS,
  MAGIC_LINK_TOKEN_PURPOSE,
} from '@kilocode/web-shared/lib/auth/email-code-policy';

/**
 * Step-up codes that authorize a single data-export download URL.
 *
 * These live in `magic_link_tokens` alongside sign-in codes but under their own
 * `purpose`, and every query here is purpose-scoped. That separation is load
 * bearing: `/api/auth/native/token` accepts any live `sign_in_code` for an email
 * as a full sign-in credential, so a download code sharing that purpose would be
 * redeemable for a session.
 */
const DOWNLOAD_CODE_PURPOSE = MAGIC_LINK_TOKEN_PURPOSE.dataExportDownload;
export const DOWNLOAD_CODE_EXPIRY_MINUTES = EMAIL_CODE_POLICY_DEFAULTS.expiryMinutes;
const CODE_MAX_ATTEMPTS = EMAIL_CODE_POLICY_DEFAULTS.maxFailedAttempts;
// Reservations expire on their own — no cleanup job is needed.
const CODE_RESERVATION_MINUTES = EMAIL_CODE_POLICY_DEFAULTS.reservationMinutes;
// Minimum gap between emails so a held session cannot be used to mail-bomb the owner.
const RESEND_COOLDOWN_SECONDS = EMAIL_CODE_POLICY_DEFAULTS.resendCooldownSeconds;

/**
 * Binds the code to both the account and the specific export, so a code minted
 * for one export cannot authorize another. Keyed by the server secret so a
 * database leak does not permit offline enumeration of the code space.
 */
async function hashDownloadCode(email: string, exportId: string, code: string): Promise<string> {
  return createHmac('sha256', await readNextAuthSecret())
    .update(`${DOWNLOAD_CODE_PURPOSE}:${email}:${exportId}:${code}`)
    .digest('hex');
}

function challengeFilter(challengeId: string) {
  return and(
    eq(magic_link_tokens.challenge_id, challengeId),
    eq(magic_link_tokens.purpose, DOWNLOAD_CODE_PURPOSE)
  );
}

export type CreateDownloadCodeResult =
  | { status: 'created'; code: string; challengeId: string; expiresAt: string }
  | { status: 'cooldown' };

/**
 * Mint a numeric code authorizing one download of `exportId`.
 *
 * Only one live download code exists per account at a time: prior rows for the
 * email are removed, including consumed ones, so a recycled code can never
 * collide with a retired row on the `token_hash` primary key.
 */
export async function createDataExportDownloadCode(
  email: string,
  exportId: string
): Promise<CreateDownloadCodeResult> {
  const normalizedEmail = normalizeEmail(email);
  const normalizedEmails = normalizeEmailVariants(email);
  const code = String(randomInt(0, 10 ** DOWNLOAD_CODE_LENGTH)).padStart(DOWNLOAD_CODE_LENGTH, '0');
  const challengeId = randomUUID();

  return db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${DOWNLOAD_CODE_PURPOSE}:${normalizedEmail}`}, 0))`
    );

    const [recent] = await tx
      .select({ created_at: magic_link_tokens.created_at })
      .from(magic_link_tokens)
      .where(
        and(
          inArray(magic_link_tokens.email, normalizedEmails),
          eq(magic_link_tokens.purpose, DOWNLOAD_CODE_PURPOSE),
          isNull(magic_link_tokens.consumed_at),
          sql`${magic_link_tokens.expires_at} > NOW()`,
          sql`${magic_link_tokens.created_at} > NOW() - interval '${sql.raw(String(RESEND_COOLDOWN_SECONDS))} seconds'`
        )
      )
      .limit(1);
    if (recent) return { status: 'cooldown' };

    await tx
      .delete(magic_link_tokens)
      .where(
        and(
          inArray(magic_link_tokens.email, normalizedEmails),
          eq(magic_link_tokens.purpose, DOWNLOAD_CODE_PURPOSE)
        )
      );
    const [inserted] = await tx
      .insert(magic_link_tokens)
      .values({
        token_hash: await hashDownloadCode(normalizedEmail, exportId, code),
        email: normalizedEmail,
        expires_at: sql`NOW() + interval '${sql.raw(String(DOWNLOAD_CODE_EXPIRY_MINUTES))} minutes'`,
        purpose: DOWNLOAD_CODE_PURPOSE,
        challenge_id: challengeId,
      })
      .returning({ expires_at: magic_link_tokens.expires_at });

    return {
      status: 'created',
      code,
      challengeId,
      expiresAt: new Date(inserted.expires_at).toISOString(),
    };
  });
}

export type ReserveDownloadCodeResult = 'ok' | 'invalid' | 'too_many_attempts' | 'in_progress';

/**
 * Reserve a download code before minting the download URL. Does not consume it.
 * A live reservation blocks a concurrent caller, which receives 'in_progress'.
 *
 * A wrong code spends one attempt from the challenge's own budget, so guesses
 * against one challenge cannot drain another's. The comparison and the attempt it
 * spends happen under one row lock, so each challenge's budget covers every
 * comparison made against it.
 */
export async function reserveDataExportDownloadCode(
  email: string,
  exportId: string,
  code: string,
  challengeId: string
): Promise<ReserveDownloadCodeResult> {
  const tokenHashes = await Promise.all(
    normalizeEmailVariants(email).map(variant => hashDownloadCode(variant, exportId, code))
  );

  return db.transaction(async tx => {
    // Locked by challenge alone: liveness, the budget and the reservation are all
    // decided in this transaction, after the lock.
    // Liveness is judged by the database clock, like every other predicate here.
    const [row] = await tx
      .select({
        token_hash: magic_link_tokens.token_hash,
        attempts: magic_link_tokens.attempts,
        consumed: sql<boolean>`${magic_link_tokens.consumed_at} IS NOT NULL`,
        expired: sql<boolean>`${magic_link_tokens.expires_at} <= NOW()`,
        reserved: sql<boolean>`${magic_link_tokens.reserved_until} IS NOT NULL
          AND ${magic_link_tokens.reserved_until} > NOW()`,
      })
      .from(magic_link_tokens)
      .where(challengeFilter(challengeId))
      .limit(1)
      .for('update');

    if (!row || row.consumed || row.expired) return 'invalid';
    if (row.attempts >= CODE_MAX_ATTEMPTS) return 'too_many_attempts';

    if (!tokenHashes.includes(row.token_hash)) {
      await tx
        .update(magic_link_tokens)
        .set({ attempts: sql`${magic_link_tokens.attempts} + 1` })
        .where(challengeFilter(challengeId));
      return 'invalid';
    }
    if (row.reserved) return 'in_progress';

    await tx
      .update(magic_link_tokens)
      .set({
        reserved_until: sql`NOW() + interval '${sql.raw(String(CODE_RESERVATION_MINUTES))} minutes'`,
      })
      .where(challengeFilter(challengeId));
    return 'ok';
  });
}

/**
 * Consume a download code once its download URL has been minted, regardless of
 * whether the reservation is still live. The URL is a bearer capability the
 * moment it exists, so the code must not survive to mint a second one.
 */
export async function consumeDataExportDownloadCode(challengeId: string): Promise<void> {
  await db
    .update(magic_link_tokens)
    .set({ consumed_at: sql`NOW()`, reserved_until: null })
    .where(and(challengeFilter(challengeId), isNull(magic_link_tokens.consumed_at)));
}

/**
 * Release a reservation without consuming the code or spending an attempt.
 * A failure to mint the URL is not a wrong guess.
 */
export async function releaseDataExportDownloadCode(challengeId: string): Promise<void> {
  await db
    .update(magic_link_tokens)
    .set({ reserved_until: null })
    .where(and(challengeFilter(challengeId), isNull(magic_link_tokens.consumed_at)));
}

/** Drop a freshly minted code when its email could not be delivered. */
export async function deleteDataExportDownloadCode(challengeId: string): Promise<void> {
  await db.delete(magic_link_tokens).where(challengeFilter(challengeId));
}

export const __test__ = {
  DOWNLOAD_CODE_PURPOSE,
  CODE_MAX_ATTEMPTS,
  RESEND_COOLDOWN_SECONDS,
  hashDownloadCode,
};
