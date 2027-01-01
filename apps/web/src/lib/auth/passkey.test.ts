import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { and, eq, sql } from 'drizzle-orm';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  buildAuthenticationResponse,
  buildRegistrationResponse,
  createTestAuthenticator,
  type TestAuthenticator,
} from '@/tests/helpers/webauthn-test-authenticator';

import {
  kilocode_users,
  device_sessions,
  magic_link_tokens,
  passkey_challenges,
  passkey_credentials,
  passkey_management_authorizations,
  organization_memberships,
  organization_sso_domains,
  organizations,
  passkey_sign_in_tickets,
  uts_account_import_outbox,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';

import {
  createPasskeyEnrollmentCode,
  PasskeyEnrollmentCodeRefusedError,
  type PasskeyEnrollmentEmailCode,
} from './passkey-enrollment-email-code';

import {
  bindPasskeyManagementChallenge,
  consumePasskeyManagementAuthorization,
  mintPasskeyManagementAuthorization,
} from './passkey-management';

import {
  cleanupExpiredPasskeyRows,
  consumeSignInTicket,
  createAuthenticationOptions,
  createRegistrationOptions,
  createSignInTicket,
  deletePasskey,
  listPasskeysForUser,
  readSignInTicket,
  readSignInTicketWithUserAndSsoAuthority,
  renamePasskey,
  verifyAuthentication,
  verifyNativeRegistration,
  verifyRegistration,
  PasskeyVerificationError,
} from './passkey';

// The relying party the module reads from configuration. The fixtures must be
// signed for the same values or the library rejects them.
const rpId = new URL(NEXTAUTH_URL).hostname;

// `android:apk-key-hash` origins the native app presents. The release hashes
// are the unpadded base64url SHA-256 of the fingerprints published in
// `apps/web/public/.well-known/assetlinks.json`; the debug hash is the CI dev
// client's debug certificate, accepted only outside production.
const ANDROID_UPLOAD_ORIGIN = 'android:apk-key-hash:OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24hec';
const ANDROID_PLAY_SIGNING_ORIGIN =
  'android:apk-key-hash:iY7SytoBDXbRzrSYoUAN5FFC0-BHBwzOtg7L53M4nWs';
const ANDROID_DEBUG_ORIGIN = 'android:apk-key-hash:-sYXRdwJA3hvue3mKpYrOZ9zSPC7b4mbgzJmdZEDO5w';
const ANDROID_ORIGINS = [ANDROID_UPLOAD_ORIGIN, ANDROID_PLAY_SIGNING_ORIGIN, ANDROID_DEBUG_ORIGIN];

const userId = 'oauth/passkey-test-user';
const otherUserId = 'oauth/passkey-test-other-user';
const userEmail = 'passkey-test@example.com';
const SESSION_PEPPER = 'passkey-test-session-pepper';

async function expectRefusal(promise: Promise<unknown>, code: string): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (rejection: unknown) => rejection
  );
  expect(error).toBeInstanceOf(PasskeyVerificationError);
  expect((error as PasskeyVerificationError).code).toBe(code);
}

const ENROLLMENT_EMAILS: Record<string, string> = {
  [userId]: userEmail,
  [otherUserId]: 'passkey-test-other@example.com',
};

/** A fresh enrollment email code for the user's test browser session. */
async function enrollmentCode(kiloUserId: string = userId): Promise<PasskeyEnrollmentEmailCode> {
  const binding = {
    userId: kiloUserId,
    email: ENROLLMENT_EMAILS[kiloUserId],
    webSessionId: 'passkey-test-web-session',
  };
  await db
    .delete(magic_link_tokens)
    .where(
      and(
        eq(magic_link_tokens.email, binding.email),
        eq(magic_link_tokens.purpose, 'passkey_enrollment')
      )
    );
  const created = await createPasskeyEnrollmentCode(binding);
  if (created.status !== 'created') throw new Error(`no enrollment code: ${created.status}`);
  return { binding, emailCodeId: created.emailCodeId, code: created.code };
}

async function insertCredential(
  authenticator: TestAuthenticator,
  opts: { kiloUserId?: string; signCount?: number } = {}
): Promise<void> {
  await db.insert(passkey_credentials).values({
    kilo_user_id: opts.kiloUserId ?? userId,
    credential_id: authenticator.credentialId,
    public_key: isoBase64URL.fromBuffer(authenticator.cosePublicKey),
    sign_count: opts.signCount ?? 0,
  });
}

/**
 * Run `operation` with a temporary `NODE_ENV`. The module reads the value per
 * ceremony, so this is how the production-only gating of the debug Android
 * origin is exercised without a second process.
 */
async function withNodeEnv(nodeEnv: string, operation: () => Promise<void>): Promise<void> {
  const original = process.env.NODE_ENV;
  Object.defineProperty(process.env, 'NODE_ENV', {
    value: nodeEnv,
    writable: true,
    configurable: true,
  });
  try {
    await operation();
  } finally {
    Object.defineProperty(process.env, 'NODE_ENV', {
      value: original,
      writable: true,
      configurable: true,
    });
  }
}

describe('passkey', () => {
  beforeEach(async () => {
    await db
      .delete(passkey_sign_in_tickets)
      .where(eq(passkey_sign_in_tickets.kilo_user_id, userId));
    await db
      .delete(passkey_sign_in_tickets)
      .where(eq(passkey_sign_in_tickets.kilo_user_id, otherUserId));
    await db.delete(passkey_credentials).where(eq(passkey_credentials.kilo_user_id, userId));
    await db.delete(passkey_credentials).where(eq(passkey_credentials.kilo_user_id, otherUserId));
    await db.delete(passkey_challenges).where(eq(passkey_challenges.kilo_user_id, userId));
    await db.delete(passkey_challenges).where(eq(passkey_challenges.kilo_user_id, otherUserId));
    // Registration binds a credential only while the registering session's
    // pepper is still current on the user row.
    for (const id of [userId, otherUserId]) {
      await db
        .insert(kilocode_users)
        .values(defineTestUserInsert({ id, web_session_pepper: SESSION_PEPPER }))
        .onConflictDoUpdate({
          target: kilocode_users.id,
          set: { web_session_pepper: SESSION_PEPPER },
        });
    }
  });

  describe('createRegistrationOptions', () => {
    it('stores the challenge server-side and returns relying-party config', async () => {
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      expect(options.challenge).toHaveLength(43);
      expect(options.rp).toEqual({ id: rpId, name: 'Kilo Code' });
      expect(options.user.name).toBe(userEmail);
      expect(options.pubKeyCredParams).toEqual([
        { type: 'public-key', alg: -35 },
        { type: 'public-key', alg: -7 },
      ]);
      expect(options.user.id).toBe(
        isoBase64URL.fromBuffer(createHash('sha256').update(userId).digest())
      );
      // The library mirrors `residentKey: 'required'` into the deprecated
      // `requireResidentKey` flag.
      expect(options.authenticatorSelection).toEqual({
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'preferred',
      });

      const [stored] = await db
        .select()
        .from(passkey_challenges)
        .where(eq(passkey_challenges.id, challengeId));
      expect(stored).toBeDefined();
      expect(stored.challenge).toBe(options.challenge);
      expect(stored.kind).toBe('registration');
      expect(stored.kilo_user_id).toBe(userId);
      expect(stored.consumed_at).toBeNull();
      const ttlMinutes = (new Date(stored.expires_at).getTime() - Date.now()) / 60000;
      expect(ttlMinutes).toBeGreaterThan(4.9);
      expect(ttlMinutes).toBeLessThan(5.1);
    });

    it('excludes the credentials the user already registered', async () => {
      const authenticator = createTestAuthenticator();
      const first = await createRegistrationOptions(userId, userEmail);
      const credential = await verifyRegistration(
        userId,
        first.challengeId,
        buildRegistrationResponse(authenticator, { challenge: first.options.challenge }),
        SESSION_PEPPER,
        await enrollmentCode()
      );

      const second = await createRegistrationOptions(userId, userEmail);
      expect(second.options.excludeCredentials).toEqual([
        { id: credential.credential_id, transports: ['internal'], type: 'public-key' },
      ]);
    });
  });

  describe('verifyRegistration', () => {
    it('captures enrollment and exact removal without keeping an aborted removal', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      try {
        const authenticator = createTestAuthenticator();
        const { challengeId, options } = await createRegistrationOptions(userId, userEmail);
        const enrolled = await verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, { challenge: options.challenge }),
          SESSION_PEPPER,
          await enrollmentCode()
        );
        const marker = () =>
          db.query.uts_account_import_outbox.findFirst({
            where: eq(uts_account_import_outbox.user_id, userId),
          });
        const original = await marker();
        expect(original?.source_version).toBeGreaterThan(0);
        await expect(
          withWebAuthorityWriter(async tx => {
            expect(await deletePasskey(userId, enrolled.credential_id, tx)).not.toBeNull();
            throw new Error('abort removal');
          })
        ).rejects.toThrow('abort removal');
        expect(await marker()).toMatchObject({ source_version: original?.source_version });
        expect(await listPasskeysForUser(userId)).toHaveLength(1);

        await deletePasskey(userId, enrolled.credential_id);
        expect(await listPasskeysForUser(userId)).toHaveLength(0);
        expect((await marker())?.source_version).toBeGreaterThan(original?.source_version ?? 0);
        const queued = await db.query.uts_web_authority_outbox.findFirst({
          where: eq(uts_web_authority_outbox.subject, userId),
        });
        expect(queued).toMatchObject({
          kind: 'credential-removal',
          body: { credential: { kind: 'passkey', credential_id: enrolled.credential_id } },
        });
      } finally {
        env.restore();
        await clearUtsCopyFixtures([userId]);
      }
    });

    it('binds the credential to the authenticated user and stores the public key', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      const credential = await verifyRegistration(
        userId,
        challengeId,
        buildRegistrationResponse(authenticator, { challenge: options.challenge }),
        SESSION_PEPPER,
        await enrollmentCode()
      );

      expect(credential.kilo_user_id).toBe(userId);
      expect(credential.credential_id).toBe(authenticator.credentialId);
      expect(credential.public_key).toBe(isoBase64URL.fromBuffer(authenticator.cosePublicKey));
      expect(credential.sign_count).toBe(0);
      expect(credential.transports).toEqual(['internal']);
      expect(credential.device_type).toBe('singleDevice');
      expect(credential.backed_up).toBe(false);
      // A zeroed AAGUID names no authenticator, so the passkey stays unnamed.
      expect(credential.name).toBeNull();
    });

    it('refuses a credential id shorter than the passkey contract minimum', async () => {
      const authenticator = {
        ...createTestAuthenticator(),
        credentialId: isoBase64URL.fromBuffer(randomBytes(15)),
      };
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      await expectRefusal(
        verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, { challenge: options.challenge }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'VERIFICATION_FAILED'
      );

      expect(await listPasskeysForUser(userId)).toHaveLength(0);
    });

    it('names a new passkey after the authenticator its AAGUID lists', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      const credential = await verifyRegistration(
        userId,
        challengeId,
        buildRegistrationResponse(authenticator, {
          challenge: options.challenge,
          aaguid: Buffer.from('cb69481e8ff7403993ec0a2729a154a8', 'hex'),
        }),
        SESSION_PEPPER,
        await enrollmentCode()
      );

      expect(credential.aaguid).toBe('cb69481e-8ff7-4039-93ec-0a2729a154a8');
      expect(credential.name).toBe('YubiKey 5 Series');
    });

    it('refuses a response signed for a different challenge', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId } = await createRegistrationOptions(userId, userEmail);

      await expectRefusal(
        verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, { challenge: 'not-the-stored-challenge' }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'WRONG_CHALLENGE'
      );
    });

    it('refuses a replay after a successful registration', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);
      const response = buildRegistrationResponse(authenticator, {
        challenge: options.challenge,
      });

      await expect(
        verifyRegistration(userId, challengeId, response, SESSION_PEPPER, await enrollmentCode())
      ).resolves.toBeDefined();

      await expectRefusal(
        verifyRegistration(userId, challengeId, response, SESSION_PEPPER, await enrollmentCode()),
        'CHALLENGE_ALREADY_USED'
      );
    });

    it('refuses a second passkey with a code that already added one', async () => {
      const emailCode = await enrollmentCode();
      const first = await createRegistrationOptions(userId, userEmail);
      await verifyRegistration(
        userId,
        first.challengeId,
        buildRegistrationResponse(createTestAuthenticator(), {
          challenge: first.options.challenge,
        }),
        SESSION_PEPPER,
        emailCode
      );

      const second = await createRegistrationOptions(userId, userEmail);
      const refusal: unknown = await verifyRegistration(
        userId,
        second.challengeId,
        buildRegistrationResponse(createTestAuthenticator(), {
          challenge: second.options.challenge,
        }),
        SESSION_PEPPER,
        emailCode
      ).then(
        () => null,
        (error: unknown) => error
      );

      expect(refusal).toBeInstanceOf(PasskeyEnrollmentCodeRefusedError);
      expect((refusal as PasskeyEnrollmentCodeRefusedError).refusal).toEqual({ status: 'expired' });
      expect(await listPasskeysForUser(userId)).toHaveLength(1);
    });

    it('leaves the code unused when the insert transaction rolls back', async () => {
      const emailCode = await enrollmentCode();
      const taken = createTestAuthenticator();
      await insertCredential(taken, { kiloUserId: otherUserId });
      const refused = await createRegistrationOptions(userId, userEmail);
      await expectRefusal(
        verifyRegistration(
          userId,
          refused.challengeId,
          buildRegistrationResponse(taken, { challenge: refused.options.challenge }),
          SESSION_PEPPER,
          emailCode
        ),
        'VERIFICATION_FAILED'
      );

      const [row] = await db
        .select({ consumed_at: magic_link_tokens.consumed_at })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.challenge_id, emailCode.emailCodeId));
      expect(row?.consumed_at).toBeNull();

      const retry = await createRegistrationOptions(userId, userEmail);
      await expect(
        verifyRegistration(
          userId,
          retry.challengeId,
          buildRegistrationResponse(createTestAuthenticator(), {
            challenge: retry.options.challenge,
          }),
          SESSION_PEPPER,
          emailCode
        )
      ).resolves.toMatchObject({ kilo_user_id: userId });
    });

    it('refuses an expired challenge', async () => {
      const authenticator = createTestAuthenticator();
      const challengeId = randomUUID();
      const challenge = isoBase64URL.fromBuffer(randomBytes(32));
      await db.insert(passkey_challenges).values({
        id: challengeId,
        challenge,
        kind: 'registration',
        kilo_user_id: userId,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      });

      await expectRefusal(
        verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, { challenge }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'CHALLENGE_EXPIRED'
      );
    });

    it('refuses an unknown challenge id', async () => {
      const authenticator = createTestAuthenticator();

      await expectRefusal(
        verifyRegistration(
          userId,
          randomUUID(),
          buildRegistrationResponse(authenticator, { challenge: 'anything' }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'CHALLENGE_EXPIRED'
      );
    });

    it('refuses a response from another origin', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      await expectRefusal(
        verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, {
            challenge: options.challenge,
            origin: 'https://evil.example',
          }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'VERIFICATION_FAILED'
      );
    });

    it('refuses a response for another rpId', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      await expectRefusal(
        verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, {
            challenge: options.challenge,
            rpIdHash: createHash('sha256').update('api.kilo.ai').digest(),
          }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'VERIFICATION_FAILED'
      );
    });

    it('refuses a challenge minted for another user', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(otherUserId, userEmail);

      await expectRefusal(
        verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, { challenge: options.challenge }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'VERIFICATION_FAILED'
      );
    });

    it('refuses a credential id already bound to another user', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { kiloUserId: userId });

      const { challengeId, options } = await createRegistrationOptions(otherUserId, userEmail);
      await expectRefusal(
        verifyRegistration(
          otherUserId,
          challengeId,
          buildRegistrationResponse(authenticator, { challenge: options.challenge }),
          SESSION_PEPPER,
          await enrollmentCode(otherUserId)
        ),
        'VERIFICATION_FAILED'
      );

      const bound = await db
        .select({ kilo_user_id: passkey_credentials.kilo_user_id })
        .from(passkey_credentials)
        .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
      expect(bound).toEqual([{ kilo_user_id: userId }]);
    });
  });

  describe('createAuthenticationOptions', () => {
    it('stores an usernameless challenge with empty allowCredentials', async () => {
      const { challengeId, options } = await createAuthenticationOptions();

      expect(options.allowCredentials).toEqual([]);
      expect(options.userVerification).toBe('required');
      expect(options.rpId).toBe(rpId);
      expect(options.challenge).toHaveLength(43);

      const [stored] = await db
        .select()
        .from(passkey_challenges)
        .where(eq(passkey_challenges.id, challengeId));
      expect(stored).toBeDefined();
      expect(stored.challenge).toBe(options.challenge);
      expect(stored.kind).toBe('authentication');
      expect(stored.kilo_user_id).toBeNull();
    });
  });

  describe('verifyAuthentication', () => {
    it('signs in with a newly registered ES384 passkey', async () => {
      const authenticator = createTestAuthenticator(rpId, 'ES384');
      const registration = await createRegistrationOptions(userId, userEmail);
      const enrolled = await verifyRegistration(
        userId,
        registration.challengeId,
        buildRegistrationResponse(authenticator, { challenge: registration.options.challenge }),
        SESSION_PEPPER,
        await enrollmentCode()
      );
      expect(enrolled.credential_id).toBe(authenticator.credentialId);

      const { challengeId, options } = await createAuthenticationOptions();
      const { ticket } = await verifyAuthentication(
        challengeId,
        buildAuthenticationResponse(authenticator, {
          challenge: options.challenge,
          counter: 1,
          userHandle: isoBase64URL.toBuffer(registration.options.user.id),
        })
      );
      expect((await consumeSignInTicket(ticket))?.kilo_user_id).toBe(userId);
    });

    it('returns a ticket and advances the stored counter', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 1 });

      const { challengeId, options } = await createAuthenticationOptions();
      const { ticket } = await verifyAuthentication(
        challengeId,
        buildAuthenticationResponse(authenticator, {
          challenge: options.challenge,
          counter: 2,
          userHandle: createHash('sha256').update(userId).digest(),
        })
      );

      expect(ticket).toHaveLength(64);

      const [credential] = await db
        .select()
        .from(passkey_credentials)
        .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
      expect(credential.sign_count).toBe(2);
      expect(credential.last_used_at).not.toBeNull();

      const [ticketRow] = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.ticket_hash, sha256Hex(ticket)));
      expect(ticketRow).toBeDefined();
      expect(ticketRow.kilo_user_id).toBe(userId);
      expect(ticketRow.consumed_at).toBeNull();
    });

    it('refuses an assertion without user verification', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 1 });

      const { challengeId, options } = await createAuthenticationOptions();
      await expectRefusal(
        verifyAuthentication(
          challengeId,
          buildAuthenticationResponse(authenticator, {
            challenge: options.challenge,
            counter: 2,
            flags: 0x01,
            userHandle: createHash('sha256').update(userId).digest(),
          })
        ),
        'VERIFICATION_FAILED'
      );

      const [credential] = await db
        .select()
        .from(passkey_credentials)
        .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
      expect(credential.sign_count).toBe(1);
      const tickets = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.kilo_user_id, userId));
      expect(tickets).toHaveLength(0);
    });

    it('accepts an assertion presenting an empty userHandle', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 1 });

      const { challengeId, options } = await createAuthenticationOptions();
      const { ticket } = await verifyAuthentication(
        challengeId,
        buildAuthenticationResponse(authenticator, {
          challenge: options.challenge,
          counter: 2,
          userHandle: new Uint8Array(),
        })
      );

      expect((await consumeSignInTicket(ticket))?.kilo_user_id).toBe(userId);
    });

    it("refuses an assertion presenting another user's userHandle", async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 1 });

      const { challengeId, options } = await createAuthenticationOptions();
      await expectRefusal(
        verifyAuthentication(
          challengeId,
          buildAuthenticationResponse(authenticator, {
            challenge: options.challenge,
            counter: 2,
            userHandle: createHash('sha256').update(otherUserId).digest(),
          })
        ),
        'VERIFICATION_FAILED'
      );

      const [credential] = await db
        .select()
        .from(passkey_credentials)
        .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
      expect(credential.sign_count).toBe(1);
      const tickets = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.kilo_user_id, userId));
      expect(tickets).toHaveLength(0);
    });

    it('refuses a malformed non-empty userHandle', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator);

      const { challengeId, options } = await createAuthenticationOptions();
      const response = buildAuthenticationResponse(authenticator, {
        challenge: options.challenge,
        counter: 1,
      });
      await expectRefusal(
        verifyAuthentication(challengeId, {
          ...response,
          response: { ...response.response, userHandle: 'not-a-valid-user-handle' },
        }),
        'VERIFICATION_FAILED'
      );
    });

    it('mints only one ticket when concurrent assertions race with a nonzero counter', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 1 });

      const ceremonies = await Promise.all(
        Array.from({ length: 5 }, () => createAuthenticationOptions())
      );

      // Every assertion verifies against the stored counter of 1, so all of
      // them pass the "counter advanced" check before any write lands. Only the
      // compare-and-set that still matches the verified counter may mint.
      const attempts = await Promise.allSettled(
        ceremonies.map(ceremony =>
          verifyAuthentication(
            ceremony.challengeId,
            buildAuthenticationResponse(authenticator, {
              challenge: ceremony.options.challenge,
              counter: 2,
            })
          )
        )
      );

      expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toHaveLength(1);

      const tickets = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.kilo_user_id, userId));
      expect(tickets).toHaveLength(1);

      const [credential] = await db
        .select()
        .from(passkey_credentials)
        .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
      expect(credential.sign_count).toBe(2);
    });

    it('waits for revokeWebSessions to release its kilocode_users lock before minting a ticket', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 1 });

      const { challengeId, options } = await createAuthenticationOptions();
      const response = buildAuthenticationResponse(authenticator, {
        challenge: options.challenge,
        counter: 2,
        userHandle: createHash('sha256').update(userId).digest(),
      });

      const revocationGate = Promise.withResolvers<void>();
      const lockAcquired = Promise.withResolvers<number>();
      let revocationTx: Promise<void> | undefined;
      let verificationPromise: ReturnType<typeof verifyAuthentication> | undefined;
      try {
        // Hold revokeWebSessions's kilocode_users row lock in an uncommitted
        // transaction after it rotates the pepper and deletes unconsumed tickets.
        revocationTx = db.transaction(async tx => {
          const pidResult = await tx.execute<{ pid: number | string }>(
            sql`SELECT pg_backend_pid() AS pid`
          );
          const pid = Number(pidResult.rows[0]?.pid);
          await revokeWebSessions(userId, tx);
          lockAcquired.resolve(pid);
          await revocationGate.promise;
        });

        const revocationPid = await lockAcquired.promise;
        let verificationSettled = false;
        verificationPromise = verifyAuthentication(challengeId, response).finally(() => {
          verificationSettled = true;
        });

        // Wait deterministically on Postgres lock telemetry until
        // verifyAuthentication is blocked by revocationTx's kilocode_users lock
        // (or settles early when the lock is missing).
        const deadline = Date.now() + 5_000;
        let blockedByRevocation = false;
        while (!verificationSettled && !blockedByRevocation && Date.now() < deadline) {
          const waiters = await db.execute(
            sql`SELECT 1 FROM pg_stat_activity WHERE ${revocationPid} = ANY(pg_blocking_pids(pid))`
          );
          blockedByRevocation = waiters.rows.length > 0;
          if (!blockedByRevocation && !verificationSettled) {
            const { promise: backoff, resolve: resume } = Promise.withResolvers<void>();
            setTimeout(resume, 10);
            await backoff;
          }
        }

        expect(blockedByRevocation).toBe(true);
        expect(verificationSettled).toBe(false);

        const ticketsWhileBlocked = await db
          .select()
          .from(passkey_sign_in_tickets)
          .where(eq(passkey_sign_in_tickets.kilo_user_id, userId));
        expect(ticketsWhileBlocked).toHaveLength(0);
        const [credentialWhileBlocked] = await db
          .select()
          .from(passkey_credentials)
          .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
        expect(credentialWhileBlocked.sign_count).toBe(1);

        revocationGate.resolve();
        await revocationTx;

        const { ticket } = await verificationPromise;
        expect(ticket).toHaveLength(64);

        const consumed = await consumeSignInTicket(ticket);
        expect(consumed?.kilo_user_id).toBe(userId);
        const [currentUser] = await db
          .select({ web_session_pepper: kilocode_users.web_session_pepper })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, userId));
        expect(consumed?.webSessionPepperAtConsume).toBe(currentUser?.web_session_pepper);

        const [credentialAfter] = await db
          .select()
          .from(passkey_credentials)
          .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
        expect(credentialAfter.sign_count).toBe(2);
      } finally {
        revocationGate.resolve();
        await revocationTx?.catch(() => undefined);
        await verificationPromise?.catch(() => undefined);
      }
    });

    it('refuses an unknown credential', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createAuthenticationOptions();

      await expectRefusal(
        verifyAuthentication(
          challengeId,
          buildAuthenticationResponse(authenticator, {
            challenge: options.challenge,
            counter: 1,
          })
        ),
        'UNKNOWN_CREDENTIAL'
      );
    });

    it('refuses a response signed for a different challenge', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator);

      const { challengeId } = await createAuthenticationOptions();

      await expectRefusal(
        verifyAuthentication(
          challengeId,
          buildAuthenticationResponse(authenticator, {
            challenge: 'not-the-stored-challenge',
            counter: 1,
          })
        ),
        'WRONG_CHALLENGE'
      );
    });

    it('refuses a replay of a challenge that already succeeded', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator);

      const { challengeId, options } = await createAuthenticationOptions();
      const response = buildAuthenticationResponse(authenticator, {
        challenge: options.challenge,
        counter: 1,
      });

      await expect(verifyAuthentication(challengeId, response)).resolves.toEqual({
        ticket: expect.any(String),
      });

      await expectRefusal(verifyAuthentication(challengeId, response), 'CHALLENGE_ALREADY_USED');
    });

    it('refuses a signature counter that did not advance', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 5 });

      const { challengeId, options } = await createAuthenticationOptions();

      await expectRefusal(
        verifyAuthentication(
          challengeId,
          buildAuthenticationResponse(authenticator, {
            challenge: options.challenge,
            counter: 5,
          })
        ),
        'VERIFICATION_FAILED'
      );
    });

    it('refuses an assertion from another origin', async () => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator);

      const { challengeId, options } = await createAuthenticationOptions();

      await expectRefusal(
        verifyAuthentication(
          challengeId,
          buildAuthenticationResponse(authenticator, {
            challenge: options.challenge,
            counter: 1,
            origin: 'https://evil.example',
          })
        ),
        'VERIFICATION_FAILED'
      );
    });
  });

  describe('Android app origins', () => {
    it.each(ANDROID_ORIGINS)('accepts a registration response with origin %s', async origin => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      const credential = await verifyRegistration(
        userId,
        challengeId,
        buildRegistrationResponse(authenticator, { challenge: options.challenge, origin }),
        SESSION_PEPPER,
        await enrollmentCode()
      );

      expect(credential.credential_id).toBe(authenticator.credentialId);
      expect(credential.kilo_user_id).toBe(userId);
    });

    it.each(ANDROID_ORIGINS)('accepts an authentication response with origin %s', async origin => {
      const authenticator = createTestAuthenticator();
      await insertCredential(authenticator, { signCount: 1 });

      const { challengeId, options } = await createAuthenticationOptions();
      const { ticket } = await verifyAuthentication(
        challengeId,
        buildAuthenticationResponse(authenticator, {
          challenge: options.challenge,
          counter: 2,
          origin,
        })
      );

      expect(ticket).toHaveLength(64);
    });

    it('refuses an Android origin that is not an accepted certificate', async () => {
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      await expectRefusal(
        verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, {
            challenge: options.challenge,
            origin: 'android:apk-key-hash:not-a-registered-certificate',
          }),
          SESSION_PEPPER,
          await enrollmentCode()
        ),
        'VERIFICATION_FAILED'
      );
    });

    it('refuses the Android debug origin in production', async () => {
      await withNodeEnv('production', async () => {
        const authenticator = createTestAuthenticator();
        const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

        await expectRefusal(
          verifyRegistration(
            userId,
            challengeId,
            buildRegistrationResponse(authenticator, {
              challenge: options.challenge,
              origin: ANDROID_DEBUG_ORIGIN,
            }),
            SESSION_PEPPER,
            await enrollmentCode()
          ),
          'VERIFICATION_FAILED'
        );
      });
    });

    it('still accepts a release origin in production', async () => {
      await withNodeEnv('production', async () => {
        const authenticator = createTestAuthenticator();
        const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

        const credential = await verifyRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, {
            challenge: options.challenge,
            origin: ANDROID_UPLOAD_ORIGIN,
          }),
          SESSION_PEPPER,
          await enrollmentCode()
        );

        expect(credential.credential_id).toBe(authenticator.credentialId);
      });
    });
  });

  describe('passkey management', () => {
    it('lists only the credentials of the requested user', async () => {
      const mine = createTestAuthenticator();
      const theirs = createTestAuthenticator();
      await insertCredential(mine, { kiloUserId: userId });
      await insertCredential(theirs, { kiloUserId: otherUserId });

      const list = await listPasskeysForUser(userId);
      expect(list.map(credential => credential.credential_id)).toEqual([mine.credentialId]);
    });

    it('deletes only a credential that belongs to the user', async () => {
      const mine = createTestAuthenticator();
      const theirs = createTestAuthenticator();
      await insertCredential(mine, { kiloUserId: userId });
      await insertCredential(theirs, { kiloUserId: otherUserId });

      expect(await deletePasskey(userId, theirs.credentialId)).toBeNull();
      expect(await deletePasskey(userId, mine.credentialId)).toMatchObject({
        id: expect.any(String),
      });

      const remaining = await db
        .select()
        .from(passkey_credentials)
        .where(eq(passkey_credentials.credential_id, theirs.credentialId));
      expect(remaining).toHaveLength(1);
    });

    it('retires live sign-in tickets when a passkey is deleted', async () => {
      const mine = createTestAuthenticator();
      await insertCredential(mine, { kiloUserId: userId });
      const ticket = await createSignInTicket(userId);

      await deletePasskey(userId, mine.credentialId);

      expect(await consumeSignInTicket(ticket)).toBeNull();
    });

    it('renames only a credential that belongs to the user', async () => {
      const mine = createTestAuthenticator();
      const theirs = createTestAuthenticator();
      await insertCredential(mine, { kiloUserId: userId });
      await insertCredential(theirs, { kiloUserId: otherUserId });

      expect(await renamePasskey(userId, theirs.credentialId, 'not mine')).toBeNull();

      const renamed = await renamePasskey(userId, mine.credentialId, 'YubiKey 5C');
      expect(renamed?.name).toBe('YubiKey 5C');
    });
  });

  describe('sign-in tickets', () => {
    it('stores only a hash and is single-use', async () => {
      const ticket = await createSignInTicket(userId);

      const rows = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.kilo_user_id, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0].ticket_hash).toBe(sha256Hex(ticket));
      expect(rows[0].ticket_hash).not.toBe(ticket);

      const ttlMinutes = (new Date(rows[0].expires_at).getTime() - Date.now()) / 60000;
      expect(ttlMinutes).toBeGreaterThan(1.9);
      expect(ttlMinutes).toBeLessThan(2.1);

      const consumed = await consumeSignInTicket(ticket);
      expect(consumed?.kilo_user_id).toBe(userId);
      expect(await consumeSignInTicket(ticket)).toBeNull();
    });

    it('reads a ticket without redeeming it', async () => {
      const ticket = await createSignInTicket(userId);

      const first = await readSignInTicket(ticket);
      const second = await readSignInTicket(ticket);
      expect(first?.kilo_user_id).toBe(userId);
      expect(second?.kilo_user_id).toBe(userId);

      const rows = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.ticket_hash, sha256Hex(ticket)));
      expect(rows).toHaveLength(1);
      expect(rows[0].consumed_at).toBeNull();

      const consumed = await consumeSignInTicket(ticket);
      expect(consumed?.kilo_user_id).toBe(userId);
      expect(await consumeSignInTicket(ticket)).toBeNull();
      expect(await readSignInTicket(ticket)).toBeNull();
    });

    it('reads the ticket, its user, and live SSO authority in one joined read', async () => {
      const domain = `${randomUUID()}.example.com`;
      const email = `passkey-sso@${domain}`;
      const [previousUser] = await db
        .select({ google_user_email: kilocode_users.google_user_email })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId));
      await db
        .update(kilocode_users)
        .set({ google_user_email: email })
        .where(eq(kilocode_users.id, userId));
      const organization = await createTestOrganization(`Passkey SSO ${domain}`, userId, 0);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain,
      });
      try {
        const ticket = await createSignInTicket(userId);

        const resolved = await readSignInTicketWithUserAndSsoAuthority(ticket);

        expect(resolved?.ticket.kilo_user_id).toBe(userId);
        expect(resolved?.user?.id).toBe(userId);
        expect(resolved?.user?.google_user_email).toBe(email);
        expect(resolved?.ssoAuthority).toEqual({
          status: 'required',
          domain,
          sourceOrganizationId: organization.id,
          workosOrganizationId: null,
        });
      } finally {
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, organization.id));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, organization.id));
        await db.delete(organizations).where(eq(organizations.id, organization.id));
        await db
          .update(kilocode_users)
          .set({ google_user_email: previousUser?.google_user_email ?? userEmail })
          .where(eq(kilocode_users.id, userId));
      }
    });

    it('reads a ticket whose user row was deleted with a null user', async () => {
      const missingUserId = `missing-${randomUUID()}`;
      try {
        const ticket = await createSignInTicket(missingUserId);

        const resolved = await readSignInTicketWithUserAndSsoAuthority(ticket);

        expect(resolved?.ticket.kilo_user_id).toBe(missingUserId);
        expect(resolved?.user).toBeNull();
        expect(resolved?.ssoAuthority).toBeUndefined();
        expect(await consumeSignInTicket(ticket)).not.toBeNull();
      } finally {
        await db
          .delete(passkey_sign_in_tickets)
          .where(eq(passkey_sign_in_tickets.kilo_user_id, missingUserId));
      }
    });

    it('leaves gmail tickets to the live resolver without a preloaded authority', async () => {
      const email = `passkey-${randomUUID()}@gmail.com`;
      const [previousUser] = await db
        .select({ google_user_email: kilocode_users.google_user_email })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId));
      await db
        .update(kilocode_users)
        .set({ google_user_email: email })
        .where(eq(kilocode_users.id, userId));
      try {
        const ticket = await createSignInTicket(userId);

        const resolved = await readSignInTicketWithUserAndSsoAuthority(ticket);

        expect(resolved?.user?.google_user_email).toBe(email);
        expect(resolved?.ssoAuthority).toBeUndefined();
      } finally {
        await db
          .update(kilocode_users)
          .set({ google_user_email: previousUser?.google_user_email ?? userEmail })
          .where(eq(kilocode_users.id, userId));
      }
    });

    it('refuses an expired ticket', async () => {
      const ticket = await createSignInTicket(userId);
      await db
        .update(passkey_sign_in_tickets)
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where(eq(passkey_sign_in_tickets.ticket_hash, sha256Hex(ticket)));

      expect(await consumeSignInTicket(ticket)).toBeNull();
    });

    it('refuses a ticket that expires in wall-clock time inside an open transaction', async () => {
      const ticket = await createSignInTicket(userId);
      const ticketHash = sha256Hex(ticket);

      const consumed = await db.transaction(async tx => {
        await tx
          .update(passkey_sign_in_tickets)
          .set({ expires_at: sql`clock_timestamp() + interval '200 milliseconds'` })
          .where(eq(passkey_sign_in_tickets.ticket_hash, ticketHash));
        await tx.execute(sql`SELECT pg_sleep(0.3)`);
        return consumeSignInTicket(ticket, tx);
      });

      expect(consumed).toBeNull();
      const [row] = await db
        .select({ consumed_at: passkey_sign_in_tickets.consumed_at })
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.ticket_hash, ticketHash));
      expect(row?.consumed_at).toBeNull();
    });

    it('refuses a ticket that expires while redemption waits on the account lock', async () => {
      const ticket = await createSignInTicket(userId);
      const ticketHash = sha256Hex(ticket);
      const blockerReady = Promise.withResolvers<void>();
      const blockerGate = Promise.withResolvers<void>();
      let blockerTx: Promise<void> | undefined;
      let consumePromise: Promise<unknown> | undefined;

      try {
        let blockerPid = 0;
        blockerTx = db.transaction(async tx => {
          const pidResult = await tx.execute<{ pid: number | string }>(
            sql`SELECT pg_backend_pid() AS pid`
          );
          blockerPid = Number(pidResult.rows[0]?.pid);
          await tx
            .update(kilocode_users)
            .set({ web_session_pepper: 'blocked-redemption-pepper' })
            .where(eq(kilocode_users.id, userId));
          blockerReady.resolve();
          await blockerGate.promise;
          // Expire the ticket after the waiting redemption started (so its
          // transaction-start NOW() still precedes expiry) but before release.
          await tx
            .update(passkey_sign_in_tickets)
            .set({ expires_at: sql`clock_timestamp() + interval '500 milliseconds'` })
            .where(eq(passkey_sign_in_tickets.ticket_hash, ticketHash));
          await tx.execute(sql`SELECT pg_sleep(0.6)`);
        });

        await blockerReady.promise;
        let consumeSettled = false;
        consumePromise = consumeSignInTicket(ticket).finally(() => {
          consumeSettled = true;
        });

        const deadline = Date.now() + 5_000;
        let blockedByBlocker = false;
        while (!consumeSettled && !blockedByBlocker && Date.now() < deadline) {
          const waiters = await db.execute(
            sql`SELECT 1 FROM pg_stat_activity WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))`
          );
          blockedByBlocker = waiters.rows.length > 0;
          if (!blockedByBlocker && !consumeSettled) {
            const { promise: backoff, resolve: resume } = Promise.withResolvers<void>();
            setTimeout(resume, 10);
            await backoff;
          }
        }
        expect(blockedByBlocker).toBe(true);
        expect(consumeSettled).toBe(false);

        blockerGate.resolve();
        await blockerTx;
        blockerTx = undefined;

        expect(await consumePromise).toBeNull();
        const [row] = await db
          .select({ consumed_at: passkey_sign_in_tickets.consumed_at })
          .from(passkey_sign_in_tickets)
          .where(eq(passkey_sign_in_tickets.ticket_hash, ticketHash));
        expect(row?.consumed_at).toBeNull();
      } finally {
        blockerGate.resolve();
        await blockerTx?.catch(() => undefined);
        await consumePromise?.catch(() => undefined);
      }
    });

    it('refuses an unknown ticket', async () => {
      expect(await consumeSignInTicket('a'.repeat(64))).toBeNull();
    });

    it('captures the web_session_pepper in force at consume and preserves it across later rotation', async () => {
      const [previousUser] = await db
        .select({ web_session_pepper: kilocode_users.web_session_pepper })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId));
      try {
        await db
          .update(kilocode_users)
          .set({ web_session_pepper: 'passkey-pepper-at-consume' })
          .where(eq(kilocode_users.id, userId));
        const ticket = await createSignInTicket(userId);

        const consumed = await consumeSignInTicket(ticket);
        expect(consumed?.kilo_user_id).toBe(userId);
        expect(consumed?.webSessionPepperAtConsume).toBe('passkey-pepper-at-consume');

        await db
          .update(kilocode_users)
          .set({ web_session_pepper: 'passkey-pepper-after-recovery' })
          .where(eq(kilocode_users.id, userId));
        expect(consumed?.webSessionPepperAtConsume).toBe('passkey-pepper-at-consume');
      } finally {
        await db
          .update(kilocode_users)
          .set({ web_session_pepper: previousUser?.web_session_pepper ?? null })
          .where(eq(kilocode_users.id, userId));
      }
    });

    it('serializes cleanly with account recovery locking kilocode_users before deleting tickets', async () => {
      const [previousUser] = await db
        .select({ web_session_pepper: kilocode_users.web_session_pepper })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId));
      const recoveryGate = Promise.withResolvers<void>();
      let recoveryTx: Promise<void> | undefined;
      let consumePromise: Promise<unknown> | undefined;
      try {
        await db
          .update(kilocode_users)
          .set({ web_session_pepper: 'pre-concurrent-recovery-pepper' })
          .where(eq(kilocode_users.id, userId));
        const ticket = await createSignInTicket(userId);

        const userLockAcquired = Promise.withResolvers<number>();

        // Mirror resetAccountToMagicLink's exact lock order: lock kilocode_users
        // (rotate pepper), then delete unconsumed passkey_sign_in_tickets.
        recoveryTx = db.transaction(async tx => {
          const pidResult = await tx.execute<{ pid: number | string }>(
            sql`SELECT pg_backend_pid() AS pid`
          );
          const pid = Number(pidResult.rows[0]?.pid);
          await tx
            .update(kilocode_users)
            .set({ web_session_pepper: 'post-concurrent-recovery-pepper' })
            .where(eq(kilocode_users.id, userId));
          userLockAcquired.resolve(pid);
          await recoveryGate.promise;
          await tx
            .delete(passkey_sign_in_tickets)
            .where(eq(passkey_sign_in_tickets.kilo_user_id, userId));
        });

        const recoveryPid = await userLockAcquired.promise;
        let consumeSettled = false;
        consumePromise = consumeSignInTicket(ticket).finally(() => {
          consumeSettled = true;
        });

        // Wait deterministically on Postgres lock telemetry until consumeSignInTicket
        // is blocked by recoveryTx's row lock on kilocode_users (or settles early).
        const deadline = Date.now() + 5_000;
        let blockedByRecovery = false;
        while (!consumeSettled && !blockedByRecovery && Date.now() < deadline) {
          const waiters = await db.execute(
            sql`SELECT 1 FROM pg_stat_activity WHERE ${recoveryPid} = ANY(pg_blocking_pids(pid))`
          );
          blockedByRecovery = waiters.rows.length > 0;
          if (!blockedByRecovery && !consumeSettled) {
            // Brief backoff between real Postgres lock-table polls so CI does not busy-spin.
            const { promise: backoff, resolve: resume } = Promise.withResolvers<void>();
            setTimeout(resume, 10);
            await backoff;
          }
        }
        expect(blockedByRecovery).toBe(true);
        expect(consumeSettled).toBe(false);

        recoveryGate.resolve();
        await recoveryTx;

        // Recovery committed first and deleted the ticket, so redemption returns null without deadlocking.
        await expect(consumePromise).resolves.toBeNull();
      } finally {
        recoveryGate.resolve();
        await recoveryTx?.catch(() => undefined);
        await consumePromise?.catch(() => undefined);
        await db
          .update(kilocode_users)
          .set({ web_session_pepper: previousUser?.web_session_pepper ?? null })
          .where(eq(kilocode_users.id, userId));
      }
    });

    it('deletes expired tickets and keeps still-valid ones', async () => {
      const live = await createSignInTicket(userId);
      const expired = await createSignInTicket(otherUserId);
      await db
        .update(passkey_sign_in_tickets)
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where(eq(passkey_sign_in_tickets.ticket_hash, sha256Hex(expired)));

      // The cleanup deletes every expired ticket in the table; other tickets
      // this worker left behind must not make the count exact.
      expect((await cleanupExpiredPasskeyRows()).tickets).toBeGreaterThanOrEqual(1);

      const expiredRows = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.ticket_hash, sha256Hex(expired)));
      expect(expiredRows).toHaveLength(0);

      const liveRows = await db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.ticket_hash, sha256Hex(live)));
      expect(liveRows).toHaveLength(1);
    });
  });

  describe('verifyNativeRegistration', () => {
    async function mintEnrollGrant(deviceSessionId: string, kiloUserId = userId) {
      return mintPasskeyManagementAuthorization({
        userId: kiloUserId,
        binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
        operation: 'enroll',
      });
    }

    async function insertNativeSession(kiloUserId = userId): Promise<string> {
      const [row] = await db
        .insert(device_sessions)
        .values({ kilo_user_id: kiloUserId })
        .returning({ id: device_sessions.id });
      return row!.id;
    }

    /** The consumption the register route hands to `verifyNativeRegistration`. */
    function redeem(grant: { token: string }, deviceSessionId: string, challengeId: string) {
      return (tx: DrizzleTransaction) =>
        consumePasskeyManagementAuthorization({
          token: grant.token,
          userId,
          binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
          operation: 'enroll',
          challengeId,
          fromDb: tx,
        });
    }

    it('stores the credential and spends the grant in the same transaction', async () => {
      const deviceSessionId = await insertNativeSession();
      const grant = await mintEnrollGrant(deviceSessionId);
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);
      await bindPasskeyManagementChallenge({
        token: grant.token,
        userId,
        binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
        challengeId,
      });

      const credential = await verifyNativeRegistration(
        userId,
        challengeId,
        buildRegistrationResponse(authenticator, { challenge: options.challenge }),
        redeem(grant, deviceSessionId, challengeId)
      );

      expect(credential.credential_id).toBe(authenticator.credentialId);
      const [grantRow] = await db
        .select({ consumed_at: passkey_management_authorizations.consumed_at })
        .from(passkey_management_authorizations)
        .where(eq(passkey_management_authorizations.id, grant.id));
      expect(grantRow?.consumed_at).not.toBeNull();
    });

    it('stores nothing when the grant does not authorize this enrollment', async () => {
      const otherSessionId = await insertNativeSession(otherUserId);
      const otherGrant = await mintEnrollGrant(otherSessionId, otherUserId);
      const authenticator = createTestAuthenticator();
      const { challengeId, options } = await createRegistrationOptions(userId, userEmail);

      await expectRefusal(
        verifyNativeRegistration(
          userId,
          challengeId,
          buildRegistrationResponse(authenticator, { challenge: options.challenge }),
          redeem(otherGrant, otherSessionId, challengeId)
        ),
        'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID'
      );

      const rows = await db
        .select({ id: passkey_credentials.id })
        .from(passkey_credentials)
        .where(eq(passkey_credentials.credential_id, authenticator.credentialId));
      expect(rows).toHaveLength(0);
      // The failed attempt must not spend the other account's grant.
      const [otherGrantRow] = await db
        .select({ consumed_at: passkey_management_authorizations.consumed_at })
        .from(passkey_management_authorizations)
        .where(eq(passkey_management_authorizations.id, otherGrant.id));
      expect(otherGrantRow?.consumed_at).toBeNull();
    });

    it('cannot enroll a second credential with a spent grant', async () => {
      const deviceSessionId = await insertNativeSession();
      const grant = await mintEnrollGrant(deviceSessionId);
      const first = createTestAuthenticator();
      const firstOptions = await createRegistrationOptions(userId, userEmail);
      await bindPasskeyManagementChallenge({
        token: grant.token,
        userId,
        binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
        challengeId: firstOptions.challengeId,
      });
      await verifyNativeRegistration(
        userId,
        firstOptions.challengeId,
        buildRegistrationResponse(first, { challenge: firstOptions.options.challenge }),
        redeem(grant, deviceSessionId, firstOptions.challengeId)
      );

      const second = createTestAuthenticator();
      const secondOptions = await createRegistrationOptions(userId, userEmail);

      await expectRefusal(
        verifyNativeRegistration(
          userId,
          secondOptions.challengeId,
          buildRegistrationResponse(second, { challenge: secondOptions.options.challenge }),
          redeem(grant, deviceSessionId, secondOptions.challengeId)
        ),
        'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID'
      );

      const rows = await db
        .select({ credential_id: passkey_credentials.credential_id })
        .from(passkey_credentials)
        .where(eq(passkey_credentials.kilo_user_id, userId));
      expect(rows.map(row => row.credential_id)).toEqual([first.credentialId]);
    });
  });
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
