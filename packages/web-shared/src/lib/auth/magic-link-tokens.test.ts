import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  createMagicLinkToken,
  createSignInCode,
  consumeSignInCode,
  commitSignInCode,
  deleteSignInCode,
  findEmailCodeChallengePurpose,
  getMagicLinkUrl,
  releaseSignInCode,
  reserveSignInCode,
  reserveSignInCodeForPurposes,
  SIGN_IN_CODE_EXPIRY_MINUTES,
  SIGN_IN_CODE_MAX_ATTEMPTS,
  verifyAndConsumeMagicLinkToken,
} from './magic-link-tokens';
import {
  EMAIL_CODE_POLICY_DEFAULTS,
  EMAIL_CODE_PURPOSES,
  MAGIC_LINK_TOKEN_PURPOSES,
  NORMALIZED_EMAIL_CODE_PURPOSES,
} from './email-code-policy';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { sql, eq, and, isNull } from 'drizzle-orm';
import { kilocode_users, magic_link_tokens } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createHash, createHmac } from 'crypto';
import { SecretUnavailableError } from '@kilocode/secrets-client';

/**
 * Reserve then immediately commit a sign-in code — the no-settlement shape the
 * production route no longer uses. Kept here so the reserve/commit/release
 * contract stays covered without shipping a caller-less wrapper.
 */
async function verifyAndConsumeSignInCode(
  email: string,
  code: string,
  challengeId?: string
): Promise<'ok' | 'invalid' | 'too_many_attempts'> {
  const result = await reserveSignInCode(email, code, challengeId);
  if (result !== 'ok') {
    return result === 'in_progress' ? 'invalid' : result;
  }
  if (!(await commitSignInCode(email, code, challengeId))) {
    await releaseSignInCode(email, code, challengeId);
    return 'invalid';
  }
  return 'ok';
}

describe('Magic Link Tokens', () => {
  it('derives shared purpose labels and policy thresholds from one canonical source', () => {
    expect(MAGIC_LINK_TOKEN_PURPOSES).toEqual([
      'magic_link',
      'sign_in_code',
      'data_export_download',
      'sign_in_method_change',
      'passkey_enrollment',
      'account_deletion',
      'account_link',
      'passkey_management',
    ]);
    expect(EMAIL_CODE_PURPOSES).toEqual([
      'sign_in_code',
      'account_deletion',
      'account_link',
      'passkey_management',
    ]);
    expect(NORMALIZED_EMAIL_CODE_PURPOSES).toEqual([
      'sign_in_method_change',
      'data_export_download',
    ]);
    expect(SIGN_IN_CODE_EXPIRY_MINUTES).toBe(EMAIL_CODE_POLICY_DEFAULTS.expiryMinutes);
    expect(SIGN_IN_CODE_MAX_ATTEMPTS).toBe(EMAIL_CODE_POLICY_DEFAULTS.maxFailedAttempts);
    expect(EMAIL_CODE_POLICY_DEFAULTS).toEqual({
      expiryMinutes: 10,
      maxFailedAttempts: 5,
      lockoutMinutes: 15,
      resendCooldownSeconds: 60,
      maxSendsPerHour: 5,
      reservationMinutes: 2,
    });
  });

  const testEmail = 'test@example.com';

  beforeEach(async () => {
    // Clean up test tokens before each test
    await db.execute(sql`DELETE FROM magic_link_tokens WHERE email = ${testEmail}`);
  });

  it('refuses both mint paths without a signer', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env });
    const priorRead = globalThis.__kilocodeServerSecretRead;
    delete process.env.NEXTAUTH_SECRET;
    globalThis.__kilocodeServerSecretRead = undefined;
    try {
      await expect(createMagicLinkToken(testEmail)).rejects.toThrow(
        'The Web token signer is not configured'
      );
      await expect(createSignInCode(testEmail)).rejects.toThrow(
        'The Web token signer is not configured'
      );
      expect(
        await db.select().from(magic_link_tokens).where(eq(magic_link_tokens.email, testEmail))
      ).toEqual([]);
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
      env.restore();
    }
  });

  it('stores a sign-in code HMAC using the exact selected signer bytes', async () => {
    const priorRead = globalThis.__kilocodeServerSecretRead;
    const selected = ' selected sign-in code signer fixture ';
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) => (name === 'NEXTAUTH_SECRET' ? selected : env),
        { fromSts: (name: string) => name === 'NEXTAUTH_SECRET' }
      )
    );
    try {
      const { code, challengeId } = await createSignInCode(testEmail);
      const tokenHash = createHmac('sha256', selected).update(`${testEmail}:${code}`).digest('hex');
      expect(
        await db.select().from(magic_link_tokens).where(eq(magic_link_tokens.email, testEmail))
      ).toEqual([expect.objectContaining({ challenge_id: challengeId, token_hash: tokenHash })]);
      await expect(verifyAndConsumeSignInCode(testEmail, code, challengeId)).resolves.toBe('ok');
    } finally {
      globalThis.__kilocodeServerSecretRead = priorRead;
    }
  });

  describe('createMagicLinkToken', () => {
    it.each([
      ['', 'missing'],
      [' \t ', 'missing'],
      ['denied', 'denied'],
    ])(
      'does not mint or store a token for an unusable selected signer (%j)',
      async (value, reason) => {
        const priorRead = globalThis.__kilocodeServerSecretRead;
        try {
          installServerSecretRead(
            Object.assign(
              async (name: string, env: string) => {
                if (name !== 'NEXTAUTH_SECRET') return env;
                if (value === 'denied') {
                  throw new SecretUnavailableError('denied', {
                    cause: new Error('private provider diagnostics'),
                  });
                }
                return value;
              },
              { fromSts: (name: string) => name === 'NEXTAUTH_SECRET' }
            )
          );
          const attempts = [createMagicLinkToken(testEmail), createSignInCode(testEmail)];
          await Promise.all(
            attempts.map(async attempt => {
              await expect(attempt).rejects.toMatchObject({
                name: 'SecretUnavailableError',
                reason,
              });
              await expect(attempt).rejects.not.toHaveProperty('cause');
            })
          );
          expect(
            await db.select().from(magic_link_tokens).where(eq(magic_link_tokens.email, testEmail))
          ).toEqual([]);
        } finally {
          globalThis.__kilocodeServerSecretRead = priorRead;
        }
      }
    );

    it('should create a magic link token with plaintext and hash', async () => {
      const result = await createMagicLinkToken(testEmail);

      expect(result).toBeDefined();
      expect(result.plaintext_token).toBeDefined();
      expect(result.token_hash).toBeDefined();
      expect(result.email).toBe(testEmail);
      expect(result.consumed_at).toBeNull();
      expect(result.expires_at).toBeDefined();
      expect(result.created_at).toBeDefined();

      // Verify plaintext token is 64 characters (32 bytes hex encoded)
      expect(result.plaintext_token).toHaveLength(64);

      // Verify token hash is 64 characters (SHA-256 hex encoded)
      expect(result.token_hash).toHaveLength(64);

      // Verify they are different
      expect(result.plaintext_token).not.toBe(result.token_hash);
    });

    it('should create tokens with future expiration', async () => {
      const result = await createMagicLinkToken(testEmail, 60);
      const expiresAt = new Date(result.expires_at);
      const now = new Date();

      // Should expire in approximately 60 minutes (1 hour)
      const minutesDiff = (expiresAt.getTime() - now.getTime()) / (1000 * 60);
      expect(minutesDiff).toBeGreaterThan(59.9);
      expect(minutesDiff).toBeLessThan(60.1);
    });

    it('should allow multiple tokens for the same email', async () => {
      const token1 = await createMagicLinkToken(testEmail);
      const token2 = await createMagicLinkToken(testEmail);

      expect(token1.plaintext_token).not.toBe(token2.plaintext_token);
      expect(token1.token_hash).not.toBe(token2.token_hash);
    });
  });

  describe('getMagicLinkUrl', () => {
    it('keeps the token in the fragment and the callback URL in the query', async () => {
      const token = await createMagicLinkToken(testEmail);
      const callbackUrl = '/users/after-sign-in?source=example#next';
      const url = new URL(getMagicLinkUrl(token, callbackUrl));

      expect(url.pathname).toBe('/auth/verify-magic-link');
      expect(new URLSearchParams(url.hash.slice(1)).get('token')).toBe(token.plaintext_token);
      expect(url.searchParams.get('callbackUrl')).toBe(callbackUrl);
      expect(url.search).not.toContain(token.plaintext_token);
      expect(url.searchParams.has('token')).toBe(false);
      expect(url.searchParams.has('email')).toBe(false);
      expect(url.toString()).not.toContain(encodeURIComponent(testEmail));
    });
  });

  describe('verifyAndConsumeMagicLinkToken', () => {
    it('should verify and consume a valid token', async () => {
      const created = await createMagicLinkToken(testEmail);
      const verified = await verifyAndConsumeMagicLinkToken(created.plaintext_token);

      expect(verified).toBeDefined();
      expect(verified?.email).toBe(testEmail);
      expect(verified?.consumed_at).toBeDefined();
      expect(verified?.token_hash).toBe(created.token_hash);
    });

    it('should return null for invalid token', async () => {
      const verified = await verifyAndConsumeMagicLinkToken('invalid-token-that-does-not-exist');
      expect(verified).toBeNull();
    });

    // The stored digest is a storage contract: rows written by earlier releases
    // hold the SHA-256 hex of the plaintext, so a change to the algorithm or the
    // encoding would strand every issued link. This row is inserted with a
    // literal digest computed outside the module.
    it('accepts a row stored with the SHA-256 hex of the plaintext', async () => {
      const plaintextToken = 'a'.repeat(64);
      const storedDigest = 'ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb';
      await db.insert(magic_link_tokens).values({
        token_hash: storedDigest,
        email: testEmail,
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        purpose: 'magic_link',
      });

      const verified = await verifyAndConsumeMagicLinkToken(plaintextToken);

      expect(verified?.token_hash).toBe(storedDigest);
      expect(verified?.consumed_at).not.toBeNull();
    });

    it('stores the SHA-256 hex of the issued plaintext', async () => {
      const created = await createMagicLinkToken(testEmail);
      const expectedDigest = createHash('sha256').update(created.plaintext_token).digest('hex');

      expect(created.token_hash).toBe(expectedDigest);
    });

    it('should not allow consuming the same token twice', async () => {
      const created = await createMagicLinkToken(testEmail);

      // First consumption should succeed
      const firstVerify = await verifyAndConsumeMagicLinkToken(created.plaintext_token);
      expect(firstVerify).toBeDefined();

      // Second consumption should fail
      const secondVerify = await verifyAndConsumeMagicLinkToken(created.plaintext_token);
      expect(secondVerify).toBeNull();
    });

    it('captures the web-session pepper in force at consume', async () => {
      const user = await insertTestUser({
        google_user_email: testEmail,
        web_session_pepper: 'pepper-at-consume',
      });
      try {
        const created = await createMagicLinkToken(testEmail);
        const verified = await verifyAndConsumeMagicLinkToken(created.plaintext_token);
        expect(verified?.webSessionPepperAtConsume).toBe('pepper-at-consume');
        expect(verified?.accountLockedAtConsume).toBe(true);

        // A later rotation (an account recovery) does not change the capture:
        // the issuer compares it against the current pepper and refuses.
        await db
          .update(kilocode_users)
          .set({ web_session_pepper: 'pepper-after-recovery' })
          .where(eq(kilocode_users.id, user.id));
        expect(verified?.webSessionPepperAtConsume).toBe('pepper-at-consume');
      } finally {
        await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
      }
    });

    it('distinguishes a locked existing account with a null pepper from an absent account', async () => {
      const user = await insertTestUser({
        google_user_email: testEmail,
        web_session_pepper: null,
      });
      try {
        const created = await createMagicLinkToken(testEmail);
        const verified = await verifyAndConsumeMagicLinkToken(created.plaintext_token);
        expect(verified?.webSessionPepperAtConsume).toBeNull();
        expect(verified?.accountLockedAtConsume).toBe(true);
      } finally {
        await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
      }
    });

    it('captures null when no account row exists for the mailbox', async () => {
      const created = await createMagicLinkToken(testEmail);
      const verified = await verifyAndConsumeMagicLinkToken(created.plaintext_token);
      expect(verified?.webSessionPepperAtConsume).toBeNull();
      expect(verified?.accountLockedAtConsume).toBe(false);
    });

    it('should not verify expired tokens', async () => {
      // Backdate both created_at and expires_at to satisfy check_expires_at_future (expires_at > created_at).
      const created = await createMagicLinkToken(testEmail);
      await db
        .update(magic_link_tokens)
        .set({
          created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          expires_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        })
        .where(eq(magic_link_tokens.token_hash, created.token_hash));

      const verified = await verifyAndConsumeMagicLinkToken(created.plaintext_token);
      expect(verified).toBeNull();
    });
  });

  describe('createSignInCode', () => {
    const rowFor = async (email: string) => {
      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, email));
      return rows[0];
    };

    it('returns a 6-digit zero-padded code, stores its hash, and returns a challenge ID', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);

      expect(code).toMatch(/^\d{6}$/);
      expect(challengeId).toBeDefined();
      expect(challengeId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );

      const row = await rowFor(testEmail);
      expect(row).toBeDefined();
      expect(row?.token_hash).not.toBe(
        createHash('sha256').update(`${testEmail}:${code}`).digest('hex')
      );
      expect(row?.purpose).toBe('sign_in_code');
      expect(row?.consumed_at).toBeNull();
      expect(row?.attempts).toBe(0);
      expect(row?.challenge_id).toBe(challengeId);
    });

    it('lowercases the email before hashing and storing', async () => {
      const mixedCaseEmail = 'Test@Example.com';
      await db.execute(sql`DELETE FROM magic_link_tokens WHERE email = ${testEmail}`);

      await createSignInCode(mixedCaseEmail);
      const row = await rowFor(testEmail);

      expect(row).toBeDefined();
      expect(row?.email).toBe(testEmail);
      expect(row?.purpose).toBe('sign_in_code');
    });

    it('binds the code to the address it was delivered to', async () => {
      const { code: firstCode, challengeId: firstChallenge } =
        await createSignInCode('te.st+first@gmail.com');
      const { code: secondCode, challengeId: secondChallenge } =
        await createSignInCode('test@gmail.com');

      // Both codes are live: a plus suffix and Gmail dots are part of the
      // identity, so neither verifies against the other address.
      expect(await verifyAndConsumeSignInCode('test@gmail.com', firstCode, firstChallenge)).toBe(
        'invalid'
      );
      expect(
        await verifyAndConsumeSignInCode('te.st+first@gmail.com', secondCode, secondChallenge)
      ).toBe('invalid');
      expect(
        await verifyAndConsumeSignInCode('te.st+first@gmail.com', firstCode, firstChallenge)
      ).toBe('ok');
    });

    it('keeps a plus suffix and dots on the stored address', async () => {
      const { code, challengeId } = await createSignInCode('Alias+News@Example.com');
      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, 'alias+news@example.com'));

      expect(rows).toHaveLength(1);
      expect(await verifyAndConsumeSignInCode('alias+news@example.com', code, challengeId)).toBe(
        'ok'
      );
    });

    it('sets an expiry approximately 10 minutes out', async () => {
      await createSignInCode(testEmail);
      const row = await rowFor(testEmail);
      const minutesDiff = (new Date(row!.expires_at).getTime() - Date.now()) / (1000 * 60);

      expect(minutesDiff).toBeGreaterThan(9.9);
      expect(minutesDiff).toBeLessThan(10.1);
    });

    it('deletes prior unconsumed rows for the email so only one code is live', async () => {
      await createSignInCode(testEmail);
      const { code: secondCode, challengeId: secondChallenge } = await createSignInCode(testEmail);

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));

      expect(rows).toHaveLength(1);
      expect(await verifyAndConsumeSignInCode(testEmail, secondCode, secondChallenge)).toBe('ok');
    });

    it('does not delete already-consumed rows for the email', async () => {
      const { code: firstCode, challengeId: firstChallenge } = await createSignInCode(testEmail);
      await verifyAndConsumeSignInCode(testEmail, firstCode, firstChallenge);

      await createSignInCode(testEmail);

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(rows).toHaveLength(2);
    });

    it('does not delete or select browser magic-link tokens', async () => {
      const magicLink = await createMagicLinkToken(testEmail);
      const { code, challengeId } = await createSignInCode(testEmail);

      expect(await verifyAndConsumeSignInCode(testEmail, code, challengeId)).toBe('ok');
      expect(await verifyAndConsumeMagicLinkToken(magicLink.plaintext_token)).not.toBeNull();
    });

    it('serializes concurrent issuance so only the newest code remains live', async () => {
      const [
        { code: firstCode, challengeId: firstChallenge },
        { code: secondCode, challengeId: secondChallenge },
      ] = await Promise.all([createSignInCode(testEmail), createSignInCode(testEmail)]);
      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(
          and(eq(magic_link_tokens.email, testEmail), eq(magic_link_tokens.purpose, 'sign_in_code'))
        );

      expect(rows).toHaveLength(1);
      const results = await Promise.all([
        verifyAndConsumeSignInCode(testEmail, firstCode, firstChallenge),
        verifyAndConsumeSignInCode(testEmail, secondCode, secondChallenge),
      ]);
      expect(results.toSorted()).toEqual(['invalid', 'ok']);
    });

    it('uses a caller-provided challenge ID and participates in the caller transaction', async () => {
      const challengeId = '00000000-0000-4000-8000-000000000001';
      const { code, challengeId: returnedChallengeId } = await createSignInCode(testEmail, {
        challengeId,
      });

      expect(returnedChallengeId).toBe(challengeId);
      const row = await rowFor(testEmail);
      expect(row?.challenge_id).toBe(challengeId);
      expect(await verifyAndConsumeSignInCode(testEmail, code, challengeId)).toBe('ok');
    });

    it('rolls back issued rows when the caller transaction fails', async () => {
      const challengeId = '00000000-0000-4000-8000-000000000002';
      await expect(
        db.transaction(async tx => {
          await createSignInCode(testEmail, { tx, challengeId });
          throw new Error('caller rolled back');
        })
      ).rejects.toThrow('caller rolled back');

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(rows).toEqual([]);
    });
  });

  describe('verifyAndConsumeSignInCode', () => {
    it('consumes a correct code and returns ok', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);

      const result = await verifyAndConsumeSignInCode(testEmail, code, challengeId);
      expect(result).toBe('ok');

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(rows[0]?.consumed_at).not.toBeNull();
    });

    it('is case-insensitive on email', async () => {
      const { code, challengeId } = await createSignInCode('Test@Example.com');
      const result = await verifyAndConsumeSignInCode('TEST@EXAMPLE.COM', code, challengeId);
      expect(result).toBe('ok');
    });

    it('increments attempts and returns invalid on wrong code', async () => {
      const { challengeId } = await createSignInCode(testEmail);

      const result = await verifyAndConsumeSignInCode(testEmail, '000000', challengeId);
      expect(result).toBe('invalid');

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(rows[0]?.attempts).toBe(1);
      expect(rows[0]?.consumed_at).toBeNull();
    });

    it('returns too_many_attempts on the 6th attempt even with the correct code', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      const wrongCode = code === '000000' ? '111111' : '000000';

      for (let i = 0; i < 5; i++) {
        const result = await verifyAndConsumeSignInCode(testEmail, wrongCode, challengeId);
        expect(result).toBe('invalid');
      }

      const result = await verifyAndConsumeSignInCode(testEmail, code, challengeId);
      expect(result).toBe('too_many_attempts');
    });

    it('never consumes a correct code once the attempt budget is exceeded (racing increments)', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      // Simulate concurrent wrong guesses racing the pre-check past the
      // budget: force attempts beyond the max directly.
      await db
        .update(magic_link_tokens)
        .set({ attempts: 6 })
        .where(eq(magic_link_tokens.email, testEmail));

      const result = await verifyAndConsumeSignInCode(testEmail, code, challengeId);
      expect(result).not.toBe('ok');
      expect(result).toBe('too_many_attempts');

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(rows[0]?.consumed_at).toBeNull();
    });

    it('legacy guesses never lock out a challenge-bound redemption', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      // An attacker who knows only the email spends the legacy allowance.
      await db
        .update(magic_link_tokens)
        .set({ legacy_attempts: 5 })
        .where(eq(magic_link_tokens.email, testEmail));

      // Legacy mode stays exhausted...
      expect(await reserveSignInCode(testEmail, code)).toBe('too_many_attempts');
      // ...while the challenge holder still redeems the valid code.
      const result = await reserveSignInCode(testEmail, code, challengeId);
      expect(result).toBe('ok');
    });

    it('five wrong challenge-less guesses block legacy redemption but not the challenge holder', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      const wrongCode = code === '000000' ? '111111' : '000000';

      for (let i = 0; i < 5; i++) {
        expect(await reserveSignInCode(testEmail, wrongCode)).toBe('invalid');
      }
      expect(await reserveSignInCode(testEmail, code)).toBe('too_many_attempts');

      const [row] = await db
        .select({
          attempts: magic_link_tokens.attempts,
          legacy_attempts: magic_link_tokens.legacy_attempts,
        })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(row).toEqual({ attempts: 0, legacy_attempts: 5 });

      expect(await reserveSignInCode(testEmail, code, challengeId)).toBe('ok');
    });

    it('decoy rows carry the normal budget but no presented code redeems', async () => {
      const { code, challengeId } = await createSignInCode(testEmail, { decoy: true });

      const wrongCode = code === '000000' ? '111111' : '000000';
      // Five wrong guesses spend the budget like a real challenge...
      for (let i = 0; i < 5; i++) {
        expect(await reserveSignInCode(testEmail, wrongCode, challengeId)).toBe('invalid');
      }
      // ...and neither the undispatched code nor any other now redeems.
      expect(await reserveSignInCode(testEmail, code, challengeId)).toBe('too_many_attempts');

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(rows[0]?.token_hash.startsWith('decoy:')).toBe(true);
      expect(rows[0]?.attempts).toBe(5);
      expect(rows[0]?.consumed_at).toBeNull();
    });

    it('never spends a challenge budget against a different delivered address', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      const wrongCode = code === '000000' ? '111111' : '000000';

      const result = await reserveSignInCode('other-' + testEmail, wrongCode, challengeId);
      expect(result).toBe('invalid');

      const rows = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(rows[0]?.attempts).toBe(0);
      expect(rows[0]?.legacy_attempts).toBe(0);
    });

    it('returns invalid for an expired code', async () => {
      // Directly insert an already-expired row since createSignInCode always
      // sets a 10-minute expiry. created_at is backdated too, to satisfy the
      // check_expires_at_future constraint (expires_at > created_at).
      const code = '123456';
      const token_hash = createHmac('sha256', await readNextAuthSecret())
        .update(`${testEmail}:${code}`)
        .digest('hex');
      await db.insert(magic_link_tokens).values({
        token_hash,
        email: testEmail,
        purpose: 'sign_in_code',
        created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        expires_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      });

      const result = await verifyAndConsumeSignInCode(testEmail, code);
      expect(result).toBe('invalid');
    });

    it('returns invalid for an already-consumed code', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      const first = await verifyAndConsumeSignInCode(testEmail, code, challengeId);
      expect(first).toBe('ok');

      const second = await verifyAndConsumeSignInCode(testEmail, code, challengeId);
      expect(second).toBe('invalid');
    });

    it('returns invalid when there is no code for the email', async () => {
      const result = await verifyAndConsumeSignInCode(testEmail, '123456');
      expect(result).toBe('invalid');
    });
  });

  describe('reserveSignInCode / commitSignInCode / releaseSignInCode', () => {
    it('reserves a code without consuming it', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);

      const result = await reserveSignInCode(testEmail, code, challengeId);
      expect(result).toBe('ok');

      const [row] = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(row?.consumed_at).toBeNull();
      expect(row?.reserved_until).not.toBeNull();
    });

    it('commits a reserved code', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      const reserveResult = await reserveSignInCode(testEmail, code, challengeId);
      expect(reserveResult).toBe('ok');

      const committed = await commitSignInCode(testEmail, code, challengeId);
      expect(committed).toBe(true);

      const [row] = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(row?.consumed_at).not.toBeNull();
    });

    it('releases a reserved code without incrementing attempts', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      await reserveSignInCode(testEmail, code, challengeId);

      // Verify a wrong guess does NOT increment attempts
      const [before] = await db
        .select({ attempts: magic_link_tokens.attempts })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(before?.attempts).toBe(0);

      await releaseSignInCode(testEmail, code, challengeId);

      const [after] = await db
        .select({
          attempts: magic_link_tokens.attempts,
          reserved_until: magic_link_tokens.reserved_until,
        })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(after?.attempts).toBe(0);
      expect(after?.reserved_until).toBeNull();
    });

    it('released code remains usable (failed settlement does not cost attempts)', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      await reserveSignInCode(testEmail, code, challengeId);
      await releaseSignInCode(testEmail, code, challengeId);

      // Code should be usable again
      const result = await reserveSignInCode(testEmail, code, challengeId);
      expect(result).toBe('ok');

      // And should not have any attempts consumed
      const [row] = await db
        .select({ attempts: magic_link_tokens.attempts })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(row?.attempts).toBe(0);
    });

    it('blocks a second reservation on the same code with in_progress', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);

      const first = await reserveSignInCode(testEmail, code, challengeId);
      expect(first).toBe('ok');

      const second = await reserveSignInCode(testEmail, code, challengeId);
      expect(second).toBe('in_progress');

      // The code remains unconsumed
      const [row] = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(row?.consumed_at).toBeNull();
    });

    it('two concurrent reservations yield exactly one ok', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);

      const results = await Promise.all([
        reserveSignInCode(testEmail, code, challengeId),
        reserveSignInCode(testEmail, code, challengeId),
      ]);
      const sorted = results.toSorted();
      expect(sorted).toEqual(['in_progress', 'ok']);
    });

    it('reservation becomes usable after expiry', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);

      await reserveSignInCode(testEmail, code, challengeId);

      // Force the reservation to expire
      await db
        .update(magic_link_tokens)
        .set({ reserved_until: new Date(Date.now() - 60_000).toISOString() })
        .where(eq(magic_link_tokens.email, testEmail));

      const result = await reserveSignInCode(testEmail, code, challengeId);
      expect(result).toBe('ok');
    });

    it('commitSignInCode fails after reservation expires', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      await reserveSignInCode(testEmail, code, challengeId);

      // Force the reservation to expire
      await db
        .update(magic_link_tokens)
        .set({ reserved_until: new Date(Date.now() - 60_000).toISOString() })
        .where(eq(magic_link_tokens.email, testEmail));

      const committed = await commitSignInCode(testEmail, code, challengeId);
      expect(committed).toBe(false);

      // Code should still be unconsumed
      const [row] = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(row?.consumed_at).toBeNull();
    });

    it('consumeSignInCode works without a reservation', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      await reserveSignInCode(testEmail, code, challengeId);

      // Force the reservation to expire
      await db
        .update(magic_link_tokens)
        .set({ reserved_until: new Date(Date.now() - 60_000).toISOString() })
        .where(eq(magic_link_tokens.email, testEmail));

      // consumeSignInCode should still work without a live reservation
      const consumed = await consumeSignInCode(testEmail, code, challengeId);
      expect(consumed).toBe(true);

      const [row] = await db
        .select()
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(row?.consumed_at).not.toBeNull();
    });

    it('consumeSignInCode prevents a second consume', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      await reserveSignInCode(testEmail, code, challengeId);

      const first = await consumeSignInCode(testEmail, code, challengeId);
      expect(first).toBe(true);

      const second = await consumeSignInCode(testEmail, code, challengeId);
      expect(second).toBe(false);
    });

    describe('challenge-keyed budget isolation', () => {
      it('reserves and counts attempts in one locked transaction', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        const wrongCode = code === '000000' ? '111111' : '000000';

        const results = await Promise.all(
          Array.from({ length: 20 }, () => reserveSignInCode(testEmail, wrongCode, challengeId))
        );

        const maxAttempts = 5;
        const invalid = results.filter(r => r === 'invalid').length;
        const tooMany = results.filter(r => r === 'too_many_attempts').length;
        expect(invalid).toBe(maxAttempts);
        expect(tooMany).toBe(20 - maxAttempts);
        expect(results.every(r => r === 'invalid' || r === 'too_many_attempts')).toBe(true);

        const [row] = await db
          .select({ attempts: magic_link_tokens.attempts })
          .from(magic_link_tokens)
          .where(
            and(
              eq(magic_link_tokens.email, testEmail),
              eq(magic_link_tokens.purpose, 'sign_in_code'),
              isNull(magic_link_tokens.consumed_at)
            )
          );
        expect(row?.attempts).toBe(maxAttempts);
      });

      it('five wrong guesses against challenge A do not spend challenge B budget', async () => {
        const { code: codeA, challengeId: challengeA } = await createSignInCode(testEmail);
        const { code: codeB, challengeId: challengeB } =
          await createSignInCode('other@example.com');

        // Spend challenge A's budget with wrong guesses.
        const wrongCode = codeA === '000000' ? '111111' : '000000';
        for (let i = 0; i < 5; i++) {
          const result = await reserveSignInCode(testEmail, wrongCode, challengeA);
          expect(result).toBe('invalid');
        }

        // Challenge A is now exhausted.
        const exhausted = await reserveSignInCode(testEmail, wrongCode, challengeA);
        expect(exhausted).toBe('too_many_attempts');

        // Challenge B is untouched — a wrong guess succeeds (returns 'invalid',
        // not 'too_many_attempts', and doesn't find a row since there's a
        // different challenge).
        const bResult = await reserveSignInCode('other@example.com', wrongCode, challengeB);
        expect(bResult).toBe('invalid');

        // The correct code for B still verifies through verifyAndConsumeSignInCode
        // using the challenge.
        const verifyResult = await verifyAndConsumeSignInCode(
          'other@example.com',
          codeB,
          challengeB
        );
        expect(verifyResult).toBe('ok');
      });

      it('commitSignInCode scoped to challenge', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        await reserveSignInCode(testEmail, code, challengeId);

        // Commit with the right challenge succeeds.
        const committed = await commitSignInCode(testEmail, code, challengeId);
        expect(committed).toBe(true);
      });

      it('commitSignInCode with wrong challenge fails', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        await reserveSignInCode(testEmail, code, challengeId);

        // Commit with a different challenge fails.
        const committed = await commitSignInCode(
          testEmail,
          code,
          '00000000-0000-0000-0000-000000000000'
        );
        expect(committed).toBe(false);

        // Code should still be unconsumed.
        const [row] = await db
          .select()
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row?.consumed_at).toBeNull();
      });

      it('releaseSignInCode scoped to challenge', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        await reserveSignInCode(testEmail, code, challengeId);

        await releaseSignInCode(testEmail, code, challengeId);

        const [row] = await db
          .select({
            reserved_until: magic_link_tokens.reserved_until,
          })
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row?.reserved_until).toBeNull();
      });

      it('consumeSignInCode scoped to challenge', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);

        const consumed = await consumeSignInCode(testEmail, code, challengeId);
        expect(consumed).toBe(true);

        const [row] = await db
          .select()
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row?.consumed_at).not.toBeNull();
      });

      it('challengeId is a UUID not derivable from the email or code', async () => {
        const first = await createSignInCode(testEmail);
        const second = await createSignInCode(testEmail);

        // Challenge IDs are unique across issuances.
        expect(first.challengeId).not.toBe(second.challengeId);
        // Challenge IDs are not the email.
        expect(first.challengeId).not.toBe(testEmail);
        // Challenge IDs are not the code.
        expect(first.challengeId).not.toBe(first.code);
      });

      it('settles a valid challenge', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        const wrongCode = code === '000000' ? '111111' : '000000';

        for (let i = 0; i < 5; i++) {
          expect(await reserveSignInCode(testEmail, wrongCode)).toBe('invalid');
        }

        expect(await reserveSignInCode(testEmail, code)).toBe('too_many_attempts');
        // The legacy allowance is spent, but the challenge holder still redeems.
        expect(await verifyAndConsumeSignInCode(testEmail, code, challengeId)).toBe('ok');
      });

      it('settles a valid compatibility code', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        const wrongCode = code === '000000' ? '111111' : '000000';

        for (let i = 0; i < 5; i++) {
          expect(await reserveSignInCode(testEmail, wrongCode, challengeId)).toBe('invalid');
        }

        expect(await reserveSignInCode(testEmail, code, challengeId)).toBe('too_many_attempts');
        expect(await verifyAndConsumeSignInCode(testEmail, code)).toBe('too_many_attempts');
      });

      it('serializes independent wrong-guess allowances per mode', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        const wrongCode = code === '000000' ? '111111' : '000000';

        // Phase 1: 10 concurrent legacy guesses serialize to 5 invalid + 5 exhausted
        // without touching the challenge allowance (`attempts` stays 0).
        const legacyResults = await Promise.all(
          Array.from({ length: 10 }, () => reserveSignInCode(testEmail, wrongCode))
        );
        expect(legacyResults.filter(result => result === 'invalid')).toHaveLength(5);
        expect(legacyResults.filter(result => result === 'too_many_attempts')).toHaveLength(5);

        const [afterLegacy] = await db
          .select({
            attempts: magic_link_tokens.attempts,
            legacy_attempts: magic_link_tokens.legacy_attempts,
            consumed_at: magic_link_tokens.consumed_at,
          })
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(afterLegacy).toEqual({ attempts: 0, legacy_attempts: 5, consumed_at: null });

        // Phase 2: 10 concurrent challenge guesses still receive their full independent
        // 5-guess allowance even after legacy is exhausted.
        const challengeResults = await Promise.all(
          Array.from({ length: 10 }, () => reserveSignInCode(testEmail, wrongCode, challengeId))
        );
        expect(challengeResults.filter(result => result === 'invalid')).toHaveLength(5);
        expect(challengeResults.filter(result => result === 'too_many_attempts')).toHaveLength(5);

        const [row] = await db
          .select({
            attempts: magic_link_tokens.attempts,
            legacy_attempts: magic_link_tokens.legacy_attempts,
            consumed_at: magic_link_tokens.consumed_at,
          })
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row).toEqual({ attempts: 5, legacy_attempts: 5, consumed_at: null });

        expect(await reserveSignInCode(testEmail, wrongCode, challengeId)).toBe(
          'too_many_attempts'
        );
        expect(await reserveSignInCode(testEmail, wrongCode)).toBe('too_many_attempts');
      });

      it('spends independent wrong-guess allowances per mode', async () => {
        const { code, challengeId } = await createSignInCode(testEmail);
        const wrongCode = code === '000000' ? '111111' : '000000';

        for (let i = 0; i < 3; i++) {
          expect(await reserveSignInCode(testEmail, wrongCode, challengeId)).toBe('invalid');
        }
        for (let i = 0; i < 2; i++) {
          expect(await reserveSignInCode(testEmail, wrongCode)).toBe('invalid');
        }

        const [row] = await db
          .select({
            attempts: magic_link_tokens.attempts,
            legacy_attempts: magic_link_tokens.legacy_attempts,
          })
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row).toEqual({ attempts: 3, legacy_attempts: 2 });

        // Neither allowance is spent, so the challenge holder still redeems.
        expect(await verifyAndConsumeSignInCode(testEmail, code, challengeId)).toBe('ok');
      });

      it('legacy no-challenge caller can settle a challenge-bound row by email', async () => {
        const { code } = await createSignInCode(testEmail);

        // The legacy email-keyed path finds the challenge-bearing row and
        // consumes it even though the client sends no challengeId.
        const result = await verifyAndConsumeSignInCode(testEmail, code);
        expect(result).toBe('ok');

        const [row] = await db
          .select({ consumed_at: magic_link_tokens.consumed_at })
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row?.consumed_at).not.toBeNull();
      });

      it('returns invalid for a challenge ID that matches no row', async () => {
        const { code } = await createSignInCode(testEmail);

        // Use a challenge ID that does not exist in the database.
        const result = await reserveSignInCode(
          testEmail,
          code,
          '00000000-0000-0000-0000-000000000000'
        );
        expect(result).toBe('invalid');

        // The existing row must remain untouched (no attempts, not consumed).
        const [row] = await db
          .select({
            attempts: magic_link_tokens.attempts,
            consumed_at: magic_link_tokens.consumed_at,
          })
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row?.attempts).toBe(0);
        expect(row?.consumed_at).toBeNull();
      });
      it('records compatibility attempts', async () => {
        const code = '999999';
        const token_hash = createHash('sha256').update(`${testEmail}:${code}`).digest('hex');
        await db.insert(magic_link_tokens).values({
          token_hash,
          email: testEmail,
          purpose: 'sign_in_code',
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          challenge_id: null,
        });

        const first = await reserveSignInCode(testEmail, '000000');
        expect(first).toBe('invalid');

        const [row] = await db
          .select({
            attempts: magic_link_tokens.attempts,
            legacy_attempts: magic_link_tokens.legacy_attempts,
          })
          .from(magic_link_tokens)
          .where(eq(magic_link_tokens.email, testEmail));
        expect(row).toEqual({ attempts: 0, legacy_attempts: 1 });
      });
    });
  });

  describe('reservation lapse — one account, one session', () => {
    it('with the same code, two sequential settle-attempts produce one consumed code', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);

      // First: reserve, then consume unconditionally (simulating a lapse)
      const firstReserve = await reserveSignInCode(testEmail, code, challengeId);
      expect(firstReserve).toBe('ok');

      await consumeSignInCode(testEmail, code, challengeId);

      // Second attempt: code should be consumed, so reserve returns 'invalid'
      const secondReserve = await reserveSignInCode(testEmail, code, challengeId);
      expect(secondReserve).toBe('invalid');
    });

    it('settles once, consumes after a lapse, and creates one session across two attempts', async () => {
      const { code, challengeId } = await createSignInCode(testEmail);
      const settledAccounts: string[] = [];
      const issuedSessions: string[] = [];

      // 1. Reserve the code.
      const reserve = await reserveSignInCode(testEmail, code, challengeId);
      expect(reserve).toBe('ok');

      // Settlement is idempotent for an existing account. Model the completed
      // settlement before the reservation lapses, as the native route does.
      settledAccounts.push(testEmail);

      // 2. Force the reservation to expire (simulate mid-settlement timeout).
      await db
        .update(magic_link_tokens)
        .set({ reserved_until: new Date(Date.now() - 60_000).toISOString() })
        .where(eq(magic_link_tokens.email, testEmail));

      // 3. Commit fails because the reservation has lapsed.
      const committed = await commitSignInCode(testEmail, code, challengeId);
      expect(committed).toBe(false);

      // Code must still be unconsumed (commit does not touch consumed_at on failure).
      const [afterCommit] = await db
        .select({ consumed_at: magic_link_tokens.consumed_at })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(afterCommit?.consumed_at).toBeNull();

      // 4. Consume unconditionally — the user is legitimately settled.
      const consumed = await consumeSignInCode(testEmail, code, challengeId);
      expect(consumed).toBe(true);
      issuedSessions.push(testEmail);

      // Code is now marked as consumed.
      const [afterConsume] = await db
        .select({ consumed_at: magic_link_tokens.consumed_at })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.email, testEmail));
      expect(afterConsume?.consumed_at).not.toBeNull();

      // 5. A second attempt cannot settle or issue another session.
      const secondReserve = await reserveSignInCode(testEmail, code, challengeId);
      expect(secondReserve).toBe('invalid');

      // The consumed code must not be re-usable.
      const secondConsume = await consumeSignInCode(testEmail, code, challengeId);
      expect(secondConsume).toBe(false);
      expect(settledAccounts).toEqual([testEmail]);
      expect(issuedSessions).toEqual([testEmail]);
    });
  });

  describe('deleteSignInCode', () => {
    it('deletes only the matching sign-in code', async () => {
      const magicLink = await createMagicLinkToken(testEmail);
      const { code, challengeId } = await createSignInCode(testEmail);

      await deleteSignInCode(testEmail, code);

      expect(await verifyAndConsumeSignInCode(testEmail, code, challengeId)).toBe('invalid');
      expect(await verifyAndConsumeMagicLinkToken(magicLink.plaintext_token)).not.toBeNull();
    });
  });

  describe('purpose isolation', () => {
    it('rejects cross-purpose redemption and keeps live codes isolated per purpose', async () => {
      const signIn = await createSignInCode(testEmail, { purpose: 'sign_in_code' });
      const deletion = await createSignInCode(testEmail, { purpose: 'account_deletion' });
      const link = await createSignInCode(testEmail, { purpose: 'account_link' });
      const passkey = await createSignInCode(testEmail, { purpose: 'passkey_management' });

      // Cross-purpose attempts must all fail.
      expect(
        await reserveSignInCode(testEmail, deletion.code, deletion.challengeId, 'sign_in_code')
      ).toBe('invalid');
      expect(await reserveSignInCode(testEmail, link.code, link.challengeId, 'sign_in_code')).toBe(
        'invalid'
      );
      expect(
        await reserveSignInCode(testEmail, passkey.code, passkey.challengeId, 'sign_in_code')
      ).toBe('invalid');
      expect(
        await reserveSignInCode(testEmail, signIn.code, signIn.challengeId, 'account_deletion')
      ).toBe('invalid');
      expect(
        await reserveSignInCode(testEmail, signIn.code, signIn.challengeId, 'account_link')
      ).toBe('invalid');
      expect(
        await reserveSignInCode(testEmail, signIn.code, signIn.challengeId, 'passkey_management')
      ).toBe('invalid');

      // Each code remains usable strictly under its own purpose.
      expect(
        await findEmailCodeChallengePurpose(testEmail, passkey.challengeId, [
          'passkey_management',
          'sign_in_code',
        ])
      ).toBe('passkey_management');
      expect(
        await findEmailCodeChallengePurpose(testEmail, deletion.challengeId, [
          'passkey_management',
          'sign_in_code',
        ])
      ).toBeNull();

      expect(
        await reserveSignInCode(testEmail, deletion.code, deletion.challengeId, 'account_deletion')
      ).toBe('ok');
      expect(
        await commitSignInCode(testEmail, deletion.code, deletion.challengeId, 'account_deletion')
      ).toBe(true);
      expect(await reserveSignInCode(testEmail, link.code, link.challengeId, 'account_link')).toBe(
        'ok'
      );
      expect(await commitSignInCode(testEmail, link.code, link.challengeId, 'account_link')).toBe(
        true
      );
      expect(
        await reserveSignInCode(testEmail, passkey.code, passkey.challengeId, 'passkey_management')
      ).toBe('ok');
      expect(
        await commitSignInCode(testEmail, passkey.code, passkey.challengeId, 'passkey_management')
      ).toBe(true);
      expect(
        await reserveSignInCode(testEmail, signIn.code, signIn.challengeId, 'sign_in_code')
      ).toBe('ok');
      expect(
        await commitSignInCode(testEmail, signIn.code, signIn.challengeId, 'sign_in_code')
      ).toBe(true);
    });

    it('returns invalid without touching a code when no purpose is allowed', async () => {
      const passkey = await createSignInCode(testEmail, { purpose: 'passkey_management' });

      const reserved = await reserveSignInCodeForPurposes(
        testEmail,
        passkey.code,
        passkey.challengeId,
        []
      );

      expect(reserved.result).toBe('invalid');
      expect(
        await reserveSignInCode(testEmail, passkey.code, passkey.challengeId, 'passkey_management')
      ).toBe('ok');
    });

    it('does not reserve a passkey management code when it is not allowed', async () => {
      const passkey = await createSignInCode(testEmail, { purpose: 'passkey_management' });

      const reserved = await reserveSignInCodeForPurposes(
        testEmail,
        passkey.code,
        passkey.challengeId,
        ['account_deletion', 'account_link']
      );

      expect(reserved.result).toBe('invalid');
      expect(
        await reserveSignInCode(testEmail, passkey.code, passkey.challengeId, 'passkey_management')
      ).toBe('ok');
    });
  });
});
