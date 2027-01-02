import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  attachLinearBotLinkCookie,
  createLinearBotLinkState,
  rememberLinearBotLinkState,
} from '@/lib/bot/linear-link-state';
import { verifyLinearLinkToken } from '@/lib/bot/linear-link-token';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegrationById,
} from '@/lib/bot/platform-helpers';
import { getLinearUserOAuthUrl } from '@/lib/integrations/linear-service';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { TRPCError } from '@trpc/server';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

const mockIsEnabledForBot = jest.fn();
let mockSsoPolicy: EffectiveOrganizationSsoPolicy | 'error' = {
  status: 'not_required',
  organizationId: 'org_1',
};
const mockAssertOrganizationSso = jest.fn(
  async (ctx: InteractiveOrganizationSsoContext, organizationId: string) => {
    if (mockSsoPolicy === 'error') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });
    }
    const policy = mockSsoPolicy;
    const utsSso = ctx.utsInteractiveSso;
    let admitted: boolean;
    if (ctx.userBearerFamily !== 'uts' || utsSso === undefined) {
      if (ctx.browserSso === undefined) return;
      admitted = admitsSsoPolicy(
        policy,
        browserSsoProof({
          kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
          workosOrganizationId: ctx.browserSso.workosOrganizationId,
        })
      );
    } else {
      admitted = admitsSsoPolicy(
        policy,
        interactiveSsoProof({
          amr: utsSso.amr,
          tokenOrganizationId: ctx.signedOrganizationId,
          ...(utsSso.ssoOrganizationId !== undefined && {
            workosOrganizationId: utsSso.ssoOrganizationId,
          }),
        })
      );
    }
    if (!admitted) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `This organization requires SSO sign-in (${organizationId})`,
      });
    }
  }
);

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: (ctx: InteractiveOrganizationSsoContext, organizationId: string) =>
    mockAssertOrganizationSso(ctx, organizationId),
}));
jest.mock('@/lib/bot/linear-link-state');
jest.mock('@/lib/bot/linear-link-token');
jest.mock('@/lib/bot/platform-helpers');
jest.mock('@/lib/integrations/linear-service', () => ({
  getLinearUserOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: async () => ({ isEnabledForBot: mockIsEnabledForBot }),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedCreateLinearBotLinkState = jest.mocked(createLinearBotLinkState);
const mockedRememberLinearBotLinkState = jest.mocked(rememberLinearBotLinkState);
const mockedAttachLinearBotLinkCookie = jest.mocked(attachLinearBotLinkCookie);
const mockedVerifyLinearLinkToken = jest.mocked(verifyLinearLinkToken);
const mockedGetPlatformIntegrationById = jest.mocked(getPlatformIntegrationById);
const mockedCanKiloUserAccessPlatformIntegration = jest.mocked(
  canKiloUserAccessPlatformIntegration
);
const mockedGetLinearUserOAuthUrl = jest.mocked(getLinearUserOAuthUrl);

const REQUIRED_SSO_POLICY: EffectiveOrganizationSsoPolicy = {
  status: 'required',
  organizationId: 'org_1',
  source: 'self',
  sourceOrganizationId: 'org_1',
  domains: ['example.com'],
  workosOrganizationId: 'org_workos_1',
};

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const PLATFORM_INTEGRATION_ID = 'pi_linear_1';
const ORGANIZATION_ID = 'org-linear-123';

function makeRequest(path: string) {
  return new NextRequest(`http://localhost:3000${path}`);
}

function expectRedirectLocation(response: Response, expected: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  expect(location).toBe(expected);
}

describe('GET /linear/link', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSsoPolicy = { status: 'not_required', organizationId: 'org_1' };

    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedVerifyLinearLinkToken.mockResolvedValue({
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    mockedCreateLinearBotLinkState.mockResolvedValue('signed-state');
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: 'org_1',
      owned_by_user_id: null,
      metadata: { bot_enabled: true },
    } as never);
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(true);
    mockIsEnabledForBot.mockReturnValue(true);
    mockedGetLinearUserOAuthUrl.mockReturnValue(
      'https://linear.app/oauth/authorize?actor=user&scope=read&state=signed-state'
    );
  });

  test('rejects requests without a token', async () => {
    mockedVerifyLinearLinkToken.mockResolvedValue(null);
    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link'));

    expect(response.status).toBe(400);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('rejects tampered or expired tokens', async () => {
    mockedVerifyLinearLinkToken.mockResolvedValue(null);
    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=bogus'));

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toContain('Link Expired');
  });

  test('redirects unauthenticated users to sign-in preserving the signed token', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('Unauthorized'), { status: 401 }),
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe('/linear/link?token=signed-token');
  });

  test('returns 404 when the integration has been removed since the token was issued', async () => {
    mockedGetPlatformIntegrationById.mockRejectedValue(
      new Error('Could not find platform integration pi_linear_1')
    );

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(404);
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
    expect(mockedGetLinearUserOAuthUrl).not.toHaveBeenCalled();
  });

  test('returns 404 when the integration is not for the linear platform', async () => {
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.SLACK,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: 'org_1',
      owned_by_user_id: null,
      metadata: { bot_enabled: true },
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(404);
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('returns 404 when the integration platform_installation_id does not match the token', async () => {
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: 'other-org',
      owned_by_organization_id: 'org_1',
      owned_by_user_id: null,
      metadata: { bot_enabled: true },
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(404);
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('returns 404 when bot is not enabled for the integration', async () => {
    mockIsEnabledForBot.mockReturnValue(false);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toContain(
      'Linear linking is not enabled for this integration'
    );
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('returns 403 when the Kilo user cannot access the integration owner', async () => {
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(false);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(403);
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('redirects to Linear OAuth with the signed state on the happy path', async () => {
    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      'https://linear.app/oauth/authorize?actor=user&scope=read&state=signed-state'
    );
    expect(mockedCreateLinearBotLinkState).toHaveBeenCalledWith({
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(mockedGetLinearUserOAuthUrl).toHaveBeenCalledWith('signed-state');
    expect(mockedRememberLinearBotLinkState).toHaveBeenCalledWith('signed-state', {
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(mockedAttachLinearBotLinkCookie).toHaveBeenCalledWith(expect.anything(), {
      userId: USER_ID,
      state: 'signed-state',
    });
  });

  test('rejects a non-SSO session linking into an SSO-enforced organization with 403', async () => {
    mockSsoPolicy = REQUIRED_SSO_POLICY;

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toContain('This organization requires SSO sign-in');
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
    expect(mockedGetLinearUserOAuthUrl).not.toHaveBeenCalled();
  });

  test('rejects a session with mismatched organization SSO provenance with 403', async () => {
    mockSsoPolicy = REQUIRED_SSO_POLICY;
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      ssoSourceOrganizationId: 'some-other-org',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(403);
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('allows a session that authenticated through the organization SSO provider', async () => {
    mockSsoPolicy = REQUIRED_SSO_POLICY;
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      ssoSourceOrganizationId: 'org_1',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    expect(mockedCreateLinearBotLinkState).toHaveBeenCalledTimes(1);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSso: { ssoOrganizationId: 'org_1' },
      }),
      'org_1'
    );
  });

  test('allows an inherited-parent SSO session via its WorkOS organization', async () => {
    mockSsoPolicy = {
      status: 'required',
      organizationId: 'org_1',
      source: 'direct_parent',
      sourceOrganizationId: 'parent-org',
      domains: ['example.com'],
      workosOrganizationId: 'org_workos_parent',
    };
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      browserSessionSsoOrganization: 'org_workos_parent',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    expect(mockedCreateLinearBotLinkState).toHaveBeenCalledTimes(1);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSso: { workosOrganizationId: 'org_workos_parent' },
      }),
      'org_1'
    );
  });

  test('allows a non-SSO organization session when SSO is not required', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      ssoSourceOrganizationId: 'org_1',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    expect(mockedCreateLinearBotLinkState).toHaveBeenCalledTimes(1);
  });

  test('does not enforce organization SSO for a personal integration', async () => {
    mockSsoPolicy = 'error';
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: null,
      owned_by_user_id: USER_ID,
      metadata: { bot_enabled: true },
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedCreateLinearBotLinkState).toHaveBeenCalledTimes(1);
  });

  test('checks membership before organization SSO policy', async () => {
    mockSsoPolicy = 'error';
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(false);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(403);
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('rejects an organization-scoped bearer token targeting another organization', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'org_other',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(403);
    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('rejects an organization-scoped bearer token targeting a personal integration', async () => {
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: null,
      owned_by_user_id: USER_ID,
      metadata: { bot_enabled: true },
    } as never);
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'org_1',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(403);
    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('rejects a personal-scope-only bearer token targeting an organization integration', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(403);
    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
  });

  test('allows a personal-scope-only bearer token targeting a personal integration', async () => {
    mockSsoPolicy = 'error';
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: null,
      owned_by_user_id: USER_ID,
      metadata: { bot_enabled: true },
    } as never);
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    expect(mockedCreateLinearBotLinkState).toHaveBeenCalledTimes(1);
  });

  test('allows a signed organization token matching the integration owner case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'ORG_1',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(307);
    expect(mockedCreateLinearBotLinkState).toHaveBeenCalledTimes(1);
  });

  test('fails closed with 503 when the organization SSO policy is unavailable', async () => {
    mockSsoPolicy = 'error';

    const { GET } = await import('./route');
    const response = await GET(makeRequest('/linear/link?token=signed-token'));

    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toContain('Organization SSO policy is unavailable');
    expect(mockedCreateLinearBotLinkState).not.toHaveBeenCalled();
    expect(mockedGetLinearUserOAuthUrl).not.toHaveBeenCalled();
  });
});
