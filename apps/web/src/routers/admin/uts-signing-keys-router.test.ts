import { SignJWT } from 'jose';
import { and, eq } from 'drizzle-orm';
import { rootRouter } from '@/routers/root-router';
import {
  ALLOWED_ADMIN_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import {
  admin_action_audit_logs,
  passkey_credentials,
  session_step_up_proofs,
} from '@kilocode/db/schema';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { createKiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { utsSigningKeyOperator } from '@kilocode/web-shared/lib/uts-bff/signing-key-operator';
import {
  readBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/uts-bff/signing-key-operator', () => ({
  utsSigningKeyOperator: { revokeKid: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  existingBrowserSessionSetup: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
}));

const KID = `uts-token-03-${'A'.repeat(43)}`;
const HANDLE = 'A'.repeat(43);
const ISSUER = 'https://uts.kiloapps.io';
const APP_ORIGIN = 'https://app.kilo.example.test';
const REVOKE_UNTIL = 4_102_444_800_000;

const revokeKid = jest.mocked(utsSigningKeyOperator.revokeKid);
const mockReadBrowserAuthority = jest.mocked(readBrowserAuthority);
const mockReadSession = jest.fn();
const mockMintAccountToken = jest.fn();

beforeEach(() => {
  revokeKid.mockReset();
  mockReadBrowserAuthority.mockReset();
  mockReadSession.mockReset();
  mockMintAccountToken.mockReset();
  jest
    .mocked(existingBrowserSessionSetup)
    .mockReset()
    .mockReturnValue({
      environment: 'production',
      issuer: ISSUER,
      appOrigin: APP_ORIGIN,
      redirectUri: `${APP_ORIGIN}/api/auth/uts/callback`,
      cookies: browserSessionCookieNames('production'),
      client: {
        ...createKiloWebClient({
          environment: 'production',
          issuer: ISSUER,
          signingKey: async () => ({ status: 'unavailable' }),
          fetch: async () => {
            throw new Error('Unexpected UTS request');
          },
        }),
        readSession: mockReadSession,
        mintAccountTokenWithDeadline: mockMintAccountToken,
      },
    });
});

async function givenStaffTokenMint(
  operatorId: string,
  sessionId: string,
  decisionBinding: { action: 'revoke_kid'; kid: string } | undefined = {
    action: 'revoke_kid',
    kid: KID,
  }
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const sessionDeadline = now + 300;
  const token = await new SignJWT({
    iss: ISSUER,
    aud: 'uts',
    sub: operatorId,
    client_id: 'kilo-web',
    sid: sessionId,
    scope: 'uts:keys.revoke-kid',
    iat: now,
    exp: sessionDeadline,
    env: 'production',
    jti: crypto.randomUUID(),
    ...(decisionBinding === undefined ? {} : { decision_binding: decisionBinding }),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
  mockMintAccountToken.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline } });
  return token;
}

async function superadminCaller(sessionId: string | undefined, { reservationLive = false } = {}) {
  const operator = await insertTestUser({ is_admin: true, is_super_admin: true });
  const generation = crypto.randomUUID();
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const expiry = new Date(expiresAt * 1000).toISOString();
  const authority: BrowserAuthority = {
    binding_hash: 'binding-hash',
    credential_hash: 'credential-hash',
    user_id: operator.id,
    generation,
    state: 'live',
    family: 'uts',
    expires_at: expiry,
    binding_expires_at: expiry,
    reservation_hash: null,
    reservation_action: null,
    reservation_rotated: false,
    reservation_expires_at: null,
    last_end_hash: null,
  };
  const credential = `${HANDLE}.${browserSessionPepperBinding(operator.web_session_pepper)}`;
  mockReadBrowserAuthority.mockResolvedValue({ kind: 'current', authority, credential });

  const caller = createCallerFactory(rootRouter)({
    user: operator,
    credential: 'session',
    authViaToken: false,
    webSessionId: sessionId,
    webSessionPepper: operator.web_session_pepper,
    utsBrowserSession:
      sessionId === undefined
        ? undefined
        : { handle: HANDLE, expiresAt, generation, reservationLive, sso: null },
    headersList: new Headers({
      ...ALLOWED_ADMIN_ADDRESS,
      cookie: 'kilo-web-binding=x',
      'sec-fetch-site': 'same-origin',
    }),
    ip: ALLOWED_ADMIN_ADDRESS['x-vercel-forwarded-for'],
  });
  return { operator, caller, authority, credential };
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
        const token = await givenStaffTokenMint(operator.id, sessionId);

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).resolves.toEqual({
          outcome: 'revoked',
          kid: KID,
          signer: 3,
          revokeUntil: REVOKE_UNTIL,
        });
        expect(mockMintAccountToken).toHaveBeenCalledWith(
          HANDLE,
          { scope: 'uts:keys.revoke-kid', revokeKid: KID },
          undefined
        );
        expect(revokeKid).toHaveBeenCalledWith({ kid: KID, staffAccessToken: token });
        expect(mockReadSession).not.toHaveBeenCalled();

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

  it('still accepts an unbound staff token during dual-accept rollout', async () => {
    revokeKid.mockResolvedValue({
      outcome: 'revoked',
      answer: { kid: KID, signer: 3, revokeUntil: REVOKE_UNTIL },
    });
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const sessionId = crypto.randomUUID();
        const { operator, caller } = await superadminCaller(sessionId);
        await insertRevokeStepUpProof(operator.id, sessionId);
        const token = await givenStaffTokenMint(operator.id, sessionId, undefined);

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).resolves.toEqual({
          outcome: 'revoked',
          kid: KID,
          signer: 3,
          revokeUntil: REVOKE_UNTIL,
        });
        expect(mockMintAccountToken).toHaveBeenCalledWith(
          HANDLE,
          { scope: 'uts:keys.revoke-kid', revokeKid: KID },
          undefined
        );
        expect(revokeKid).toHaveBeenCalledWith({ kid: KID, staffAccessToken: token });
      })
    );
  });

  it('rejects a staff token whose decision_binding names a different kid as BAD_GATEWAY', async () => {
    const otherKid = `uts-token-03-${'B'.repeat(43)}`;
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const sessionId = crypto.randomUUID();
        const { operator, caller } = await superadminCaller(sessionId);
        await insertRevokeStepUpProof(operator.id, sessionId);
        await givenStaffTokenMint(operator.id, sessionId, {
          action: 'revoke_kid',
          kid: otherKid,
        });

        await expect(
          caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
        ).rejects.toMatchObject({ code: 'BAD_GATEWAY', message: 'Invalid UTS staff token' });
      })
    );
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('refuses without a step-up proof, without minting or calling UTS', async () => {
    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const { caller } = await superadminCaller(crypto.randomUUID());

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

  it('refuses a scoped UTS browser session with a live reservation as stale', async () => {
    await withEnforcedAdminNetwork(async () => {
      const { caller } = await superadminCaller(crypto.randomUUID(), { reservationLive: true });

      await expect(
        caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'Browser session is no longer current',
      });
    });
    expect(mockReadSession).not.toHaveBeenCalled();
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('refuses a reservation acquired after request authentication without minting', async () => {
    await withEnforcedAdminNetwork(async () => {
      const sessionId = crypto.randomUUID();
      const { operator, caller, authority, credential } = await superadminCaller(sessionId);
      await givenStaffTokenMint(operator.id, sessionId);
      mockReadBrowserAuthority.mockResolvedValueOnce({
        kind: 'current',
        authority: {
          ...authority,
          reservation_hash: 'reservation-hash',
          reservation_action: 'end',
          reservation_expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
        credential,
      });

      await expect(
        caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'Browser session is no longer current',
      });
    });
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('maps a failed primary authority read to SERVICE_UNAVAILABLE without minting', async () => {
    await withEnforcedAdminNetwork(async () => {
      const sessionId = crypto.randomUUID();
      const { operator, caller } = await superadminCaller(sessionId);
      await givenStaffTokenMint(operator.id, sessionId);
      mockReadBrowserAuthority.mockRejectedValueOnce(new Error('Primary unavailable'));

      await expect(
        caller.admin.signingKeys.revoke({ kid: KID, reason: 'key material exposed' })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    });
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(revokeKid).not.toHaveBeenCalled();
  });

  it('refuses a live session that is not the session this request authenticated with', async () => {
    await withEnforcedAdminNetwork(async () => {
      const sessionId = crypto.randomUUID();
      const { operator, caller } = await superadminCaller(sessionId);
      await givenStaffTokenMint(operator.id, crypto.randomUUID());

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
      await givenStaffTokenMint(operator.id, sessionId);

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
      await givenStaffTokenMint(operator.id, sessionId);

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
