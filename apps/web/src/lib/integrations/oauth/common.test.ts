import crypto from 'node:crypto';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import type * as UserServer from '@kilocode/web-shared/lib/user/server';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as DomainGates from '@kilocode/web-shared/lib/user/domain-gates';
import type * as AppShellFlow from '@/lib/integrations/oauth/app-shell-flow';
import type * as AppShellSession from '@/lib/app-shell/session';
import type * as CommonModule from './common';
import type * as OAuthState from '@/lib/integrations/oauth-state';
import type * as ProviderOAuthAttempts from '@/lib/integrations/provider-oauth-attempts';
import type * as SignedToken from '@/lib/signed-token';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
  readScopedUtsBrowserSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({ findUserById: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(),
  cancelProviderOAuthAttempt: jest.fn(async () => true),
}));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked modules and the module under test are required here, after the
// mocks are registered.
const { getUserFromAuth, readScopedUtsBrowserSession } = jest.requireMock<typeof UserServer>(
  '@kilocode/web-shared/lib/user/server'
);
const { findUserById } = jest.requireMock<typeof FindUserById>(
  '@kilocode/web-shared/lib/user/find-user-by-id'
);
const { isUserBlacklistedByDomain } = jest.requireMock<typeof DomainGates>(
  '@kilocode/web-shared/lib/user/domain-gates'
);
const { createOAuthState } = jest.requireActual<typeof OAuthState>(
  '@/lib/integrations/oauth-state'
);
const { cancelProviderOAuthAttempt } = jest.requireMock<typeof ProviderOAuthAttempts>(
  '@/lib/integrations/provider-oauth-attempts'
);
const { createAppShellFlowToken } = jest.requireActual<typeof AppShellFlow>(
  '@/lib/integrations/oauth/app-shell-flow'
);
const { bindAppShellSession } =
  jest.requireActual<typeof AppShellSession>('@/lib/app-shell/session');
const { createSignedToken } = jest.requireActual<typeof SignedToken>('@/lib/signed-token');
const {
  resolveOAuthCallbackActor,
  signedOrganizationScopeRefusal,
  cancelMissingCodeProviderOAuthAttempt,
} = jest.requireActual<typeof CommonModule>('./common');

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockFindUserById = jest.mocked(findUserById);
const mockIsUserBlacklistedByDomain = jest.mocked(isUserBlacklistedByDomain);
const mockCancelProviderOAuthAttempt = jest.mocked(cancelProviderOAuthAttempt);

const USER_ID = 'user-1';
const RAW_STATE = 'signed-state-for-this-attempt';
const VERIFIED = { userId: USER_ID, appShell: true };

function callbackRequest(cookie?: string): NextRequest {
  return new NextRequest(
    `http://localhost:3000/api/integrations/slack/callback?state=${RAW_STATE}`,
    { headers: cookie ? { cookie } : undefined }
  );
}

async function flowCookie(
  webSessionPepper: string | null = null,
  utsSessionId: string | null = null
): Promise<string> {
  const token = await createAppShellFlowToken({
    session: bindAppShellSession(USER_ID, webSessionPepper, utsSessionId),
    state: RAW_STATE,
  });
  return `kilo_app_shell_flow=${token}`;
}

beforeEach(() => {
  jest.resetAllMocks();
  // The in-app browser has no web session: only the shell's state and its flow
  // cookie can identify the caller.
  mockGetUserFromAuth.mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json(failureResult('unauthenticated'), { status: 401 }),
  });
  mockIsUserBlacklistedByDomain.mockResolvedValue(false);
});

describe('resolveOAuthCallbackActor', () => {
  test('accepts an active account named by shell state plus the matching flow cookie', async () => {
    mockFindUserById.mockResolvedValue(shellUser(USER_ID));

    const actor = await resolveOAuthCallbackActor({
      request: callbackRequest(await flowCookie()),
      rawState: RAW_STATE,
      verified: VERIFIED,
    });

    expect(actor).toMatchObject({ status: 'app_shell', user: { id: USER_ID } });
  });

  test('requires the original live UTS session even when the same user has a web login', async () => {
    const user = shellUser(USER_ID);
    mockGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    const input = {
      request: callbackRequest(await flowCookie(null, 'original-session')),
      rawState: RAW_STATE,
      verified: VERIFIED,
    };
    const mockScoped = jest.mocked(readScopedUtsBrowserSession);
    mockScoped.mockResolvedValue({
      status: 'active',
      sessionId: 'other-session',
      userId: USER_ID,
      user,
    });
    await expect(resolveOAuthCallbackActor(input)).resolves.toEqual({ status: 'unauthenticated' });
    mockScoped.mockResolvedValue({
      status: 'active',
      sessionId: 'original-session',
      userId: USER_ID,
      user,
    });
    await expect(resolveOAuthCallbackActor(input)).resolves.toMatchObject({
      status: 'app_shell',
      user: { id: USER_ID },
    });
    mockScoped.mockResolvedValue(null);
    await expect(resolveOAuthCallbackActor(input)).resolves.toEqual({ status: 'unauthenticated' });
  });

  test('refuses a flow started before the web-session pepper rotated', async () => {
    mockFindUserById.mockResolvedValue({ ...shellUser(USER_ID), web_session_pepper: 'pepper-2' });

    await expect(
      resolveOAuthCallbackActor({
        request: callbackRequest(await flowCookie('pepper-1')),
        rawState: RAW_STATE,
        verified: VERIFIED,
      })
    ).resolves.toEqual({ status: 'unauthenticated' });
  });

  test('refuses an account blocked after the state was minted', async () => {
    mockFindUserById.mockResolvedValue({
      ...shellUser(USER_ID),
      blocked_at: '2026-01-02T00:00:00.000Z',
    });

    await expect(
      resolveOAuthCallbackActor({
        request: callbackRequest(await flowCookie()),
        rawState: RAW_STATE,
        verified: VERIFIED,
      })
    ).resolves.toEqual({ status: 'unauthenticated' });
  });

  test('refuses an account on a blocklisted email domain', async () => {
    mockFindUserById.mockResolvedValue(shellUser(USER_ID));
    mockIsUserBlacklistedByDomain.mockResolvedValue(true);

    await expect(
      resolveOAuthCallbackActor({
        request: callbackRequest(await flowCookie()),
        rawState: RAW_STATE,
        verified: VERIFIED,
      })
    ).resolves.toEqual({ status: 'unauthenticated' });
  });

  test('refuses shell state without the flow cookie', async () => {
    mockFindUserById.mockResolvedValue(shellUser(USER_ID));

    await expect(
      resolveOAuthCallbackActor({
        request: callbackRequest(),
        rawState: RAW_STATE,
        verified: VERIFIED,
      })
    ).resolves.toEqual({ status: 'unauthenticated' });
    expect(mockFindUserById).not.toHaveBeenCalled();
  });

  test('refuses another signed token that names the shell user and this state', async () => {
    mockFindUserById.mockResolvedValue(shellUser(USER_ID));
    const session = bindAppShellSession(USER_ID, null);
    const stateHash = crypto.createHash('sha256').update(RAW_STATE).digest('hex');

    // A shell session token, and a flow token minted before flows carried a
    // purpose, both share the signing key and the payload shape.
    for (const purpose of ['app-shell-session', undefined]) {
      const token = await createSignedToken({ purpose, ...session, stateHash });
      await expect(
        resolveOAuthCallbackActor({
          request: callbackRequest(`kilo_app_shell_flow=${token}`),
          rawState: RAW_STATE,
          verified: VERIFIED,
        })
      ).resolves.toEqual({ status: 'unauthenticated' });
    }
    expect(mockFindUserById).not.toHaveBeenCalled();
  });

  test('preserves the credential signed organization on a web session', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: shellUser(USER_ID),
      authFailedResponse: null,
      signedOrganizationId: 'org-a',
    });

    await expect(
      resolveOAuthCallbackActor({
        request: callbackRequest(),
        rawState: null,
        verified: null,
      })
    ).resolves.toMatchObject({
      status: 'web_session',
      user: { id: USER_ID },
      signedOrganizationId: 'org-a',
    });
  });
});

describe('signedOrganizationScopeRefusal', () => {
  test('allows unscoped credentials and matching organizations case-insensitively', () => {
    expect(signedOrganizationScopeRefusal(undefined, null)).toBeNull();
    expect(signedOrganizationScopeRefusal(undefined, 'org-b')).toBeNull();
    expect(signedOrganizationScopeRefusal('org-a', 'ORG-A')).toBeNull();
    expect(signedOrganizationScopeRefusal('ORG-A', 'org-a')).toBeNull();
  });

  test.each([null, undefined, '', 'org-b'])(
    'refuses an organization-scoped credential targeting %p',
    async organizationId => {
      const refusal = signedOrganizationScopeRefusal('org-a', organizationId);

      expect(refusal?.status).toBe(403);
      expect(refusal?.headers.get('cache-control')).toBe('no-store');
      await expect(refusal?.json()).resolves.toEqual({ error: 'org_mismatch' });
    }
  );
});

describe('cancelMissingCodeProviderOAuthAttempt signed organization scope', () => {
  test('does not cancel an attempt owned by a personal account or another organization', async () => {
    for (const owner of [`user_${USER_ID}`, 'org_org-b']) {
      const state = await createOAuthState(owner, USER_ID, undefined, {
        provider: 'slack',
        purpose: 'provider_install',
      });

      await expect(
        cancelMissingCodeProviderOAuthAttempt({
          state,
          user: shellUser(USER_ID),
          provider: 'slack',
          signedOrganizationId: 'org-a',
        })
      ).resolves.toBe(false);
    }

    expect(mockCancelProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('cancels an attempt owned by the credential signed organization', async () => {
    mockCancelProviderOAuthAttempt.mockResolvedValue(true);
    const state = await createOAuthState('org_org-a', USER_ID, undefined, {
      provider: 'slack',
      purpose: 'provider_install',
    });

    await expect(
      cancelMissingCodeProviderOAuthAttempt({
        state,
        user: shellUser(USER_ID),
        provider: 'slack',
        signedOrganizationId: 'ORG-A',
      })
    ).resolves.toBe(true);

    expect(mockCancelProviderOAuthAttempt).toHaveBeenCalledWith({
      actorUserId: USER_ID,
      owner: { type: 'org', id: 'org-a' },
      provider: 'slack',
      state,
      purpose: 'provider_install',
    });
  });
});
