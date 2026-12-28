import { NextRequest } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'crypto';

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () =>
    jest
      .requireActual<typeof CounterRedisModule>('@/tests/helpers/counter-redis.helper')
      .counterRedis.getClient(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/user');
jest.mock('@/lib/auth/email-signin-eligibility');
jest.mock('@/lib/auth/native-admission', () => ({
  ...(jest.requireActual('@/lib/auth/native-admission') as object),
  verifyAdmissionAsync: jest.fn(),
  persistAttestedKey: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/auth/magic-link-tokens', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/auth/magic-link-tokens') as object),
  commitSignInCode: jest.fn(),
  releaseSignInCode: jest.fn(),
}));
jest.mock('@/lib/auth/passkey-management', () => ({
  ...(jest.requireActual('@/lib/auth/passkey-management') as object),
  discardPasskeyManagementAuthorization: jest.fn(),
}));
jest.mock('@/lib/auth/passkey', () => ({
  ...(jest.requireActual('@/lib/auth/passkey') as object),
  consumeSignInTicket: jest.fn(),
}));

import { captureException } from '@sentry/nextjs';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { findUserBySignInCodeEmail } from '@/lib/user';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import {
  KeyCollisionError,
  persistAttestedKey,
  verifyAdmissionAsync,
} from '@/lib/auth/native-admission';
import type * as NativeAdmissionModule from '@/lib/auth/native-admission';
import {
  commitSignInCode,
  createSignInCode,
  releaseSignInCode,
  reserveSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import type * as MagicLinkTokensModule from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { consumeSignInTicket, createSignInTicket } from '@/lib/auth/passkey';
import type * as PasskeyModule from '@/lib/auth/passkey';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  device_sessions,
  native_attested_keys,
  passkey_management_authorizations,
  type User,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as CounterRedisModule from '@/tests/helpers/counter-redis.helper';
import { counterRedis } from '@/tests/helpers/counter-redis.helper';
import {
  discardPasskeyManagementAuthorization,
  validatePasskeyManagementAuthorization,
} from '@/lib/auth/passkey-management';
import type * as PasskeyManagementModule from '@/lib/auth/passkey-management';
import { POST } from './route';

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockFindUserBySignInCodeEmail = jest.mocked(findUserBySignInCodeEmail);
const mockCheckDomainSignInEligibility = jest.mocked(checkDomainSignInEligibility);
const mockVerifyAdmissionAsync = jest.mocked(verifyAdmissionAsync);
const mockPersistAttestedKey = jest.mocked(persistAttestedKey);
const mockCaptureException = jest.mocked(captureException);
const mockCommitSignInCode = jest.mocked(commitSignInCode);
const mockReleaseSignInCode = jest.mocked(releaseSignInCode);
const mockConsumeSignInTicket = jest.mocked(consumeSignInTicket);
const mockDiscardPasskeyManagementAuthorization = jest.mocked(
  discardPasskeyManagementAuthorization
);

const realCommitSignInCode = jest.requireActual<typeof MagicLinkTokensModule>(
  '@kilocode/web-shared/lib/auth/magic-link-tokens'
).commitSignInCode;
const realReleaseSignInCode = jest.requireActual<typeof MagicLinkTokensModule>(
  '@kilocode/web-shared/lib/auth/magic-link-tokens'
).releaseSignInCode;

const realPasskeyModule = jest.requireActual<typeof PasskeyModule>('@/lib/auth/passkey');
const realPasskeyManagementModule = jest.requireActual<typeof PasskeyManagementModule>(
  '@/lib/auth/passkey-management'
);
const realNativeAdmissionModule = jest.requireActual<typeof NativeAdmissionModule>(
  '@/lib/auth/native-admission'
);

function iosKeyId(): string {
  return randomBytes(32).toString('base64url');
}

// A five-segment base64url JWE spelling at least 100 chars long: the shape
// `classifyAdmissionPayload` requires before the mocked verifier runs.
const androidPlayIntegrityPayload = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}.${'d'.repeat(30)}.${'e'.repeat(30)}`;

const admission = {
  platform: 'android',
  kind: 'assertion',
  challenge: 'challenge',
  payload: androidPlayIntegrityPayload,
};

const AUTHORIZE_URL = 'http://localhost:3000/api/auth/passkey/management/authorize';

function createRequest(body: unknown): NextRequest {
  return new NextRequest(AUTHORIZE_URL, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', authorization: 'Bearer session-token' },
  });
}

async function insertNativeSession(kiloUserId: string): Promise<string> {
  const [row] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: kiloUserId })
    .returning({ id: device_sessions.id });
  return row!.id;
}

/**
 * A session the app minted through the browser device-auth flow. That flow
 * records the request in `device_auth_request_id`; the column says how the
 * session was signed in, not which client owns it.
 */
async function insertBrowserSignedInSession(kiloUserId: string): Promise<string> {
  const [row] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: kiloUserId, device_auth_request_id: randomUUID() })
    .returning({ id: device_sessions.id });
  return row!.id;
}

function authenticate(
  user: User,
  deviceSessionId: string | undefined,
  credential = 'human_bearer'
) {
  mockGetUserFromAuth.mockResolvedValue({
    user,
    authFailedResponse: null,
    credential: credential as never,
    deviceSessionId,
  } as never);
}

async function grantCount(kiloUserId: string): Promise<number> {
  const rows = await db
    .select({ id: passkey_management_authorizations.id })
    .from(passkey_management_authorizations)
    .where(eq(passkey_management_authorizations.kilo_user_id, kiloUserId));
  return rows.length;
}

/**
 * Refuses every insert into `passkey_management_authorizations` until the
 * returned drop runs, so a test can make minting a grant fail at the database
 * rather than through a mock. The function and trigger carry a unique name so
 * parallel workers cannot collide on them.
 */
async function refuseManagementGrantInserts() {
  const name = `refuse_grant_${randomUUID().replaceAll('-', '')}`;
  await db.execute(
    sql.raw(
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ ` +
        `BEGIN RAISE EXCEPTION 'management grant insert refused'; END $$`
    )
  );
  await db.execute(
    sql.raw(
      `CREATE TRIGGER ${name} BEFORE INSERT ON passkey_management_authorizations ` +
        `FOR EACH ROW EXECUTE FUNCTION ${name}()`
    )
  );
  return {
    async drop() {
      // Each drop is independent and best-effort. The function and trigger
      // commit immediately, so anything that survives this helper refuses every
      // later grant insert in this worker database; and a failing DROP must not
      // mask the assertion failure already propagating through `finally`.
      await db
        .execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON passkey_management_authorizations`))
        .catch(() => undefined);
      // CASCADE so the drop still succeeds if the trigger somehow survived the
      // statement above: a stranded function would refuse every later grant
      // insert in this worker database.
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${name}() CASCADE`)).catch(() => undefined);
    },
  };
}

describe('POST /api/auth/passkey/management/authorize', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    counterRedis.reset();
    mockCheckDomainSignInEligibility.mockResolvedValue({ ok: true, existingUser: true });
    mockVerifyAdmissionAsync.mockResolvedValue({ ok: true } as never);
    mockPersistAttestedKey.mockImplementation(realNativeAdmissionModule.persistAttestedKey);
    mockCommitSignInCode.mockImplementation(realCommitSignInCode);
    mockReleaseSignInCode.mockImplementation(realReleaseSignInCode);
    mockDiscardPasskeyManagementAuthorization.mockImplementation(
      realPasskeyManagementModule.discardPasskeyManagementAuthorization
    );
    mockConsumeSignInTicket.mockImplementation(realPasskeyModule.consumeSignInTicket);
  });

  it('limits device proofs per account across client addresses, before verifying one', async () => {
    const user = await insertTestUser();
    authenticate(user, await insertNativeSession(user.id));
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
    } as never);
    const attempt = (address: string) => {
      const request = createRequest({
        proof: 'passkey',
        operation: 'enroll',
        ticket: 'unused-ticket',
        admission,
      });
      request.headers.set('x-vercel-forwarded-for', address);
      return POST(request);
    };

    for (let index = 0; index < 20; index++) {
      expect((await attempt(`203.0.113.${index}`)).status).toBe(403);
    }
    expect((await attempt('203.0.113.200')).status).toBe(429);
    expect(mockVerifyAdmissionAsync).toHaveBeenCalledTimes(20);

    counterRedis.takeDown();
    expect((await attempt('203.0.113.201')).status).toBe(503);
    expect(mockVerifyAdmissionAsync).toHaveBeenCalledTimes(20);
  });

  it('refuses email proof without a challenge id before checking the code', async () => {
    const user = await insertTestUser();
    authenticate(user, await insertNativeSession(user.id));

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code: '123456',
        admission,
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_REQUEST' });
    expect(mockFindUserBySignInCodeEmail).not.toHaveBeenCalled();
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('leaves the passkey ticket usable when the device key belongs to another account', async () => {
    const user = await insertTestUser();
    authenticate(user, await insertNativeSession(user.id));
    const ticket = await createSignInTicket(user.id);
    mockVerifyAdmissionAsync.mockResolvedValueOnce({
      ok: true,
      platform: 'ios',
      keyId: 'existing-key',
      existingKeyUserId: randomUUID(),
    });

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('passes the unknown-key recovery hint on a refused iOS assertion', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    mockVerifyAdmissionAsync.mockResolvedValueOnce({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      recovery: 'IOS_ASSERTION_UNKNOWN_KEY',
    } as never);

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'ADMISSION_REQUIRED',
      recovery: 'IOS_ASSERTION_UNKNOWN_KEY',
    });
    expect(mockPersistAttestedKey).not.toHaveBeenCalled();
    expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('persists a verified iOS attestation before issuing a grant', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    const keyId = iosKeyId();
    mockVerifyAdmissionAsync.mockResolvedValueOnce({
      ok: true,
      platform: 'ios',
      keyId,
      publicKey: 'cHVibGljLWtleQ==',
    });

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(response.status).toBe(200);
    const rows = await db
      .select({ kiloUserId: native_attested_keys.kilo_user_id })
      .from(native_attested_keys)
      .where(eq(native_attested_keys.key_id, keyId));
    expect(rows).toEqual([{ kiloUserId: user.id }]);
  });

  it('refuses an attested key collision without touching the proof or grant', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    const keyId = iosKeyId();
    await db.insert(native_attested_keys).values({
      key_id: keyId,
      kilo_user_id: other.id,
      platform: 'ios',
      public_key: 'existing-key',
      attested_at: new Date().toISOString(),
    });
    mockVerifyAdmissionAsync.mockResolvedValueOnce({
      ok: true,
      platform: 'ios',
      keyId,
      publicKey: 'cHVibGljLWtleQ==',
    });

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('returns INTERNAL_ERROR when key persistence fails without side effects', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    const keyId = iosKeyId();
    mockVerifyAdmissionAsync.mockResolvedValueOnce({
      ok: true,
      platform: 'ios',
      keyId,
      publicKey: 'cHVibGljLWtleQ==',
    });
    mockPersistAttestedKey.mockRejectedValueOnce(new Error('key store down'));

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'INTERNAL_ERROR' });
    expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('refuses a persistence collision without touching the proof or grant', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    mockVerifyAdmissionAsync.mockResolvedValueOnce({
      ok: true,
      platform: 'ios',
      keyId: iosKeyId(),
      publicKey: 'cHVibGljLWtleQ==',
    });
    mockPersistAttestedKey.mockRejectedValueOnce(new KeyCollisionError());

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('issues a grant for a valid email code and spends the code', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);
    const { code, challengeId } = await createSignInCode(user.google_user_email);

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code,
        challengeId,
        admission,
      })
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      authorization: string;
      operation: string;
      expiresIn: number;
    };
    expect(body.operation).toBe('enroll');
    expect(body.expiresIn).toBeGreaterThan(0);
    await expect(
      validatePasskeyManagementAuthorization({
        token: body.authorization,
        userId: user.id,
        binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
        operation: 'enroll',
      })
    ).resolves.toBe(true);

    // The code is settled, so the same code cannot mint a second grant.
    const replay = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code,
        challengeId,
        admission,
      })
    );
    expect(replay.status).toBe(401);
    await expect(replay.json()).resolves.toEqual({ error: 'INVALID_CODE' });
    await expect(grantCount(user.id)).resolves.toBe(1);
  });

  it('refuses an SSO-enforced account with the sign-in eligibility error', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);
    mockCheckDomainSignInEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-sso-1',
    });
    const { code, challengeId } = await createSignInCode(user.google_user_email);

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code,
        challengeId,
        admission,
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'SSO_ERROR',
      ssoOrganizationId: 'org-sso-1',
    });
    // The code was never reserved, so it is still usable if the policy changes.
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('does not leave a usable grant when the code cannot be settled', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);
    const { code, challengeId } = await createSignInCode(user.google_user_email);
    mockCommitSignInCode.mockResolvedValue(false);

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'remove',
        email: user.google_user_email,
        code,
        challengeId,
        admission,
      })
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_CODE' });
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('releases the reservation and drops the grant when settlement throws', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);
    const { code, challengeId } = await createSignInCode(user.google_user_email);
    mockCommitSignInCode.mockRejectedValue(new Error('drizzle down'));

    await expect(
      POST(
        createRequest({
          proof: 'email',
          operation: 'remove',
          email: user.google_user_email,
          code,
          challengeId,
          admission,
        })
      )
    ).rejects.toThrow('drizzle down');

    await expect(grantCount(user.id)).resolves.toBe(0);
    // The reservation was released, so the code stays usable and cost the user
    // no attempt.
    await expect(reserveSignInCode(user.google_user_email, code, challengeId)).resolves.toBe('ok');
    await releaseSignInCode(user.google_user_email, code, challengeId);
  });

  it('refuses an ordinary API key bearer', async () => {
    const user = await insertTestUser();
    authenticate(user, undefined);

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'remove',
        email: user.google_user_email,
        code: '123456',
        admission,
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED',
    });
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('refuses a cookie session bearer', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId, 'session');

    const response = await POST(
      createRequest({
        proof: 'passkey',
        operation: 'remove',
        ticket: 'a'.repeat(64),
        admission,
      })
    );

    expect(response.status).toBe(403);
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('issues a grant to a session the app signed in through the browser', async () => {
    const user = await insertTestUser();
    // The app's SSO and OAuth sign-ins run in the browser, so their sessions
    // carry `device_auth_request_id`. They are the app's own sessions and must
    // be able to manage passkeys.
    const deviceSessionId = await insertBrowserSignedInSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { authorization: string };
    await expect(
      validatePasskeyManagementAuthorization({
        token: body.authorization,
        userId: user.id,
        binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
        operation: 'enroll',
      })
    ).resolves.toBe(true);
  });

  it('refuses a session revoked after authentication', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    await db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(device_sessions.id, deviceSessionId));

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code: '123456',
        admission,
      })
    );

    expect(response.status).toBe(403);
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('refuses a code that belongs to another account without spending it', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(other);
    const { code, challengeId } = await createSignInCode(other.google_user_email);

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'remove',
        email: other.google_user_email,
        code,
        challengeId,
        admission,
      })
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_CODE' });
    await expect(grantCount(user.id)).resolves.toBe(0);
    // The other account's code is untouched and still usable.
    await expect(reserveSignInCode(other.google_user_email, code, challengeId)).resolves.toBe('ok');
    await releaseSignInCode(other.google_user_email, code, challengeId);
  });

  it('refuses a wrong code without minting', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);
    const { code, challengeId } = await createSignInCode(user.google_user_email);
    const wrongCode = code === '000000' ? '000001' : '000000';

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code: wrongCode,
        challengeId,
        admission,
      })
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_CODE' });
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('issues a grant for a passkey assertion ticket and redeems it once', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'remove', ticket, admission })
    );

    expect(response.status).toBe(200);
    const replay = await POST(
      createRequest({ proof: 'passkey', operation: 'remove', ticket, admission })
    );
    expect(replay.status).toBe(401);
    await expect(replay.json()).resolves.toEqual({ error: 'INVALID_TICKET' });
  });

  it("refuses another account's passkey ticket", async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(other.id);

    const response = await POST(
      createRequest({ proof: 'passkey', operation: 'remove', ticket, admission })
    );

    expect(response.status).toBe(401);
    await expect(grantCount(user.id)).resolves.toBe(0);
    await expect(grantCount(other.id)).resolves.toBe(0);
  });

  it('requires a device proof', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);

    const response = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code: '123456',
        challengeId: crypto.randomUUID(),
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'ADMISSION_REQUIRED' });
    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('refuses a refused device proof', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: false,
      errorCode: 'INVALID_ASSERTION',
    } as never);

    const response = await POST(
      createRequest({
        proof: 'passkey',
        operation: 'remove',
        ticket: 'a'.repeat(64),
        admission,
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_ASSERTION' });
  });

  it('refuses a body that names no known proof', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);

    const response = await POST(createRequest({ proof: 'otp', operation: 'enroll' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_REQUEST' });
  });

  it('keeps a passkey ticket usable when the domain policy cannot be resolved', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    mockCheckDomainSignInEligibility.mockResolvedValue({
      ok: false,
      status: 503,
      errorCode: 'SSO_ERROR',
    });

    const refused = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(refused.status).toBe(503);
    await expect(refused.json()).resolves.toEqual({ error: 'SSO_ERROR' });
    await expect(grantCount(user.id)).resolves.toBe(0);

    mockCheckDomainSignInEligibility.mockResolvedValue({ ok: true, existingUser: true });
    const retried = await POST(
      createRequest({ proof: 'passkey', operation: 'enroll', ticket, admission })
    );

    expect(retried.status).toBe(200);
    const body = (await retried.json()) as { authorization: string; operation: string };
    expect(body.operation).toBe('enroll');
    await expect(grantCount(user.id)).resolves.toBe(1);
    await expect(
      validatePasskeyManagementAuthorization({
        token: body.authorization,
        userId: user.id,
        binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
        operation: 'enroll',
      })
    ).resolves.toBe(true);
  });

  it('keeps a passkey ticket usable when the domain check throws', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    mockCheckDomainSignInEligibility.mockRejectedValue(new Error('policy db down'));

    await expect(
      POST(createRequest({ proof: 'passkey', operation: 'remove', ticket, admission }))
    ).rejects.toThrow('policy db down');

    mockCheckDomainSignInEligibility.mockResolvedValue({ ok: true, existingUser: true });
    const retried = await POST(
      createRequest({ proof: 'passkey', operation: 'remove', ticket, admission })
    );

    expect(retried.status).toBe(200);
    await expect(grantCount(user.id)).resolves.toBe(1);
  });

  it('keeps a passkey ticket usable when minting the grant fails', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);

    const refusedInserts = await refuseManagementGrantInserts();
    try {
      await expect(
        POST(createRequest({ proof: 'passkey', operation: 'remove', ticket, admission }))
      ).rejects.toThrow();
    } finally {
      await refusedInserts.drop();
    }

    const retried = await POST(
      createRequest({ proof: 'passkey', operation: 'remove', ticket, admission })
    );

    expect(retried.status).toBe(200);
    await expect(grantCount(user.id)).resolves.toBe(1);
  });

  it('returns INVALID_CODE when the grant cannot be discarded after a lapsed reservation', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);
    const { code, challengeId } = await createSignInCode(user.google_user_email);
    mockCommitSignInCode.mockResolvedValue(false);
    mockDiscardPasskeyManagementAuthorization.mockRejectedValue(new Error('discard down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await POST(
        createRequest({
          proof: 'email',
          operation: 'remove',
          email: user.google_user_email,
          code,
          challengeId,
          admission,
        })
      );

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'INVALID_CODE' });
      expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
        event: 'passkey_management_authorize.cleanup_failed',
        route: '/api/auth/passkey/management/authorize',
        operation: 'discard_authorization',
        reason: 'email_commit_lapsed',
        errorName: 'Error',
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
        tags: {
          route: '/api/auth/passkey/management/authorize',
          operation: 'discard_authorization',
          reason: 'email_commit_lapsed',
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('reports both failed cleanups after an email settlement error without leaking proof secrets', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);
    const { code, challengeId } = await createSignInCode(user.google_user_email);
    const primaryError = new Error('settlement failed');
    mockCommitSignInCode.mockRejectedValue(primaryError);
    const releaseError = Object.assign(new Error('release failed'), {
      name: 'DrizzleQueryError',
      code: '40001',
      query: `update sign_in_codes set code = '${code}' where email = '${user.google_user_email}' and challenge_id = '${challengeId}'`,
      params: [code, user.google_user_email, challengeId],
    });
    mockReleaseSignInCode.mockRejectedValue(releaseError);
    let mintedId: string | undefined;
    mockDiscardPasskeyManagementAuthorization.mockImplementation(async (id: string) => {
      mintedId = id;
      throw new Error(`discard failed for ${id}`);
    });

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        POST(
          createRequest({
            proof: 'email',
            operation: 'remove',
            email: user.google_user_email,
            code,
            challengeId,
            admission,
          })
        )
      ).rejects.toBe(primaryError);

      expect(mintedId).toBeDefined();
      const logs = errorSpy.mock.calls.map(call => String(call[0]));
      expect(logs).toHaveLength(2);
      expect(JSON.parse(logs[0]!)).toEqual({
        event: 'passkey_management_authorize.cleanup_failed',
        route: '/api/auth/passkey/management/authorize',
        operation: 'release_sign_in_code',
        reason: 'email_settlement_error',
        errorName: 'DrizzleQueryError',
        code: '40001',
      });
      expect(JSON.parse(logs[1]!)).toEqual({
        event: 'passkey_management_authorize.cleanup_failed',
        route: '/api/auth/passkey/management/authorize',
        operation: 'discard_authorization',
        reason: 'email_settlement_error',
        errorName: 'Error',
      });
      for (const log of logs) {
        expect(log).not.toContain(code);
        expect(log).not.toContain(user.google_user_email);
        expect(log).not.toContain(challengeId);
        expect(log).not.toContain(mintedId);
      }
      expect(mockCaptureException).toHaveBeenCalledTimes(2);
      const [capturedError, context] = mockCaptureException.mock.calls[0]!;
      const captured = capturedError as Error & { code?: string; params?: unknown[] };
      expect(captured.message).not.toContain(code);
      expect(captured.message).not.toContain(user.google_user_email);
      expect(captured.message).not.toContain(challengeId);
      expect(captured.message).toContain('[redacted]');
      expect(captured.name).toBe('DrizzleQueryError');
      expect(captured.code).toBe('40001');
      expect(captured.params).toEqual(['[redacted]', '[redacted]', '[redacted]']);
      expect(context).toEqual({
        tags: {
          route: '/api/auth/passkey/management/authorize',
          operation: 'release_sign_in_code',
          reason: 'email_settlement_error',
        },
      });
      const [discardCapturedError, discardContext] = mockCaptureException.mock.calls[1]!;
      const discardCaptured = discardCapturedError as Error;
      expect(discardCaptured.message).not.toContain(mintedId);
      expect(discardCaptured.message).toContain('[redacted]');
      expect(discardContext).toEqual({
        tags: {
          route: '/api/auth/passkey/management/authorize',
          operation: 'discard_authorization',
          reason: 'email_settlement_error',
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('refuses a ticket another request redeemed first without reporting a successful discard', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    mockConsumeSignInTicket.mockResolvedValueOnce(null);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await POST(
        createRequest({ proof: 'passkey', operation: 'remove', ticket, admission })
      );

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'INVALID_TICKET' });
      expect(mockDiscardPasskeyManagementAuthorization).toHaveBeenCalledTimes(1);
      await expect(grantCount(user.id)).resolves.toBe(0);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('reports a failed discard when the passkey ticket was redeemed first', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    mockConsumeSignInTicket.mockResolvedValueOnce(null);
    mockDiscardPasskeyManagementAuthorization.mockRejectedValue(new Error('discard down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await POST(
        createRequest({ proof: 'passkey', operation: 'remove', ticket, admission })
      );

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'INVALID_TICKET' });
      expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
        event: 'passkey_management_authorize.cleanup_failed',
        route: '/api/auth/passkey/management/authorize',
        operation: 'discard_authorization',
        reason: 'passkey_ticket_lost_race',
        errorName: 'Error',
      });
      expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
        tags: {
          route: '/api/auth/passkey/management/authorize',
          operation: 'discard_authorization',
          reason: 'passkey_ticket_lost_race',
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('drops the grant when redeeming the ticket throws', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    // The mint commits before the redemption, so a redemption that throws would
    // leave a usable grant behind unless the handler discards it first.
    mockConsumeSignInTicket.mockRejectedValueOnce(new Error('ticket store down'));

    await expect(
      POST(createRequest({ proof: 'passkey', operation: 'remove', ticket, admission }))
    ).rejects.toThrow('ticket store down');

    await expect(grantCount(user.id)).resolves.toBe(0);
  });

  it('reports a failed discard when redeeming the passkey ticket throws', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    const ticket = await createSignInTicket(user.id);
    const redemptionError = new Error('ticket store down');
    mockConsumeSignInTicket.mockRejectedValueOnce(redemptionError);
    mockDiscardPasskeyManagementAuthorization.mockRejectedValue(new Error('discard down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(
        POST(createRequest({ proof: 'passkey', operation: 'remove', ticket, admission }))
      ).rejects.toBe(redemptionError);

      expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
        event: 'passkey_management_authorize.cleanup_failed',
        route: '/api/auth/passkey/management/authorize',
        operation: 'discard_authorization',
        reason: 'passkey_redemption_error',
        errorName: 'Error',
      });
      expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
        tags: {
          route: '/api/auth/passkey/management/authorize',
          operation: 'discard_authorization',
          reason: 'passkey_redemption_error',
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('authorizes a passkey_management email code and rejects account_deletion/account_link codes', async () => {
    const user = await insertTestUser();
    const deviceSessionId = await insertNativeSession(user.id);
    authenticate(user, deviceSessionId);
    mockFindUserBySignInCodeEmail.mockResolvedValue(user);

    const deletion = await createSignInCode(user.google_user_email, {
      purpose: 'account_deletion',
    });
    const link = await createSignInCode(user.google_user_email, { purpose: 'account_link' });
    const mgmt = await createSignInCode(user.google_user_email, { purpose: 'passkey_management' });

    const refusedDeletion = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code: deletion.code,
        challengeId: deletion.challengeId,
        admission,
      })
    );
    expect(refusedDeletion.status).toBe(401);
    await expect(refusedDeletion.json()).resolves.toEqual({ error: 'INVALID_CODE' });

    const refusedLink = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code: link.code,
        challengeId: link.challengeId,
        admission,
      })
    );
    expect(refusedLink.status).toBe(401);
    await expect(refusedLink.json()).resolves.toEqual({ error: 'INVALID_CODE' });

    const accepted = await POST(
      createRequest({
        proof: 'email',
        operation: 'enroll',
        email: user.google_user_email,
        code: mgmt.code,
        challengeId: mgmt.challengeId,
        admission,
      })
    );
    expect(accepted.status).toBe(200);
    await expect(grantCount(user.id)).resolves.toBe(1);
  });
});
