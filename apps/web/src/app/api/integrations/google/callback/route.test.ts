import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getInstanceById } from '@/lib/kiloclaw/instance-registry';
import {
  exchangeGoogleOAuthCode,
  GoogleOAuthCapabilityScopesNotGrantedError,
} from '@/lib/integrations/google-service';
import { upsertKiloClawGoogleOAuthConnection } from '@/lib/kiloclaw/google-oauth-connections';
import { verifyGoogleOAuthState } from '@/lib/integrations/google/oauth-state';
import { captureException, captureMessage } from '@sentry/nextjs';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
const mockedEnsureMemberOrganizationAccess = jest.fn();
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: mockedEnsureMemberOrganizationAccess,
}));
const mockedRequireKiloClawAccess = jest.fn();
jest.mock('@/lib/kiloclaw/access-gate', () => ({
  requireKiloClawAccess: mockedRequireKiloClawAccess,
}));
const mockedRequireOrganizationKiloClawComputeEntitlement = jest.fn();
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireOrganizationKiloClawComputeEntitlement:
    mockedRequireOrganizationKiloClawComputeEntitlement,
}));
jest.mock('@/lib/kiloclaw/instance-registry');
jest.mock('@/lib/integrations/google-service');
jest.mock('@/lib/kiloclaw/google-oauth-connections');
jest.mock('@/lib/integrations/google/oauth-state');
const mockedUpdateGoogleOAuthConnection = jest.fn();
jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KiloClawInternalClient: jest.fn().mockImplementation(() => ({
    updateGoogleOAuthConnection: mockedUpdateGoogleOAuthConnection,
  })),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedGetInstanceById = jest.mocked(getInstanceById);
const mockedExchangeGoogleOAuthCode = jest.mocked(exchangeGoogleOAuthCode);
const mockedUpsertKiloClawGoogleOAuthConnection = jest.mocked(upsertKiloClawGoogleOAuthConnection);
const mockedVerifyGoogleOAuthState = jest.mocked(verifyGoogleOAuthState);
const mockedCaptureMessage = jest.mocked(captureMessage);
const mockedCaptureException = jest.mocked(captureException);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORG_ID = 'a32ba169-8d90-43f6-98ee-95e509a1b06b';
const INSTANCE_ID = '62f96e7b-e010-4a4f-badb-85af870b9fd9';

function makeRequest(pathWithQuery: string) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

function serializeTelemetry(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (entry instanceof Error) {
      return { name: entry.name, message: entry.message, stack: entry.stack };
    }
    return entry;
  });
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

describe('GET /api/integrations/google/callback', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedAssertOrganizationSso.mockResolvedValue(undefined);

    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'user', id: USER_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    mockedGetInstanceById.mockResolvedValue({
      id: INSTANCE_ID,
      userId: USER_ID,
      organizationId: null,
    } as never);

    mockedExchangeGoogleOAuthCode.mockResolvedValue({
      refreshToken: 'refresh-token',
      grantedScopes: [
        'https://www.googleapis.com/auth/calendar.readonly',
        'https://www.googleapis.com/auth/userinfo.email',
        'openid',
      ],
      googleSubject: 'google-subject-123',
      googleEmail: 'user@example.com',
      expiresAt: null,
    });

    mockedUpsertKiloClawGoogleOAuthConnection.mockResolvedValue({
      status: 'active',
      accountEmail: 'user@example.com',
      scopes: [
        'https://www.googleapis.com/auth/calendar.readonly',
        'https://www.googleapis.com/auth/userinfo.email',
        'openid',
      ],
      capabilities: ['calendar_read'],
    });
    mockedUpdateGoogleOAuthConnection.mockResolvedValue({
      googleOAuthConnected: true,
      googleOAuthStatus: 'active',
    });
  });

  test('redirects to sign-in when auth fails', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('Unauthorized'), { status: 401 }),
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/users/sign_in');
  });

  test('redirects personal success flow to returnTo when state carries one', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'user', id: USER_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
      returnTo: '/claw/new?step=calendar',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/new?step=calendar&success=google_connected');
  });

  test('redirects personal error flow to returnTo when state carries one', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'user', id: USER_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
      returnTo: '/claw/new?step=calendar',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?error=access_denied&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/new?step=calendar&error=access_denied');
  });

  test('redirects missing Calendar permission back to onboarding without capturing an exception', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'user', id: USER_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
      returnTo: '/claw/new?step=calendar',
    });
    mockedExchangeGoogleOAuthCode.mockRejectedValue(
      new GoogleOAuthCapabilityScopesNotGrantedError()
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/new?step=calendar&error=missing_permissions');
    expect(mockedCaptureException).not.toHaveBeenCalled();
    expect(mockedUpsertKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('redirects personal success flow to personal claw settings', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/settings?success=google_connected');
    expect(mockedRequireKiloClawAccess).toHaveBeenCalledWith(USER_ID);
    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedRequireOrganizationKiloClawComputeEntitlement).not.toHaveBeenCalled();
    expect(mockedExchangeGoogleOAuthCode).toHaveBeenCalledWith('abc', ['calendar_read']);
    expect(mockedUpsertKiloClawGoogleOAuthConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        instanceId: INSTANCE_ID,
      })
    );
    expect(mockedUpdateGoogleOAuthConnection).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({
        googleOAuthConnection: expect.objectContaining({
          status: 'active',
          accountEmail: 'user@example.com',
        }),
      }),
      INSTANCE_ID
    );
  });

  test('does not persist personal OAuth callback after KiloClaw access expires', async () => {
    mockedRequireKiloClawAccess.mockRejectedValue(new Error('access denied'));

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/settings?error=connection_failed');
    expect(mockedExchangeGoogleOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalledWith(expect.any(Error), expect.any(Object));
  });

  test('redirects org success flow to org claw settings', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    mockedGetInstanceById.mockResolvedValue({
      id: INSTANCE_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?success=google_connected`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith({ id: USER_ID }, ORG_ID);
    expect(mockedRequireOrganizationKiloClawComputeEntitlement).toHaveBeenCalledWith(ORG_ID);
    expect(mockedRequireKiloClawAccess).not.toHaveBeenCalled();
  });

  test('allows different org admin than instance creator to complete callback', async () => {
    const CREATOR_ID = 'f19f4f22-b25e-4f8b-9f52-5b4ab2b4d9ec';

    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    mockedGetInstanceById.mockResolvedValue({
      id: INSTANCE_ID,
      userId: CREATOR_ID,
      organizationId: ORG_ID,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?success=google_connected`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith({ id: USER_ID }, ORG_ID);
  });

  test('redirects personal OAuth provider errors to personal claw settings', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?error=access_denied&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/settings?error=access_denied');
    expect(mockedCaptureMessage).toHaveBeenCalledWith('Google OAuth error', expect.any(Object));
    expect(mockedCaptureMessage).toHaveBeenCalledWith(
      'Google OAuth error',
      expect.objectContaining({
        extra: expect.objectContaining({
          hasCode: false,
          hasState: true,
          stateHash: expect.any(String),
          error: 'access_denied',
        }),
      })
    );

    const call = mockedCaptureMessage.mock.calls.find(
      ([message]) => message === 'Google OAuth error'
    );
    const payload = call?.[1] as { extra?: Record<string, unknown> } | undefined;
    expect(payload?.extra).not.toHaveProperty('state');
    expect(payload?.extra).not.toHaveProperty('allParams');
  });

  test('redirects org OAuth provider errors to org claw settings', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        '/api/integrations/google/callback?error=access_denied&error_description=user%20cancelled&state=signed-org'
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?error=user%20cancelled`
    );
  });

  test('redirects invalid state to personal claw settings invalid_state', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue(null);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=invalid') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/settings?error=invalid_state');
    expect(mockedCaptureMessage).toHaveBeenCalledWith(
      'Google callback invalid or tampered state',
      expect.any(Object)
    );
    expect(mockedCaptureMessage).toHaveBeenCalledWith(
      'Google callback invalid or tampered state',
      expect.objectContaining({
        extra: expect.objectContaining({
          hasCode: true,
          hasState: true,
          stateHash: expect.any(String),
          error: null,
        }),
      })
    );

    const call = mockedCaptureMessage.mock.calls.find(
      ([message]) => message === 'Google callback invalid or tampered state'
    );
    const payload = call?.[1] as { extra?: Record<string, unknown> } | undefined;
    expect(payload?.extra).not.toHaveProperty('state');
    expect(payload?.extra).not.toHaveProperty('allParams');
  });

  test('redirects unexpected failures to org claw settings when state indicates org owner', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    mockedGetInstanceById.mockRejectedValue(new Error('db down'));

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?error=connection_failed`
    );
    expect(mockedCaptureException).toHaveBeenCalledWith(expect.any(Error), expect.any(Object));
  });

  test('refuses org-scoped token completing personal callback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORG_ID,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGetInstanceById).not.toHaveBeenCalled();
    expect(mockedExchangeGoogleOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedUpdateGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedCaptureMessage).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('refuses org-scoped token completing callback for another organization', async () => {
    const otherOrgId = '00000000-0000-0000-0000-000000000001';
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORG_ID,
    } as never);
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: otherOrgId },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGetInstanceById).not.toHaveBeenCalled();
    expect(mockedExchangeGoogleOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('refuses personal-scope-only credential completing an organization callback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedGetInstanceById).not.toHaveBeenCalled();
    expect(mockedExchangeGoogleOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('refuses uts-signed organization credential completing callback for another organization', async () => {
    const otherOrgId = '00000000-0000-0000-0000-000000000001';
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsSignedOrganizationId: ORG_ID,
    } as never);
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: otherOrgId },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedExchangeGoogleOAuthCode).not.toHaveBeenCalled();
  });

  test('admits org-scoped token completing callback for its own organization case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORG_ID.toUpperCase(),
    } as never);
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });
    mockedGetInstanceById.mockResolvedValue({
      id: INSTANCE_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?success=google_connected`
    );
    expect(mockedUpsertKiloClawGoogleOAuthConnection).toHaveBeenCalled();
  });

  test('enforces organization SSO with lowercased state organization id before instance lookup', async () => {
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID.toUpperCase() },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });
    mockedGetInstanceById.mockResolvedValue({
      id: INSTANCE_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockedAssertOrganizationSso.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockedEnsureMemberOrganizationAccess.mock.invocationCallOrder[0] ?? -1
    );
    expect(mockedAssertOrganizationSso.mock.invocationCallOrder[0]).toBeLessThan(
      mockedGetInstanceById.mock.invocationCallOrder[0] ?? -1
    );
  });

  test('forwards interactive UTS bearer SSO provenance to the organization SSO check', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      userBearerFamily: 'uts',
      utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'workos-org' },
      signedOrganizationId: ORG_ID,
    } as never);
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });
    mockedGetInstanceById.mockResolvedValue({
      id: INSTANCE_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      {
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'workos-org' },
        signedOrganizationId: ORG_ID,
      },
      ORG_ID
    );
  });

  test('fails closed without exchanging code when organization SSO is forbidden', async () => {
    mockedAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
      returnTo: '/claw/new?step=calendar',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/new?step=calendar&error=unauthorized');
    expect(mockedGetInstanceById).not.toHaveBeenCalled();
    expect(mockedExchangeGoogleOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedUpdateGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
    expect(mockedCaptureMessage).not.toHaveBeenCalled();
  });

  test('fails closed with connection_failed when organization SSO policy is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?error=connection_failed`
    );
    expect(mockedGetInstanceById).not.toHaveBeenCalled();
    expect(mockedExchangeGoogleOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedUpdateGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('checks organization membership before organization SSO', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );
    mockedVerifyGoogleOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      userId: USER_ID,
      instanceId: INSTANCE_ID,
      capabilities: ['calendar_read'],
    });

    const { GET } = await import('./route');
    await GET(makeRequest('/api/integrations/google/callback?code=abc&state=signed-org') as never);

    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedGetInstanceById).not.toHaveBeenCalled();
  });

  test('does not forward provider error canaries into Sentry telemetry', async () => {
    const PROVIDER_ERROR_CANARY = 'canary-email@example.invalid';
    const DESCRIPTION_CANARY = 'CANARY_ERROR_DESCRIPTION_MARKER';
    const STATE_CANARY = 'CANARY_OAUTH_STATE_MARKER';

    mockedVerifyGoogleOAuthState.mockResolvedValue(null);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/google/callback?error=${encodeURIComponent(PROVIDER_ERROR_CANARY)}&error_description=${encodeURIComponent(DESCRIPTION_CANARY)}&state=${STATE_CANARY}`
      ) as never
    );

    expect(response.status).toBe(307);
    const serializedTelemetry = serializeTelemetry(mockedCaptureMessage.mock.calls);
    expect(serializedTelemetry).not.toContain(PROVIDER_ERROR_CANARY);
    expect(serializedTelemetry).not.toContain(DESCRIPTION_CANARY);
    expect(serializedTelemetry).not.toContain(STATE_CANARY);

    const call = mockedCaptureMessage.mock.calls.find(
      ([message]) => message === 'Google callback invalid or tampered state'
    );
    const payload = call?.[1] as { extra?: Record<string, unknown> } | undefined;
    expect(payload?.extra).toEqual({
      hasCode: false,
      hasState: true,
      stateHash: expect.any(String),
      error: null,
      hasErrorDescription: true,
    });
  });

  test('does not forward unrecognized lowercase provider error codes into Sentry telemetry', async () => {
    const ERROR_CANARY = 'canary_provider_error_123';
    const STATE_CANARY = 'CANARY_OAUTH_STATE_MARKER';

    mockedVerifyGoogleOAuthState.mockResolvedValue(null);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/google/callback?error=${encodeURIComponent(ERROR_CANARY)}&state=${STATE_CANARY}`
      ) as never
    );

    expect(response.status).toBe(307);
    const serializedTelemetry = serializeTelemetry(mockedCaptureMessage.mock.calls);
    expect(serializedTelemetry).not.toContain(ERROR_CANARY);
    expect(serializedTelemetry).not.toContain(STATE_CANARY);

    const call = mockedCaptureMessage.mock.calls.find(
      ([message]) => message === 'Google callback invalid or tampered state'
    );
    const payload = call?.[1] as { extra?: Record<string, unknown> } | undefined;
    expect(payload?.extra).toEqual({
      hasCode: false,
      hasState: true,
      stateHash: expect.any(String),
      error: null,
      hasErrorDescription: false,
    });
  });

  test('does not log or capture raw caught errors containing PII or token canaries', async () => {
    const EMAIL_CANARY = 'CANARY_EMAIL_MARKER';
    const TOKEN_CANARY = 'CANARY_REFRESH_TOKEN_MARKER';
    const STATE_CANARY = 'CANARY_STATE_MARKER';
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      mockedGetInstanceById.mockRejectedValue(
        new Error(
          `insert failed accountEmail=${EMAIL_CANARY} refreshToken=${TOKEN_CANARY} state=${STATE_CANARY}`
        )
      );

      const { GET } = await import('./route');
      const response = await GET(
        makeRequest(`/api/integrations/google/callback?code=abc&state=${STATE_CANARY}`) as never
      );

      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/claw/settings?error=connection_failed');

      const consoleOutput = serializeTelemetry(consoleErrorSpy.mock.calls);
      expect(consoleOutput).not.toContain(EMAIL_CANARY);
      expect(consoleOutput).not.toContain(TOKEN_CANARY);
      expect(consoleOutput).not.toContain(STATE_CANARY);

      const sentryOutput = serializeTelemetry(mockedCaptureException.mock.calls);
      expect(sentryOutput).not.toContain(EMAIL_CANARY);
      expect(sentryOutput).not.toContain(TOKEN_CANARY);
      expect(sentryOutput).not.toContain(STATE_CANARY);

      const capturedError = mockedCaptureException.mock.calls[0]?.[0];
      expect(capturedError).toBeInstanceOf(Error);
      expect((capturedError as Error).message).toBe('Google OAuth callback failed');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test('does not copy frame-like lines embedded in a multiline error message into the sanitized stack', async () => {
    const MESSAGE_CANARY = 'CANARY_SECRET_EMBEDDED_FRAME';
    const FRAME_CANARY = 'at loadConnection (/workspace/src/db.ts:12:3)';
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const originalError = new Error(`raw failure\n    at ${MESSAGE_CANARY}`);
      originalError.name = 'DatabaseConnectionError';
      originalError.stack = [
        `DatabaseConnectionError: raw failure\n    at ${MESSAGE_CANARY}`,
        `    ${FRAME_CANARY}`,
        '    at GET (/workspace/src/app/api/integrations/google/callback/route.ts:42:5)',
      ].join('\n');
      mockedGetInstanceById.mockRejectedValue(originalError);

      const { GET } = await import('./route');
      const response = await GET(
        makeRequest('/api/integrations/google/callback?code=abc&state=state') as never
      );

      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/claw/settings?error=connection_failed');

      const sentryOutput = serializeTelemetry(mockedCaptureException.mock.calls);
      expect(sentryOutput).not.toContain(MESSAGE_CANARY);
      expect(sentryOutput).not.toContain('raw failure');

      const capturedError = mockedCaptureException.mock.calls[0]?.[0] as Error;
      expect(capturedError.stack).toBe(
        [
          'DatabaseConnectionError: Google OAuth callback failed',
          `    ${FRAME_CANARY}`,
          '    at GET (/workspace/src/app/api/integrations/google/callback/route.ts:42:5)',
        ].join('\n')
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test('logs structured bounded attribution and preserves original error name and stack frames', async () => {
    const RAW_MESSAGE_CANARY = 'raw failure canary CANARY_RAW_MESSAGE';
    const FRAME_CANARY = 'at loadConnection (/workspace/src/db.ts:12:3)';
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const originalError = new Error(RAW_MESSAGE_CANARY);
      originalError.name = 'DatabaseConnectionError';
      originalError.stack = [
        `DatabaseConnectionError: ${RAW_MESSAGE_CANARY}`,
        `    ${FRAME_CANARY}`,
        '    at GET (/workspace/src/app/api/integrations/google/callback/route.ts:42:5)',
      ].join('\n');
      mockedGetInstanceById.mockRejectedValue(originalError);

      const { GET } = await import('./route');
      const response = await GET(
        makeRequest('/api/integrations/google/callback?code=abc&state=state') as never
      );

      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/claw/settings?error=connection_failed');

      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const consoleOutput = serializeTelemetry(consoleErrorSpy.mock.calls);
      expect(consoleOutput).not.toContain(RAW_MESSAGE_CANARY);
      expect(consoleOutput).not.toContain('email=');
      const logEntry = JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0])) as Record<
        string,
        unknown
      >;
      expect(logEntry).toEqual({
        event: 'google_oauth_callback_failed',
        errorName: 'DatabaseConnectionError',
      });

      const capturedError = mockedCaptureException.mock.calls[0]?.[0] as Error;
      expect(capturedError).toBeInstanceOf(Error);
      expect(capturedError).not.toBe(originalError);
      expect(capturedError.name).toBe('DatabaseConnectionError');
      expect(capturedError.message).toBe('Google OAuth callback failed');
      expect(capturedError.stack).toBe(
        [
          'DatabaseConnectionError: Google OAuth callback failed',
          `    ${FRAME_CANARY}`,
          '    at GET (/workspace/src/app/api/integrations/google/callback/route.ts:42:5)',
        ].join('\n')
      );
      expect(serializeTelemetry(mockedCaptureException.mock.calls)).not.toContain(
        RAW_MESSAGE_CANARY
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test.each([
    {
      label: 'malformed error name',
      thrown: Object.assign(new Error('raw canary'), {
        name: 'Bad Name: CANARY_EMAIL@example.com',
      }),
      expectedErrorName: 'Error',
    },
    {
      label: 'non-Error throw',
      thrown: 'raw non-error canary CANARY_STATE',
      expectedErrorName: 'NonError',
    },
  ])('uses bounded error name for $label', async ({ thrown, expectedErrorName }) => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      mockedGetInstanceById.mockRejectedValue(thrown);

      const { GET } = await import('./route');
      const response = await GET(
        makeRequest('/api/integrations/google/callback?code=abc&state=CANARY_STATE') as never
      );

      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/claw/settings?error=connection_failed');

      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const logEntry = JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0])) as Record<
        string,
        unknown
      >;
      expect(logEntry).toEqual({
        event: 'google_oauth_callback_failed',
        errorName: expectedErrorName,
      });

      const capturedError = mockedCaptureException.mock.calls[0]?.[0] as Error;
      expect(capturedError.name).toBe(expectedErrorName);
      expect(capturedError.message).toBe('Google OAuth callback failed');
      expect(serializeTelemetry(consoleErrorSpy.mock.calls)).not.toContain('CANARY');
      expect(serializeTelemetry(mockedCaptureException.mock.calls)).not.toContain('CANARY');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
