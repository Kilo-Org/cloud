import { TRPCError } from '@trpc/server';
import { SignJWT } from 'jose';
import { UTS_RECOVERY_CLEAR_SCOPE } from '@kilocode/uts-contracts';
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { createKiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import {
  readBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { mintOperatorBrowserToken } from './operator-browser-token';
import type { StaffBrowserContext } from './staff-credentials';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  existingBrowserSessionSetup: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  ),
  readBrowserAuthority: jest.fn(),
}));

const mockExistingSetup = jest.mocked(existingBrowserSessionSetup);
const mockReadBrowserAuthority = jest.mocked(readBrowserAuthority);
const mockMintAccountToken = jest.fn();

const HANDLE = 'A'.repeat(43);
const USER_ID = 'staff-operator-1';
const SESSION_ID = '00000000-0000-4000-8000-000000000001';
const GENERATION = '00000000-0000-4000-8000-000000000002';
const ISSUER = 'https://uts.kiloapps.io';
const APP_ORIGIN = 'https://app.kilo.example.test';
const TARGET = {
  subject: 'oauth/quarantined-1',
  operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
};
const OTHER_OPERATION_ID = '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';

function staffContext(): StaffBrowserContext {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  return {
    user: { id: USER_ID },
    webSessionId: SESSION_ID,
    headersList: new Headers({ cookie: 'kilo-web-binding=x' }),
    utsBrowserSession: {
      handle: HANDLE,
      expiresAt,
      generation: GENERATION,
      reservationLive: false,
      sso: null,
    },
  };
}

function unavailable(): TRPCError {
  return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'unavailable' });
}

async function givenMintedStaffToken(
  decisionBinding: { action: 'recovery_clear'; subject: string; operation_id: string } | undefined,
  scope: string = UTS_RECOVERY_CLEAR_SCOPE
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const sessionDeadline = now + 300;
  const token = await new SignJWT({
    iss: ISSUER,
    aud: 'uts',
    sub: USER_ID,
    client_id: 'kilo-web',
    sid: SESSION_ID,
    scope,
    iat: now,
    exp: sessionDeadline,
    env: 'production',
    jti: '00000000-0000-4000-8000-000000000003',
    ...(decisionBinding === undefined ? {} : { decision_binding: decisionBinding }),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
  mockMintAccountToken.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline } });
  return token;
}

beforeEach(() => {
  jest.clearAllMocks();
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const expiry = new Date(expiresAt * 1000).toISOString();
  const authority: BrowserAuthority = {
    binding_hash: 'binding-hash',
    credential_hash: 'credential-hash',
    user_id: USER_ID,
    generation: GENERATION,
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
  mockExistingSetup.mockReturnValue({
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
      mintAccountTokenWithDeadline: mockMintAccountToken,
    },
  });
  mockReadBrowserAuthority.mockResolvedValue({
    kind: 'current',
    authority,
    credential: `${HANDLE}.${browserSessionPepperBinding('operator-test-pepper')}`,
  });
});

describe('mintOperatorBrowserToken recovery_clear binding', () => {
  it('passes recoveryClear to the UTS browser-session mint and returns a matching bound token', async () => {
    const token = await givenMintedStaffToken({ action: 'recovery_clear', ...TARGET });

    await expect(
      mintOperatorBrowserToken(staffContext(), {
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        recoveryClear: TARGET,
        unavailable,
      })
    ).resolves.toBe(token);
    expect(mockMintAccountToken).toHaveBeenCalledWith(
      HANDLE,
      {
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        recoveryClear: TARGET,
      },
      undefined
    );
  });

  it('rejects an unbound recovery_clear token as BAD_GATEWAY', async () => {
    await givenMintedStaffToken(undefined);

    await expect(
      mintOperatorBrowserToken(staffContext(), {
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        recoveryClear: TARGET,
        unavailable,
      })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Invalid UTS staff token',
    });
  });

  it.each([
    [
      'mismatched subject',
      TARGET,
      {
        action: 'recovery_clear' as const,
        subject: 'oauth/other',
        operation_id: TARGET.operation_id,
      },
    ],
    [
      'mismatched operation_id',
      TARGET,
      {
        action: 'recovery_clear' as const,
        subject: TARGET.subject,
        operation_id: OTHER_OPERATION_ID,
      },
    ],
    [
      'unexpected binding when recoveryClear was omitted',
      undefined,
      { action: 'recovery_clear' as const, ...TARGET },
    ],
  ])('rejects %s as BAD_GATEWAY', async (_label, recoveryClear, binding) => {
    await givenMintedStaffToken(binding);

    await expect(
      mintOperatorBrowserToken(staffContext(), {
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        ...(recoveryClear === undefined ? {} : { recoveryClear }),
        unavailable,
      })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Invalid UTS staff token',
    });
  });

  it('rejects recoveryClear on a non-recovery scope even when the minted token is unbound', async () => {
    await givenMintedStaffToken(undefined, 'uts:pats.manage');

    await expect(
      mintOperatorBrowserToken(staffContext(), {
        scope: 'uts:pats.manage',
        recoveryClear: TARGET,
        unavailable,
      })
    ).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
      message: 'Invalid UTS staff token',
    });
  });
});
