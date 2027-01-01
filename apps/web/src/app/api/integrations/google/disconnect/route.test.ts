import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getActiveInstance, getActiveOrgInstance } from '@/lib/kiloclaw/instance-registry';
import {
  clearKiloClawGoogleOAuthConnection,
  getKiloClawGoogleOAuthConnection,
} from '@/lib/kiloclaw/google-oauth-connections';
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
jest.mock('@/lib/kiloclaw/instance-registry');
jest.mock('@/lib/kiloclaw/google-oauth-connections');
const mockedClearGoogleOAuthConnection = jest.fn();
jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KiloClawInternalClient: jest.fn().mockImplementation(() => ({
    clearGoogleOAuthConnection: mockedClearGoogleOAuthConnection,
  })),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedGetActiveInstance = jest.mocked(getActiveInstance);
const mockedGetActiveOrgInstance = jest.mocked(getActiveOrgInstance);
const mockedClearKiloClawGoogleOAuthConnection = jest.mocked(clearKiloClawGoogleOAuthConnection);
const mockedGetKiloClawGoogleOAuthConnection = jest.mocked(getKiloClawGoogleOAuthConnection);
const mockedCaptureMessage = jest.mocked(captureMessage);
const mockedCaptureException = jest.mocked(captureException);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORG_ID = 'a32ba169-8d90-43f6-98ee-95e509a1b06b';
const INSTANCE_ID = '62f96e7b-e010-4a4f-badb-85af870b9fd9';

function makeRequest(path: string) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
    },
  });
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

describe('POST /api/integrations/google/disconnect', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedAssertOrganizationSso.mockResolvedValue(undefined);

    mockedGetActiveInstance.mockResolvedValue({ id: INSTANCE_ID } as never);
    mockedGetActiveOrgInstance.mockResolvedValue({ id: INSTANCE_ID } as never);
    mockedClearKiloClawGoogleOAuthConnection.mockResolvedValue();
    mockedClearGoogleOAuthConnection.mockResolvedValue({
      googleOAuthConnected: false,
      googleOAuthStatus: 'disconnected',
    });
  });

  test('redirects to sign-in when auth fails', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('Unauthorized'), { status: 401 }),
    } as never);

    const { POST } = await import('./route');
    const response = await POST(makeRequest('/api/integrations/google/disconnect') as never);

    expect(response.status).toBe(303);
    expectRedirectLocation(response, '/users/sign_in');
  });

  test('logs the disconnect without the connected Google identity', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { POST } = await import('./route');
      await POST(makeRequest('/api/integrations/google/disconnect') as never);

      const logged = JSON.stringify(log.mock.calls);
      expect(logged).toContain(INSTANCE_ID);
      expect(logged).not.toContain('user@example.com');
      expect(logged).not.toContain('sub-1');
    } finally {
      log.mockRestore();
    }
  });

  test('disconnects personal flow and redirects to claw settings', async () => {
    const { POST } = await import('./route');
    const response = await POST(makeRequest('/api/integrations/google/disconnect') as never);

    expect(response.status).toBe(303);
    expectRedirectLocation(response, '/claw/settings?success=google_disconnected');
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({ adminOnly: false });
    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedGetActiveInstance).toHaveBeenCalledWith(USER_ID);
    expect(mockedGetKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearKiloClawGoogleOAuthConnection).toHaveBeenCalledWith(INSTANCE_ID);
    expect(mockedClearGoogleOAuthConnection).toHaveBeenCalledWith(USER_ID, INSTANCE_ID);

    const doClearOrder = mockedClearGoogleOAuthConnection.mock.invocationCallOrder[0] ?? -1;
    const dbClearOrder = mockedClearKiloClawGoogleOAuthConnection.mock.invocationCallOrder[0] ?? -1;
    expect(dbClearOrder).toBeGreaterThan(0);
    expect(doClearOrder).toBeGreaterThan(dbClearOrder);
  });

  test('disconnects org flow and redirects to org claw settings', async () => {
    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${ORG_ID}`) as never
    );

    expect(response.status).toBe(303);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?success=google_disconnected`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith({ id: USER_ID }, ORG_ID);
    expect(mockedGetActiveOrgInstance).toHaveBeenCalledWith(USER_ID, ORG_ID);
  });

  test('redirects missing-instance errors to claw settings', async () => {
    mockedGetActiveInstance.mockResolvedValue(null);

    const { POST } = await import('./route');
    const response = await POST(makeRequest('/api/integrations/google/disconnect') as never);

    expect(response.status).toBe(303);
    expectRedirectLocation(response, '/claw/settings?error=missing_instance');
    expect(mockedCaptureMessage).toHaveBeenCalledWith(
      'Google disconnect missing active KiloClaw instance',
      expect.any(Object)
    );
  });

  test('redirects failures to disconnect_failed', async () => {
    mockedClearKiloClawGoogleOAuthConnection.mockRejectedValue(new Error('db down'));

    const { POST } = await import('./route');
    const response = await POST(makeRequest('/api/integrations/google/disconnect') as never);

    expect(response.status).toBe(303);
    expectRedirectLocation(response, '/claw/settings?error=disconnect_failed');
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalledWith(expect.any(Error), expect.any(Object));
  });

  test('still deletes DB row when DO clear fails (fail-closed)', async () => {
    mockedClearGoogleOAuthConnection.mockRejectedValue(new Error('do down'));

    const { POST } = await import('./route');
    const response = await POST(makeRequest('/api/integrations/google/disconnect') as never);

    expect(response.status).toBe(303);
    expectRedirectLocation(response, '/claw/settings?error=disconnect_failed');
    expect(mockedClearKiloClawGoogleOAuthConnection).toHaveBeenCalledWith(INSTANCE_ID);
  });

  test('rejects invalid origin', async () => {
    const request = new NextRequest('http://localhost:3000/api/integrations/google/disconnect', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });

    const { POST } = await import('./route');
    const response = await POST(request as never);

    expect(response.status).toBe(303);
    expectRedirectLocation(response, '/claw/settings?error=invalid_origin');
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('GET redirects with method_not_allowed and does not mutate state', async () => {
    const { GET } = await import('./route');
    const response = await GET();

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/claw/settings?error=method_not_allowed');
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('refuses org-scoped token disconnecting personal integration', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORG_ID,
    } as never);

    const { POST } = await import('./route');
    const response = await POST(makeRequest('/api/integrations/google/disconnect') as never);

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGetActiveOrgInstance).not.toHaveBeenCalled();
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('refuses org-scoped token disconnecting another organization', async () => {
    const otherOrgId = '00000000-0000-0000-0000-000000000001';
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORG_ID,
    } as never);

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${otherOrgId}`) as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('refuses personal-scope-only credential disconnecting an organization integration', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${ORG_ID}`) as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('refuses uts-signed organization credential disconnecting another organization', async () => {
    const otherOrgId = '00000000-0000-0000-0000-000000000001';
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsSignedOrganizationId: ORG_ID,
    } as never);

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${otherOrgId}`) as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('admits org-scoped token targeting its own organization case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORG_ID.toUpperCase(),
    } as never);

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${ORG_ID}`) as never
    );

    expect(response.status).toBe(303);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?success=google_disconnected`
    );
    expect(mockedClearKiloClawGoogleOAuthConnection).toHaveBeenCalledWith(INSTANCE_ID);
  });

  test('enforces organization SSO with lowercased organization id before instance lookup', async () => {
    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(
        `/api/integrations/google/disconnect?organizationId=${ORG_ID.toUpperCase()}`
      ) as never
    );

    expect(response.status).toBe(303);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
    expect(mockedAssertOrganizationSso.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockedEnsureMemberOrganizationAccess.mock.invocationCallOrder[0] ?? -1
    );
    expect(mockedAssertOrganizationSso.mock.invocationCallOrder[0]).toBeLessThan(
      mockedGetActiveOrgInstance.mock.invocationCallOrder[0] ?? -1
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

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${ORG_ID}`) as never
    );

    expect(response.status).toBe(303);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      {
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'workos-org' },
        signedOrganizationId: ORG_ID,
      },
      ORG_ID
    );
  });

  test('fails closed without deleting credentials when organization SSO is forbidden', async () => {
    mockedAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${ORG_ID}`) as never
    );

    expect(response.status).toBe(303);
    expectRedirectLocation(response, `/organizations/${ORG_ID}/claw/settings?error=unauthorized`);
    expect(mockedGetActiveOrgInstance).not.toHaveBeenCalled();
    expect(mockedGetKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
    expect(mockedCaptureMessage).not.toHaveBeenCalled();
  });

  test('fails closed with disconnect_failed when organization SSO policy is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${ORG_ID}`) as never
    );

    expect(response.status).toBe(303);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?error=disconnect_failed`
    );
    expect(mockedGetActiveOrgInstance).not.toHaveBeenCalled();
    expect(mockedGetKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearKiloClawGoogleOAuthConnection).not.toHaveBeenCalled();
    expect(mockedClearGoogleOAuthConnection).not.toHaveBeenCalled();
  });

  test('canonicalizes mixed-case organization IDs to lowercase', async () => {
    const mixedCaseOrgId = ORG_ID.toUpperCase();

    const { POST } = await import('./route');
    const response = await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${mixedCaseOrgId}`) as never
    );

    expect(response.status).toBe(303);
    expectRedirectLocation(
      response,
      `/organizations/${ORG_ID}/claw/settings?success=google_disconnected`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith({ id: USER_ID }, ORG_ID);
    expect(mockedGetActiveOrgInstance).toHaveBeenCalledWith(USER_ID, ORG_ID);
  });

  test('checks organization membership before organization SSO', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );

    const { POST } = await import('./route');
    await POST(
      makeRequest(`/api/integrations/google/disconnect?organizationId=${ORG_ID}`) as never
    );

    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedGetActiveOrgInstance).not.toHaveBeenCalled();
  });
});
