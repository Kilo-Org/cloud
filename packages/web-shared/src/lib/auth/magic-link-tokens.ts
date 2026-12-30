import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { sql, eq, and, inArray, isNull, type SQL } from 'drizzle-orm';
import { kilocode_users, magic_link_tokens } from '@kilocode/db/schema';
import * as z from 'zod';
import 'server-only';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { randomBytes, randomInt, randomUUID, createHash, createHmac } from 'crypto';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { EMAIL_VERIFICATION_CODE_LENGTH } from '@kilocode/app-shared/auth';
import { captureMessage } from '@sentry/nextjs';
import {
  EMAIL_CODE_EXPIRY_MINUTES,
  EMAIL_CODE_MAX_FAILED_ATTEMPTS,
  EMAIL_CODE_RESERVATION_MINUTES,
  MAGIC_LINK_EXPIRY_MINUTES,
  MAGIC_LINK_TOKEN_PURPOSE,
  MAGIC_LINK_TOKEN_PURPOSES,
  type EmailCodePurpose,
} from './email-code-policy';

export { EMAIL_CODE_PURPOSES, type EmailCodePurpose } from './email-code-policy';

export const SIGN_IN_CODE_EXPIRY_MINUTES = EMAIL_CODE_EXPIRY_MINUTES;
export const SIGN_IN_CODE_MAX_ATTEMPTS = EMAIL_CODE_MAX_FAILED_ATTEMPTS;
// Reservations expire on their own after two minutes — no cleanup job is needed.
const SIGN_IN_CODE_RESERVATION_MINUTES = EMAIL_CODE_RESERVATION_MINUTES;

async function hashSignInCode(
  email: string,
  code: string,
  purpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode
): Promise<string> {
  // Keep `sign_in_code` HMAC input byte-identical to pre-existing rows while
  // domain-separating every dedicated email OTP purpose.
  const payload =
    purpose === MAGIC_LINK_TOKEN_PURPOSE.signInCode
      ? `${email}:${code}`
      : `${purpose}:${email}:${code}`;
  return createHmac('sha256', await readNextAuthSecret())
    .update(payload)
    .digest('hex');
}

/**
 * The stored identity of a magic-link token: the SHA-256 hex digest of the
 * plaintext that goes in the URL.
 *
 * Issuance and verification must derive the same digest or a freshly issued
 * link stops verifying, so both call this. The digest is unkeyed because the
 * plaintext is 32 random bytes — a database leak yields no shortcut back to a
 * live link. The algorithm and encoding are a storage contract: rows written
 * by earlier releases hold this digest, so changing either strands every
 * issued link.
 */
function hashMagicLinkToken(plaintextToken: string): string {
  return createHash('sha256').update(plaintextToken).digest('hex');
}

/**
 * The row identity of a redeemable sign-in code, shared by every path that
 * settles one. The predicates below are the whole identity.
 *
 * A path that needs more — a live reservation, an unexpired row, attempt
 * budget — appends its own clauses through `clauses`, so the row identity
 * itself is never restated and cannot drift between paths.
 *
 * A supplied `challengeId` narrows the identity to that challenge, and every
 * wrapper that accepts one is scoped the same way. The address predicate stays
 * in that case, because a settlement must never move from the delivered
 * address to another address that shares a challenge. `signInCodeRowWhere` is
 * the hash-free row identity used by paths that resolve a row before hashing
 * the code.
 */
function signInCodeWhere({
  codeEmail,
  tokenHash,
  challengeId,
  purpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode,
  clauses = [],
}: {
  codeEmail: string;
  tokenHash: string;
  challengeId?: string;
  purpose?: EmailCodePurpose;
  clauses?: SQL[];
}) {
  return and(
    eq(magic_link_tokens.token_hash, tokenHash),
    eq(magic_link_tokens.email, codeEmail),
    eq(magic_link_tokens.purpose, purpose),
    isNull(magic_link_tokens.consumed_at),
    ...(challengeId ? [eq(magic_link_tokens.challenge_id, challengeId)] : []),
    ...clauses
  );
}

/**
 * The row identity of a sign-in code without its hash, for paths that resolve
 * a row before hashing the code: the challenge when the caller has one,
 * otherwise the delivered address. They append what they need through
 * `clauses`.
 */
function signInCodeRowWhere({
  codeEmail,
  challengeId,
  purpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode,
  clauses = [],
}: {
  codeEmail: string;
  challengeId?: string;
  purpose?: EmailCodePurpose;
  clauses?: SQL[];
}) {
  // The delivered address is always part of the identity, challenge or not:
  // a caller holding only a challenge ID must not spend that challenge's
  // budget against a different mailbox than the one it was delivered to.
  return and(
    eq(magic_link_tokens.email, codeEmail),
    ...(challengeId ? [eq(magic_link_tokens.challenge_id, challengeId)] : []),
    eq(magic_link_tokens.purpose, purpose),
    isNull(magic_link_tokens.consumed_at),
    ...clauses
  );
}

/**
 * Serializes issuance and reservation for one delivered address and purpose.
 * Both callers run inside a transaction, so PostgreSQL releases the advisory
 * lock when it ends.
 */
async function lockSignInCodeEmail(
  tx: DrizzleTransaction,
  codeEmail: string,
  purpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode
): Promise<void> {
  const key =
    purpose === MAGIC_LINK_TOKEN_PURPOSE.signInCode
      ? `sign-in-code:${codeEmail}`
      : `email-code:${purpose}:${codeEmail}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export type MagicLinkToken = z.infer<typeof MagicLinkToken>;
export const MagicLinkToken = z.object({
  token_hash: z.string(),
  email: z.string().email(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
  created_at: z.string(),
  purpose: z.enum(MAGIC_LINK_TOKEN_PURPOSES),
});

export type MagicLinkTokenWithPlaintext = z.infer<typeof MagicLinkTokenWithPlaintext>;
export const MagicLinkTokenWithPlaintext = MagicLinkToken.extend({
  plaintext_token: z.string(),
});

export async function createMagicLinkToken(
  email: string,
  expiresInMinutes: number = MAGIC_LINK_EXPIRY_MINUTES
): Promise<MagicLinkTokenWithPlaintext> {
  // Don't issue a link when its sign-in callback cannot mint a browser session.
  await readNextAuthSecret();
  const plaintext_token = randomBytes(32).toString('hex');
  const token_hash = hashMagicLinkToken(plaintext_token);
  const expires_at = new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString();

  const [inserted] = await db
    .insert(magic_link_tokens)
    .values({
      token_hash,
      email,
      expires_at,
      purpose: MAGIC_LINK_TOKEN_PURPOSE.magicLink,
    })
    .returning();

  if (!inserted) {
    throw new Error('Failed to create magic link token');
  }

  return MagicLinkTokenWithPlaintext.parse({ ...inserted, plaintext_token });
}

/**
 * A consumed magic-link token with the account's web-session pepper as it
 * stood inside the consume transaction (`null` when no account row existed
 * for the token's mailbox, as on a first sign-up). The session issuer
 * compares it against the pepper it would stamp, so a proof consumed a
 * moment before an account recovery rotated the pepper cannot mint a
 * session carrying the post-recovery pepper.
 */
export type ConsumedMagicLinkToken = MagicLinkToken & {
  webSessionPepperAtConsume: string | null;
  /**
   * Whether an existing account row was locked during token consumption.
   * Distinguishes a locked account whose `web_session_pepper` is `null` from a
   * first sign-up (or alias spelling) with no locked row, so callers bind the
   * pre-recovery `null` epoch instead of reading a post-recovery pepper later.
   */
  accountLockedAtConsume: boolean;
};

/**
 * Verify and consume a magic link token atomically.
 *
 * If successful, the token is marked as consumed and cannot be used again.
 * The consume runs in one transaction with the account row locked
 * (`SELECT … FOR UPDATE`), the same row an account recovery updates to
 * rotate the pepper, so the captured pepper is exactly the one in force
 * when the proof was spent: a recovery that commits first deletes the
 * unspent token, and one that commits after cannot change the capture.
 */
export async function verifyAndConsumeMagicLinkToken(
  plaintextToken: string
): Promise<ConsumedMagicLinkToken | null> {
  const token_hash = hashMagicLinkToken(plaintextToken);

  return db.transaction(async tx => {
    // Lock order must match `resetAccountToMagicLink` (`account -> token`) so
    // a concurrent magic-link sign-in and account recovery serialize instead of
    // deadlocking (40P01). Peek the token's email without locking first, lock
    // the account row `FOR UPDATE`, then execute the conditional consume.
    const [candidate] = await tx
      .select({ email: magic_link_tokens.email })
      .from(magic_link_tokens)
      .where(
        and(
          eq(magic_link_tokens.token_hash, token_hash),
          eq(magic_link_tokens.purpose, MAGIC_LINK_TOKEN_PURPOSE.magicLink),
          isNull(magic_link_tokens.consumed_at),
          sql`${magic_link_tokens.expires_at} > NOW()`
        )
      )
      .limit(1);

    if (!candidate) {
      return null;
    }

    // The token names a delivered mailbox; the account row carries that
    // address in some case spelling, so lock it by its lowercased form —
    // one indexed row, never a whole mail domain. An alias spelling
    // (`+tag`, Gmail dots) of an existing account captures `null` like a
    // first sign-up: the issuer must then apply no pepper comparison, so
    // the pre-existing behaviour for those spellings is unchanged.
    const [account] = await tx
      .select({ web_session_pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .for('update')
      .where(eq(sql`lower(${kilocode_users.google_user_email})`, candidate.email.toLowerCase()))
      .limit(1);

    const result = await tx
      .update(magic_link_tokens)
      .set({ consumed_at: sql`NOW()` })
      .where(
        and(
          eq(magic_link_tokens.token_hash, token_hash),
          eq(magic_link_tokens.purpose, MAGIC_LINK_TOKEN_PURPOSE.magicLink),
          isNull(magic_link_tokens.consumed_at),
          sql`${magic_link_tokens.expires_at} > NOW()`
        )
      )
      .returning();

    if (!result[0]) {
      return null;
    }
    const token = MagicLinkToken.parse(result[0]);

    return {
      ...token,
      webSessionPepperAtConsume: account?.web_session_pepper ?? null,
      accountLockedAtConsume: account !== undefined,
    };
  });
}

/**
 * Create a 6-digit email sign-in code. Since a 6-digit code has low entropy,
 * only one live (unconsumed) code is allowed per email at a time: any prior
 * unconsumed rows for the email are deleted before inserting the new one.
 *
 * The stored hash is an HMAC keyed by the server secret, so a database leak
 * does not permit offline enumeration of the six-digit code space.
 *
 * A random opaque challenge_id is generated alongside the code. The client
 * must present it when verifying, so that attempts against challenge A do
 * not spend challenge B's budget.
 *
 * The code is bound to the address it is delivered to: the trimmed, lowercased
 * address including any `+` suffix and Gmail dots. Only that address can redeem
 * it, so a delivery to an alias of another address authenticates the alias and
 * never the account that address belongs to.
 */
export async function createSignInCode(
  email: string,
  options?: {
    decoy?: boolean;
    purpose?: EmailCodePurpose;
    tx?: DrizzleTransaction;
    challengeId?: string;
  }
): Promise<{ code: string; challengeId: string }> {
  const purpose = options?.purpose ?? MAGIC_LINK_TOKEN_PURPOSE.signInCode;
  const codeEmail = getDeliveredEmailAddress(email);
  const code = String(randomInt(0, 10 ** EMAIL_VERIFICATION_CODE_LENGTH)).padStart(
    EMAIL_VERIFICATION_CODE_LENGTH,
    '0'
  );
  // A decoy row carries the normal attempt budget for its challenge but
  // stores a random digest no presented six-digit code can ever hash to:
  // the `decoy:` prefix keeps it structurally distinct from every keyed
  // HMAC of a real code, so the undispatched code stays unredeemable while
  // wrong guesses still spend the shared budget exactly like a real row.
  const token_hash = options?.decoy
    ? `decoy:${createHash('sha256').update(randomBytes(32)).digest('hex')}`
    : await hashSignInCode(codeEmail, code, purpose);
  const challengeId = options?.challengeId ?? randomUUID();
  const expires_at = new Date(Date.now() + SIGN_IN_CODE_EXPIRY_MINUTES * 60 * 1000).toISOString();

  const insert = async (tx: DrizzleTransaction) => {
    await lockSignInCodeEmail(tx, codeEmail, purpose);
    await tx.delete(magic_link_tokens).where(signInCodeRowWhere({ codeEmail, purpose }));
    await tx.insert(magic_link_tokens).values({
      token_hash,
      email: codeEmail,
      expires_at,
      purpose,
      challenge_id: challengeId,
    });
  };

  if (options?.tx) {
    await insert(options.tx);
  } else {
    await db.transaction(insert);
  }

  return { code, challengeId };
}

/**
 * Look up the active purpose of a specific challenge row within an allowlist of
 * purposes. Used during expand rollouts so legacy clients' `sign_in_code`
 * challenges continue to resolve cleanly without double-spending attempts.
 */
async function findEmailCodeChallengePurposeIn(
  executor: DrizzleConnection,
  codeEmail: string,
  challengeId: string,
  allowedPurposes: readonly EmailCodePurpose[]
): Promise<EmailCodePurpose | null> {
  if (allowedPurposes.length === 0) return null;
  const [row] = await executor
    .select({ purpose: magic_link_tokens.purpose })
    .from(magic_link_tokens)
    .where(
      and(
        eq(magic_link_tokens.email, codeEmail),
        eq(magic_link_tokens.challenge_id, challengeId),
        inArray(magic_link_tokens.purpose, [...allowedPurposes]),
        isNull(magic_link_tokens.consumed_at),
        sql`${magic_link_tokens.expires_at} > NOW()`
      )
    )
    .limit(1);
  if (!row) return null;
  return allowedPurposes.find(purpose => purpose === row.purpose) ?? null;
}

export async function findEmailCodeChallengePurpose(
  email: string,
  challengeId: string,
  allowedPurposes: readonly EmailCodePurpose[]
): Promise<EmailCodePurpose | null> {
  return findEmailCodeChallengePurposeIn(
    db,
    getDeliveredEmailAddress(email),
    challengeId,
    allowedPurposes
  );
}

export type ReserveSignInCodeResult = 'ok' | 'invalid' | 'too_many_attempts' | 'in_progress';

/**
 * Reserve a sign-in code for settlement. Does not consume the code.
 * A failed settlement must call releaseSignInCode so the code stays usable.
 *
 * Challenge verification counts in attempts; compatibility verification counts
 * in legacy_attempts. The two allowances are independent: a caller who knows
 * only the victim's email must not lock out the challenge holder's code, so
 * legacy guesses never spend the challenge allowance (and vice versa).
 *
 * Returns 'ok' when the code is reserved, 'invalid' for a wrong/expired/consumed
 * code, 'too_many_attempts' when the attempt budget is exhausted, and
 * 'in_progress' when another caller already holds the reservation.
 */
async function reserveSignInCodeLocked(
  tx: DrizzleTransaction,
  email: string,
  code: string,
  challengeId: string | undefined,
  purpose: EmailCodePurpose
): Promise<ReserveSignInCodeResult> {
  const codeEmail = getDeliveredEmailAddress(email);
  const attemptsKey = challengeId ? 'attempts' : 'legacy_attempts';
  const attemptsColumn = magic_link_tokens[attemptsKey];
  const token_hash = await hashSignInCode(codeEmail, code, purpose);

  const [row] = await tx
    .select()
    .from(magic_link_tokens)
    .for('update')
    .where(
      signInCodeRowWhere({
        codeEmail,
        challengeId,
        purpose,
        clauses: [sql`${magic_link_tokens.expires_at} > NOW()`],
      })
    )
    .limit(1);

  if (!row) {
    return 'invalid';
  }

  // Challenge-bound redemption enforces only `attempts`, so legacy guesses
  // without a challengeId can never lock out the real challenge holder.
  // Legacy redemption enforces both `legacy_attempts` and `attempts` so a
  // code already exhausted by the challenge holder cannot be redeemed via
  // legacy mode either.
  if (
    row.attempts >= SIGN_IN_CODE_MAX_ATTEMPTS ||
    (!challengeId && row.legacy_attempts >= SIGN_IN_CODE_MAX_ATTEMPTS)
  ) {
    return 'too_many_attempts';
  }

  const isCandidateCode = row.token_hash === token_hash;

  if (isCandidateCode) {
    const reserved = await tx
      .update(magic_link_tokens)
      .set({
        reserved_until: sql`NOW() + interval '${sql.raw(String(SIGN_IN_CODE_RESERVATION_MINUTES))} minutes'`,
      })
      .where(
        signInCodeWhere({
          codeEmail,
          tokenHash: token_hash,
          challengeId,
          purpose,
          clauses: [
            sql`${magic_link_tokens.expires_at} > NOW()`,
            sql`${magic_link_tokens.attempts} < ${SIGN_IN_CODE_MAX_ATTEMPTS}`,
            ...(!challengeId
              ? [sql`${magic_link_tokens.legacy_attempts} < ${SIGN_IN_CODE_MAX_ATTEMPTS}`]
              : []),
            sql`(${magic_link_tokens.reserved_until} IS NULL OR ${magic_link_tokens.reserved_until} < NOW())`,
          ],
        })
      )
      .returning();

    if (reserved[0]) {
      return 'ok';
    }

    if (row.reserved_until && new Date(row.reserved_until) > new Date()) {
      return 'in_progress';
    }
    return 'invalid';
  }

  const attemptGuard = sql`${attemptsColumn} < ${SIGN_IN_CODE_MAX_ATTEMPTS}`;

  await tx
    .update(magic_link_tokens)
    .set({ [attemptsKey]: sql`${attemptsColumn} + 1` })
    .where(signInCodeRowWhere({ codeEmail, challengeId, purpose, clauses: [attemptGuard] }));

  // ponytail: remove legacy counter and no-challenge path when
  // native_signin_code_legacy_no_challenge_count drains to 0 for
  // 7 consecutive days — all shipped clients must send a challengeId.
  if (!challengeId) {
    captureMessage('native_signin_code_legacy_no_challenge_count: 1');
  }

  return 'invalid';
}

export async function reserveSignInCode(
  email: string,
  code: string,
  challengeId?: string,
  purpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode
): Promise<ReserveSignInCodeResult> {
  const codeEmail = getDeliveredEmailAddress(email);
  return db.transaction(async tx => {
    await lockSignInCodeEmail(tx, codeEmail, purpose);
    return reserveSignInCodeLocked(tx, email, code, challengeId, purpose);
  });
}

/**
 * Resolve the active challenge purpose and reserve the code in one locked
 * transaction, so the purpose cannot change between the lookup and the row
 * lock. Returns `invalid` when no allowed purpose has an active row, without
 * touching rows outside the allowlist.
 */
export async function reserveSignInCodeForPurposes(
  email: string,
  code: string,
  challengeId: string,
  allowedPurposes: readonly EmailCodePurpose[]
): Promise<{ result: ReserveSignInCodeResult; purpose: EmailCodePurpose }> {
  if (allowedPurposes.length === 0) {
    return { result: 'invalid', purpose: MAGIC_LINK_TOKEN_PURPOSE.passkeyManagement };
  }

  const codeEmail = getDeliveredEmailAddress(email);
  const lockPurposes = [...new Set(allowedPurposes)].sort();

  return db.transaction(async tx => {
    for (const candidate of lockPurposes) {
      await lockSignInCodeEmail(tx, codeEmail, candidate);
    }
    const resolved = await findEmailCodeChallengePurposeIn(
      tx,
      codeEmail,
      challengeId,
      allowedPurposes
    );
    if (!resolved) {
      return { result: 'invalid', purpose: allowedPurposes[0] };
    }
    const result = await reserveSignInCodeLocked(tx, email, code, challengeId, resolved);
    return { result, purpose: resolved };
  });
}

/**
 * Marks a sign-in code consumed and clears its reservation, reporting the
 * outcome from the returned row count.
 *
 * `requireLiveReservation` selects the contract of the caller: commit demands
 * a reservation that has not lapsed, consume settles regardless, because the
 * caller is already settled and this only prevents a second settlement.
 */
async function settleSignInCode({
  email,
  code,
  challengeId,
  purpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode,
  requireLiveReservation,
  fromDb = db,
}: {
  email: string;
  code: string;
  challengeId?: string;
  purpose?: EmailCodePurpose;
  requireLiveReservation: boolean;
  fromDb?: DrizzleConnection;
}): Promise<boolean> {
  const codeEmail = getDeliveredEmailAddress(email);
  const tokenHash = await hashSignInCode(codeEmail, code, purpose);
  const settled = await fromDb
    .update(magic_link_tokens)
    .set({ consumed_at: sql`NOW()`, reserved_until: null })
    .where(
      signInCodeWhere({
        codeEmail,
        tokenHash,
        challengeId,
        purpose,
        // Settlement never lands after the code's own expiry, whatever the
        // reservation state: the lease check alone let a commit settle an
        // expired row after another request owned the lease.
        clauses: [
          sql`${magic_link_tokens.expires_at} > NOW()`,
          ...(requireLiveReservation ? [sql`${magic_link_tokens.reserved_until} > NOW()`] : []),
        ],
      })
    )
    .returning();

  return settled.length > 0;
}

/**
 * Commit a reserved sign-in code.
 * Must be called only after a successful settlement.
 */
export async function commitSignInCode(
  email: string,
  code: string,
  challengeId?: string,
  purpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  return settleSignInCode({
    email,
    code,
    challengeId,
    purpose,
    requireLiveReservation: true,
    fromDb,
  });
}

/**
 * Release a reserved sign-in code without consuming it or incrementing attempts.
 * A settlement failure is not a wrong guess — it must not cost the user an attempt.
 */
export async function releaseSignInCode(
  email: string,
  code: string,
  challengeId?: string,
  purpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode
): Promise<void> {
  const codeEmail = getDeliveredEmailAddress(email);
  const token_hash = await hashSignInCode(codeEmail, code, purpose);

  await db
    .update(magic_link_tokens)
    .set({ reserved_until: null })
    .where(signInCodeWhere({ codeEmail, tokenHash: token_hash, challengeId, purpose }));
}

/**
 * Consume a sign-in code unconditionally, regardless of reservation status.
 * Used when the reservation lapsed between settlement and commit — the user
 * is legitimately settled and this prevents a second settlement with the same code.
 */
export async function consumeSignInCode(
  email: string,
  code: string,
  challengeId?: string,
  purpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode
): Promise<boolean> {
  return settleSignInCode({ email, code, challengeId, purpose, requireLiveReservation: false });
}

export async function deleteSignInCode(
  email: string,
  code: string,
  purpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.signInCode
): Promise<void> {
  const codeEmail = getDeliveredEmailAddress(email);
  const tokenHash = await hashSignInCode(codeEmail, code, purpose);
  await db.delete(magic_link_tokens).where(signInCodeWhere({ codeEmail, tokenHash, purpose }));
}

export function getMagicLinkUrl(
  { plaintext_token }: MagicLinkTokenWithPlaintext,
  callbackUrl?: string
): string {
  const url = new URL(`${NEXTAUTH_URL}/auth/verify-magic-link`);
  if (callbackUrl) {
    url.searchParams.set('callbackUrl', callbackUrl);
  }
  url.hash = new URLSearchParams({ token: plaintext_token }).toString();
  return url.toString();
}
