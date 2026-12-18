import crypto from 'node:crypto';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextRequest, NextResponse } from 'next/server';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import type * as UserServer from '@kilocode/web-shared/lib/user/server';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as DomainGates from '@kilocode/web-shared/lib/user/domain-gates';
import type * as OrganizationUtils from '@kilocode/web-shared/routers/organizations/utils';
import type * as SsoPolicy from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as ProviderOAuthAttempts from '@/lib/integrations/provider-oauth-attempts';
import type * as AppShellFlow from '@/lib/integrations/oauth/app-shell-flow';
import type * as AppShellSession from '@/lib/app-shell/session';
import type * as CommonModule from './common';
import type * as SignedToken from '@/lib/signed-token';
import { createOAuthState } from '@/lib/integrations/oauth-state';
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
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(),
  cancelProviderOAuthAttempt: jest.fn(),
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
const { ensureMemberOrganizationAccess } = jest.requireMock<typeof OrganizationUtils>(
  '@kilocode/web-shared/routers/organizations/utils'
);
const { assertOrganizationSso } = jest.requireMock<typeof SsoPolicy>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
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
  assertOAuthOrganizationSso,
  buildCallbackActorOrganizationSsoContext,
  buildInteractiveOrganizationSsoContext,
  cancelMissingCodeProviderOAuthAttempt,
  organizationAccessDenialErrorCode,
  resolveOAuthCallbackActor,
} = jest.requireActual<typeof CommonModule>('./common');

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockFindUserById = jest.mocked(findUserById);
const mockIsUserBlacklistedByDomain = jest.mocked(isUserBlacklistedByDomain);
const mockEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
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
  test('preserves the full authenticated response on a web-session actor', async () => {
    const user = shellUser(USER_ID);
    const auth = {
      user,
      authFailedResponse: null,
      userBearerFamily: 'uts',
      utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'org_workos_1' },
      signedOrganizationId: 'org_1',
      ssoSourceOrganizationId: 'org_1',
      browserSessionSsoOrganization: 'org_workos_1',
    };
    mockGetUserFromAuth.mockResolvedValue(auth as never);

    const actor = await resolveOAuthCallbackActor({
      request: callbackRequest(),
      rawState: null,
      verified: null,
    });

    expect(actor).toEqual({ status: 'web_session', user, auth });
  });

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
});

describe('buildInteractiveOrganizationSsoContext', () => {
  test('builds browserSso from direct and inherited organization SSO provenance', () => {
    expect(
      buildInteractiveOrganizationSsoContext({
        ssoSourceOrganizationId: 'org_1',
        browserSessionSsoOrganization: 'org_workos_1',
      } as never)
    ).toEqual({
      browserSso: {
        ssoOrganizationId: 'org_1',
        workosOrganizationId: 'org_workos_1',
      },
    });
  });

  test('still populates browserSso when a browser session carries no SSO provenance', () => {
    expect(buildInteractiveOrganizationSsoContext({} as never)).toEqual({
      browserSso: {},
    });
  });

  test('preserves interactive UTS bearer provenance without setting browserSso', () => {
    expect(
      buildInteractiveOrganizationSsoContext({
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'org_workos_1' },
        signedOrganizationId: 'org_1',
        ssoSourceOrganizationId: 'ignored-browser-org',
      } as never)
    ).toEqual({
      userBearerFamily: 'uts',
      utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'org_workos_1' },
      signedOrganizationId: 'org_1',
    });
  });
});

describe('buildCallbackActorOrganizationSsoContext', () => {
  test('forwards verified browser SSO provenance for an app-shell actor', () => {
    expect(
      buildCallbackActorOrganizationSsoContext({
        status: 'app_shell',
        user: shellUser(USER_ID),
        browserSso: { ssoOrganizationId: 'org_1', workosOrganizationId: 'org_workos_1' },
      })
    ).toEqual({
      browserSso: { ssoOrganizationId: 'org_1', workosOrganizationId: 'org_workos_1' },
    });
  });

  test('fails closed with an empty browserSso context for a legacy shell actor', () => {
    expect(
      buildCallbackActorOrganizationSsoContext({
        status: 'app_shell',
        user: shellUser(USER_ID),
        browserSso: {},
      })
    ).toEqual({ browserSso: {} });
  });
});

describe('resolveOAuthCallbackActor app-shell SSO provenance', () => {
  test('forwards scoped UTS browser SSO provenance into the app-shell actor', async () => {
    const user = shellUser(USER_ID);
    const mockScoped = jest.mocked(readScopedUtsBrowserSession);
    mockScoped.mockResolvedValue({
      status: 'active',
      user,
      userId: USER_ID,
      sessionId: 'original-session',
      ssoSourceOrganizationId: 'org_1',
      browserSessionSsoOrganization: 'org_workos_1',
    });

    const actor = await resolveOAuthCallbackActor({
      request: callbackRequest(await flowCookie(null, 'original-session')),
      rawState: RAW_STATE,
      verified: VERIFIED,
    });

    expect(actor).toMatchObject({
      status: 'app_shell',
      browserSso: { ssoOrganizationId: 'org_1', workosOrganizationId: 'org_workos_1' },
    });
    if (actor.status === 'unauthenticated') throw new Error('expected active actor');
    expect(buildCallbackActorOrganizationSsoContext(actor)).toEqual({
      browserSso: { ssoOrganizationId: 'org_1', workosOrganizationId: 'org_workos_1' },
    });
  });
});

describe('organizationAccessDenialErrorCode', () => {
  test('maps an organization SSO denial to sso_required', () => {
    expect(
      organizationAccessDenialErrorCode(
        new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
      )
    ).toBe('sso_required');
  });

  test('does not misclassify another FORBIDDEN TRPCError as an SSO denial', () => {
    expect(
      organizationAccessDenialErrorCode(
        new TRPCError({ code: 'FORBIDDEN', message: 'Billing role required' })
      )
    ).toBeNull();
  });

  test('returns null for an SSO policy lookup outage', () => {
    expect(
      organizationAccessDenialErrorCode(
        new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Organization SSO policy is unavailable',
        })
      )
    ).toBeNull();
  });
});

describe('assertOAuthOrganizationSso', () => {
  test('checks the live SSO policy with the lowercased organization id', async () => {
    const context = { browserSso: { ssoOrganizationId: 'org_1' } };
    mockAssertOrganizationSso.mockResolvedValue(undefined);

    await assertOAuthOrganizationSso(context, 'ORG-UPPER');

    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(context, 'org-upper');
  });

  test('does not consult SSO policy for a personal owner', async () => {
    await assertOAuthOrganizationSso({ browserSso: {} }, null);

    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });
});

describe('cancelMissingCodeProviderOAuthAttempt', () => {
  const ORGANIZATION_ID = 'org-fixture-for-cancel-check';

  test('checks organization SSO before cancelling an organization attempt', async () => {
    mockEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    const state = await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
      provider: 'slack',
      purpose: 'provider_install',
    });

    await expect(
      cancelMissingCodeProviderOAuthAttempt({
        state,
        user: { id: USER_ID } as never,
        provider: 'slack',
        organizationSsoContext: { browserSso: {} },
      })
    ).rejects.toThrow('This organization requires SSO sign-in');

    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORGANIZATION_ID);
    expect(mockCancelProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('cancels a personal attempt without consulting organization SSO', async () => {
    mockCancelProviderOAuthAttempt.mockResolvedValue(true);
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'slack',
      purpose: 'provider_install',
    });

    await expect(
      cancelMissingCodeProviderOAuthAttempt({
        state,
        user: { id: USER_ID } as never,
        provider: 'slack',
        organizationSsoContext: { browserSso: {} },
      })
    ).resolves.toBe(true);

    expect(mockEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockCancelProviderOAuthAttempt).toHaveBeenCalledTimes(1);
  });
});
