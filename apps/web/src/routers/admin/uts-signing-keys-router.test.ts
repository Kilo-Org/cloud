import { SignJWT } from 'jose';
import { and, eq } from 'drizzle-orm';
import { rootRouter } from '@/routers/root-router';
import { utsStepUpUrl } from '@/lib/admin/operator-browser-token';
import {
  ALLOWED_ADMIN_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import {
  admin_action_audit_logs,
  passkey_credentials,
  session_step_up_proofs,
  type User,
} from '@kilocode/db/schema';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  existingBrowserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { utsSigningKeyOperator } from '@kilocode/web-shared/lib/uts-bff/signing-key-operator';
import {
  readBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/uts-bff/signing-key-operator', () => ({
  utsSigningKeyOperator: { revokeKid: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: jest.fn(),
  existingBrowserSessionSetup: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  browserReservationIsLive: () => false,
}));

const KID = `uts-token-03-${'A'.repeat(43)}`;
const HANDLE = 'B'.repeat(43);
const ISSUER = 'https://uts.kiloapps.io';
const REVOKE_UNTIL = 4_102_444_800_000;

const revokeKid = jest.mocked(utsSigningKeyOperator.revokeKid);
const mockAuthority = jest.mocked(readBrowserAuthority);
const mockReadSession = jest.fn();
const mockMintAccountToken = jest.fn();

beforeEach(() => {
  revokeKid.mockReset();
  mockAuthority.mockReset();
  mockReadSession.mockReset();
  mockMintAccountToken.mockReset();
  const setup = {
    environment: 'production',
    issuer: ISSUER,
    appOrigin: 'https://app.kilo.example.test',
    client: { readSession: mockReadSession, mintAccountToken: mockMintAccountToken },
  } as unknown as BrowserSessionSetup;
  jest.mocked(browserSessionSetup).mockReset();
  jest.mocked(browserSessionSetup).mockReturnValue(setup);
  jest.mocked(existingBrowserSessionSetup).mockReset();
  jest.mocked(existingBrowserSessionSetup).mockReturnValue(setup);
});

async function staffToken(operatorId: string, sessionId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: 'uts',
    sub: operatorId,
    client_id: 'kilo-web',
    sid: sessionId,
    scope: 'uts:keys.revoke-kid',
    iat: now,
    exp: now + 300,
    env: 'production',
    jti: crypto.randomUUID(),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
}

/** A scoped UTS browser whose authority, live session and mint all name this operator. */
async function givenBoundBrowser(params: {
  operator: User;
  sessionId: string;
  bindingPepper?: string | null;
}): Promise<string> {
  const binding = browserSessionPepperBinding(
    params.bindingPepper === undefined ? params.operator.web_session_pepper : params.bindingPepper
  );
  mockAuthority.mockResolvedValue({
    kind: 'current',
    credential: `${HANDLE}.${binding}`,
    authority: { family: 'uts', user_id: params.operator.id, generation: crypto.randomUUID() },
  } as unknown as BrowserAuthorityRead);
  const token = await staffToken(params.operator.id, params.sessionId);
  mockMintAccountToken.mockResolvedValue({ kind: 'ok', value: token });
  return token;
}

async function superadminCaller(sessionId: string | undefined) {
  const operator = await insertTestUser({ is_admin: true, is_super_admin: true });
  const caller = createCallerFactory(rootRouter)({
    user: operator,
    credential: 'session',
    authViaToken: false,
    webSessionId: sessionId,
    webSessionPepper: operator.web_session_pepper,
    headersList: new Headers({
      ...ALLOWED_ADMIN_ADDRESS,
      cookie: 'kilo-web-binding=x',
      'sec-fetch-site': 'same-origin',
    }),
    ip: ALLOWED_ADMIN_ADDRESS['x-vercel-forwarded-for'],
  });
  return { operator, caller };
}

/** One operation proof for exactly this `kid`, as the step-up dialog would mint. */
async function insertRevokeStepUpProof(operatorId: string, sessionId: string): Promise<void> {
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: operatorId,
      credential_id: `signing-key-revoke-${crypto.randomUUID()}`,
      public_key: 'unused',
    })
    .returning({ id: passkey_credentials.id });
  if (!credential) throw new Error('Passkey credential insert returned no row');
  const now = new Date();
  await db.insert(session_step_up_proofs).values({
    kilo_user_id: operatorId,
    session_id_hash: hashWebSessionId(sessionId),
    method: 'webauthn_uv',
    passkey_credential_id: credential.id,
    purpose: 'operation',
    action_binding_hash: hashStepUpBinding('sensitive_write', {
      surface: 'trpc',
      route: 'admin.signingKeys.revoke',
      method: 'mutation',
      target: { kind: 'none', id: KID },
    }),
    verified_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
  });
}

describe('admin.signingKeys.revoke', () => {
  it('revokes with a bound stepped-up session and writes the audit row naming the kid', async () => {
    revokeKid.mockResolvedValue({
      outcome: 'revoked',
      answer: { kid: KID, signer: 3, revokeUntil: REVOKE_UNTIL },
    });
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const sessionId = crypto.randomUUID();
        const { operator, caller } = await superadminCaller(sessionId);
        await insertRevokeStepUpProof(operator.id, sessionId);
        const token = await givenBoundBrowser({ operator, sessionId });

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).resolves.toEqual({
          outcome: 'revoked',
          kid: KID,
          signer: 3,
          revokeUntil: REVOKE_UNTIL,
        });
        expect(revokeKid).toHaveBeenCalledWith({ kid: KID, staffAccessToken: token });

        const rows = await db
          .select({ targetId: admin_action_audit_logs.target_id })
          .from(admin_action_audit_logs)
          .where(
            and(
              eq(admin_action_audit_logs.actor_id, operator.id),
              eq(admin_action_audit_logs.action, 'uts.signing_key.revoke'),
              eq(admin_action_audit_logs.outcome, 'success')
            )
          );
        expect(rows).toEqual([{ targetId: KID }]);
      })
    );
  });

  it('refuses without a step-up proof, without minting or calling UTS', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const sessionId = crypto.randomUUID();
        const { operator, caller } = await superadminCaller(sessionId);
        await givenBoundBrowser({ operator, sessionId });

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      })
    );
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('refuses a session with no web session id as SESSION_UNBOUND', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { caller } = await superadminCaller(undefined);

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          cause: expect.objectContaining({ code: 'SESSION_UNBOUND' }),
        });
      })
    );
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('refuses a pepper binding that is no longer current as a stale session', async () => {
    await withEnforcedAdminNetwork(async () => {
      const sessionId = crypto.randomUUID();
      const { operator, caller } = await superadminCaller(sessionId);
      await givenBoundBrowser({ operator, sessionId, bindingPepper: 'a-revoked-pepper' });

      await expect(
        caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });
    expect(mockReadSession).not.toHaveBeenCalled();
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('refuses a live session that is not the session this request authenticated with', async () => {
    await withEnforcedAdminNetwork(async () => {
      const sessionId = crypto.randomUUID();
      const { operator, caller } = await superadminCaller(sessionId);
      await givenBoundBrowser({ operator, sessionId });
      mockMintAccountToken.mockResolvedValue({
        kind: 'ok',
        value: await staffToken(operator.id, crypto.randomUUID()),
      });

      await expect(
        caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });
    expect(mockMintAccountToken).toHaveBeenCalledTimes(1);
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('maps an unconfirmed UTS call to SERVICE_UNAVAILABLE', async () => {
    revokeKid.mockResolvedValue({ outcome: 'unavailable' });
    await withEnforcedAdminNetwork(async () => {
      const sessionId = crypto.randomUUID();
      const { operator, caller } = await superadminCaller(sessionId);
      await givenBoundBrowser({ operator, sessionId });

      await expect(
        caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    });
  });

  it('maps a UTS staff refusal to FORBIDDEN', async () => {
    revokeKid.mockResolvedValue({ outcome: 'refused', error: 'staff_required', httpStatus: 403 });
    await withEnforcedAdminNetwork(async () => {
      const sessionId = crypto.randomUUID();
      const { operator, caller } = await superadminCaller(sessionId);
      await givenBoundBrowser({ operator, sessionId });

      await expect(
        caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  it('maps a stale passkey proof to FORBIDDEN with the step-up marker', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const sessionId = crypto.randomUUID();
        const { operator, caller } = await superadminCaller(sessionId);
        await insertRevokeStepUpProof(operator.id, sessionId);
        await givenBoundBrowser({ operator, sessionId });
        mockMintAccountToken.mockResolvedValue({
          kind: 'failed',
          reason: 'refused',
          error: 'insufficient_user_authentication',
          httpStatus: 401,
        });

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'uts_step_up_required' });
      })
    );
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('keeps a retryable mint as SERVICE_UNAVAILABLE', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const sessionId = crypto.randomUUID();
        const { operator, caller } = await superadminCaller(sessionId);
        await insertRevokeStepUpProof(operator.id, sessionId);
        await givenBoundBrowser({ operator, sessionId });
        mockMintAccountToken.mockResolvedValue({
          kind: 'retryable',
          reason: 'rate_limited',
          retryAfterSeconds: 5,
        });

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      })
    );
    expect(revokeKid).not.toHaveBeenCalled();
  });
});

describe('utsStepUpUrl', () => {
  const SESSION_ID = '11111111-1111-4111-8111-111111111111';

  it('builds the issuer step-up URL for an admin path', () => {
    expect(utsStepUpUrl('/admin/signing-keys')).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin%2Fsigning-keys`
    );
  });

  it('binds the URL to the Web session when one is given', () => {
    expect(utsStepUpUrl('/admin/signing-keys', SESSION_ID)).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin%2Fsigning-keys&session_id=${SESSION_ID}`
    );
  });

  it('omits a malformed session id', () => {
    expect(utsStepUpUrl('/admin', 'not-a-uuid')).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin`
    );
  });

  it('falls back to /admin for anything that is not an admin path', () => {
    for (const path of [
      '/users/sign_in',
      'https://evil.test/admin',
      '/admin//evil.test',
      '/admin@evil.test',
      String.raw`/\evil.test/admin`,
    ]) {
      expect(utsStepUpUrl(path)).toBe(`${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin`);
    }
  });
});
