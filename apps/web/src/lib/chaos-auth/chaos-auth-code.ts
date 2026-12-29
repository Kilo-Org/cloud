import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, lte, sql } from 'drizzle-orm';
import { chaos_auth_codes } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';

export const CHAOS_AUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
export const CHAOS_AUTH_CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const CHAOS_AUTH_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const CHAOS_AUTH_CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
export const CHAOS_AUTH_CODE_TTL_MS = 60_000;

export type CreateChaosAuthCodeInput = {
  userId: string;
  audience: string;
  state: string;
  codeChallenge: string;
};

export type ConsumeChaosAuthCodeInput = {
  audience: string;
  code: string;
  codeVerifier: string;
};

/** The S256 PKCE challenge for `codeVerifier`. */
export function chaosAuthS256Challenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}

/** The stored key of a one-use code; the raw code never enters the database. */
export function hashChaosAuthCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/**
 * Mint a short-lived, single-use code bound to the signing-in subject, audience, browser state
 * and PKCE challenge. Expired rows for the same user are removed in the same transaction.
 */
export async function createChaosAuthCode(input: CreateChaosAuthCodeInput): Promise<string> {
  if (
    !CHAOS_AUTH_STATE_PATTERN.test(input.state) ||
    !CHAOS_AUTH_CODE_CHALLENGE_PATTERN.test(input.codeChallenge)
  ) {
    throw new Error('Invalid chaos auth code binding');
  }
  const code = randomBytes(32).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CHAOS_AUTH_CODE_TTL_MS);

  await db.transaction(async tx => {
    await tx
      .delete(chaos_auth_codes)
      .where(
        and(
          eq(chaos_auth_codes.kilo_user_id, input.userId),
          lte(chaos_auth_codes.expires_at, now.toISOString())
        )
      );
    await tx.insert(chaos_auth_codes).values({
      code_hash: hashChaosAuthCode(code),
      kilo_user_id: input.userId,
      audience: input.audience,
      state: input.state,
      code_challenge: input.codeChallenge,
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
    });
  });

  return code;
}

/**
 * Atomically redeem a one-use code for its subject. The single `DELETE ... RETURNING` only
 * matches when the code hash, audience and S256 verifier challenge all match an unexpired row,
 * so a replay, a wrong verifier or audience, or a concurrent redemption cannot redeem twice.
 */
export async function consumeChaosAuthCode(
  input: ConsumeChaosAuthCodeInput
): Promise<{ userId: string } | null> {
  if (
    !CHAOS_AUTH_CODE_PATTERN.test(input.code) ||
    !CHAOS_AUTH_CODE_VERIFIER_PATTERN.test(input.codeVerifier)
  ) {
    return null;
  }
  const [row] = await db
    .delete(chaos_auth_codes)
    .where(
      and(
        eq(chaos_auth_codes.code_hash, hashChaosAuthCode(input.code)),
        eq(chaos_auth_codes.audience, input.audience),
        eq(chaos_auth_codes.code_challenge, chaosAuthS256Challenge(input.codeVerifier)),
        sql`${chaos_auth_codes.expires_at} > now()`
      )
    )
    .returning({ userId: chaos_auth_codes.kilo_user_id });
  return row ?? null;
}
