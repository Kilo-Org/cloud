import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  findOrganizationMemberDisplayBalanceWithAccessRow,
  getProfileBalance,
  type OrganizationMemberDisplayBalanceWithAccess,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { invalidateAllOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { captureException } from '@sentry/nextjs';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getProfileBalance: jest.fn(),
  findOrganizationMemberDisplayBalanceWithAccessRow: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetProfileBalance = jest.mocked(getProfileBalance);
const mockedFindOrganizationMemberDisplayBalanceWithAccessRow = jest.mocked(
  findOrganizationMemberDisplayBalanceWithAccessRow
);
const mockedResolveEffectiveOrganizationSsoPolicy = jest.mocked(
  resolveEffectiveOrganizationSsoPolicy
);
const mockedCaptureException = jest.mocked(captureException);

function errorLogEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'profile.balance.sso_policy_error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function expectBalanceReadFromReplica(organizationId: string | undefined, expectedUser: User) {
  expect(mockedGetProfileBalance).toHaveBeenCalledTimes(1);
  const [actualOrganizationId, actualUser, options] = mockedGetProfileBalance.mock.calls[0]!;
  expect(actualOrganizationId).toBe(organizationId);
  expect(actualUser).toBe(expectedUser);
  expect((options as { fromDb?: unknown } | undefined)?.fromDb).toBe(readDb);
}

describe('GET /api/profile/balance', () => {
  const user = { id: randomUUID() } as User;

  beforeEach(() => {
    jest.resetAllMocks();
    invalidateAllOrganizationSsoPolicyCache();
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockResolvedValue({
      hasAccess: true,
      displayBalanceRow: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads personal balance when no organizationId query parameter is given', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: undefined,
    });
    mockedGetProfileBalance.mockResolvedValue(12.5);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 12.5, isDepleted: false });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      organizationMembership: 'route',
      uts: { scope: KILO_API_UTS_SCOPES.profileRead },
    });
    expect(mockedFindOrganizationMemberDisplayBalanceWithAccessRow).not.toHaveBeenCalled();
    expectBalanceReadFromReplica(undefined, user);
  });

  it('passes a canonical organizationId to UTS auth and reads the organization balance', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      userBearerFamily: 'uts',
    });
    mockedGetProfileBalance.mockResolvedValue(42);

    const response = await GET(
      new NextRequest(
        `http://localhost:3000/api/profile/balance?organizationId=${orgId.toUpperCase()}`
      )
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 42, isDepleted: false });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      organizationMembership: 'route',
      uts: { scope: KILO_API_UTS_SCOPES.profileRead, organizationId: orgId },
    });
    expect(mockedFindOrganizationMemberDisplayBalanceWithAccessRow).toHaveBeenCalledWith(
      readDb,
      orgId,
      user.id,
      user.is_bot
    );
    expectBalanceReadFromReplica(orgId, user);
    expect(mockedResolveEffectiveOrganizationSsoPolicy).not.toHaveBeenCalled();
  });

  it('admits a legacy bearer token when the organization does not require SSO', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId.toUpperCase(),
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'not_required',
      organizationId: orgId,
    });
    mockedGetProfileBalance.mockResolvedValue(42);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 42, isDepleted: false });
    expect(mockedResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledWith(orgId);
    expectBalanceReadFromReplica(orgId.toUpperCase(), user);
  });

  it.each([
    {
      status: 'required',
      policy: (organizationId: string): EffectiveOrganizationSsoPolicy => ({
        status: 'required',
        organizationId,
        source: 'self',
        sourceOrganizationId: organizationId,
        domains: ['example.com'],
        workosOrganizationId: 'org_workos_sso',
      }),
    },
    {
      status: 'misconfigured',
      policy: (organizationId: string): EffectiveOrganizationSsoPolicy => ({
        status: 'misconfigured',
        organizationId,
        reason: 'organization_not_found',
      }),
    },
  ])(
    'rejects a legacy bearer token with 403 when the organization SSO policy is $status',
    async ({ policy }) => {
      const orgId = randomUUID();
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
        organizationId: orgId,
      });
      mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue(policy(orgId));

      const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'sso_required' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockedGetProfileBalance).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    }
  );

  it('fails closed with 503 and reports when the organization SSO policy cannot be resolved', async () => {
    const orgId = randomUUID();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = Object.assign(new Error('policy unavailable'), { code: 'SSO_UNAVAILABLE' });
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockRejectedValue(failure);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Organization SSO policy is unavailable' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();
    expect(errorLogEvents(errorSpy)).toEqual([
      {
        event: 'profile.balance.sso_policy_error',
        route: '/api/profile/balance',
        operation: 'resolve_organization_sso_policy',
        errorName: 'Error',
        errorCode: 'SSO_UNAVAILABLE',
      },
    ]);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: {
        route: '/api/profile/balance',
        operation: 'resolve_organization_sso_policy',
      },
    });
  });

  it('logs a bounded code from the error cause without leaking secrets or identifiers', async () => {
    const orgId = randomUUID();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error(`secret=token-value org=${orgId} user=${user.id}`, {
      cause: Object.assign(new Error('inner token-value'), { code: 'ECONNREFUSED' }),
    });
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockRejectedValue(failure);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(503);
    const events = errorLogEvents(errorSpy);
    expect(events).toEqual([
      {
        event: 'profile.balance.sso_policy_error',
        route: '/api/profile/balance',
        operation: 'resolve_organization_sso_policy',
        errorName: 'Error',
        errorCode: 'ECONNREFUSED',
      },
    ]);
    const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).not.toContain('token-value');
    expect(logged).not.toContain(orgId);
    expect(logged).not.toContain(user.id);
    expect(logged).not.toContain(failure.message);
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: {
        route: '/api/profile/balance',
        operation: 'resolve_organization_sso_policy',
      },
    });
  });

  it.each([
    ['a non-Error throw', 'sensitive-string-throw', 'NonError', undefined],
    [
      'a malformed error name and code',
      Object.assign(new Error('sensitive-message'), {
        name: 'bad name secret=token-value',
        code: 'bad code with spaces',
      }),
      'Error',
      'Unknown',
    ],
  ])(
    'attributes %s with bounded fallback metadata',
    async (_label, thrown, expectedName, expectedCode) => {
      const orgId = randomUUID();
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
        organizationId: orgId,
      });
      mockedResolveEffectiveOrganizationSsoPolicy.mockRejectedValue(thrown);

      const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

      expect(response.status).toBe(503);
      expect(errorLogEvents(errorSpy)).toEqual([
        {
          event: 'profile.balance.sso_policy_error',
          route: '/api/profile/balance',
          operation: 'resolve_organization_sso_policy',
          errorName: expectedName,
          ...(expectedCode !== undefined && { errorCode: expectedCode }),
        },
      ]);
      const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
      expect(logged).not.toContain('sensitive');
      expect(mockedCaptureException).toHaveBeenCalledWith(thrown, {
        tags: {
          route: '/api/profile/balance',
          operation: 'resolve_organization_sso_policy',
        },
      });
    }
  );

  it('does not report SSO policy errors on successful balance reads', async () => {
    const orgId = randomUUID();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'not_required',
      organizationId: orgId,
    });
    mockedGetProfileBalance.mockResolvedValue(21);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(errorLogEvents(errorSpy)).toEqual([]);
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  it('admits bot credentials without reading the organization SSO policy', async () => {
    const orgId = randomUUID();
    const botUser = { ...user, is_bot: true };
    mockedGetUserFromAuth.mockResolvedValue({
      user: botUser,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedGetProfileBalance.mockResolvedValue(5);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 5, isDepleted: false });
    expect(mockedResolveEffectiveOrganizationSsoPolicy).not.toHaveBeenCalled();
    expectBalanceReadFromReplica(orgId, botUser);
  });

  it('admits a browser session whose SSO provenance matches the required organization', async () => {
    const orgId = randomUUID();
    const workosOrganizationId = 'org_workos_sso';
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      webSessionId: randomUUID(),
      browserSessionSsoOrganization: workosOrganizationId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: orgId,
      source: 'self',
      sourceOrganizationId: orgId,
      domains: ['example.com'],
      workosOrganizationId,
    });
    mockedGetProfileBalance.mockResolvedValue(9);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 9, isDepleted: false });
    expectBalanceReadFromReplica(orgId, user);
  });

  it('admits a browser session with SSO provenance but no web session ID', async () => {
    const orgId = randomUUID();
    const workosOrganizationId = 'org_workos_sso';
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      browserSessionSsoOrganization: workosOrganizationId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: orgId,
      source: 'self',
      sourceOrganizationId: orgId,
      domains: ['example.com'],
      workosOrganizationId,
    });
    mockedGetProfileBalance.mockResolvedValue(11);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 11, isDepleted: false });
    expectBalanceReadFromReplica(orgId, user);
  });

  it('admits a source organization alone when the required policy matches', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      ssoSourceOrganizationId: orgId.toUpperCase(),
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: orgId,
      source: 'self',
      sourceOrganizationId: orgId,
      domains: ['example.com'],
    });
    mockedGetProfileBalance.mockResolvedValue(13);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 13, isDepleted: false });
    expectBalanceReadFromReplica(orgId, user);
  });

  it('admits a browser session whose source organization provenance matches a direct-parent SSO policy', async () => {
    const orgId = randomUUID();
    const parentOrgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      ssoSourceOrganizationId: parentOrgId.toUpperCase(),
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: orgId,
      source: 'direct_parent',
      sourceOrganizationId: parentOrgId,
      domains: ['example.com'],
      workosOrganizationId: 'org_workos_sso',
    });
    mockedGetProfileBalance.mockResolvedValue(13);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 13, isDepleted: false });
    expectBalanceReadFromReplica(orgId, user);
  });

  it('rejects a browser session whose source organization provenance does not match the required SSO policy', async () => {
    const orgId = randomUUID();
    const otherOrgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      ssoSourceOrganizationId: otherOrgId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: orgId,
      source: 'self',
      sourceOrganizationId: orgId,
      domains: ['example.com'],
      workosOrganizationId: 'org_workos_sso',
    });

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'sso_required' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();
  });

  it('rejects a malformed organizationId with 400 before calling auth', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/api/profile/balance?organizationId=not-a-uuid')
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid organization ID' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  it('fails closed with 403 when auth returns a different or missing organization than the query parameter', async () => {
    const requestedOrgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: undefined,
    });

    const response = await GET(
      new NextRequest(`https://example.test/api/profile/balance?organizationId=${requestedOrgId}`)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'org_mismatch' });
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();
  });

  it('forwards auth failures verbatim without reading balance', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'org_mismatch' },
        { status: 403 }
      ),
    });

    const response = await GET(
      new NextRequest(`https://example.test/api/profile/balance?organizationId=${orgId}`)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: 'org_mismatch' });
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();
  });

  it('refuses a non-member without waiting for the concurrent organization SSO policy', async () => {
    const orgId = randomUUID();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let rejectPolicy!: (error: Error) => void;
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockReturnValue(
      new Promise<EffectiveOrganizationSsoPolicy>((_resolve, reject) => {
        rejectPolicy = reject;
      })
    );
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockResolvedValue({
      hasAccess: false,
      displayBalanceRow: null,
    });

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      success: false,
      error: 'Access denied (not a member of the organization)',
    });
    expect(warnSpy.mock.calls.map(call => String(call[0])).join('\n')).toContain('AUTH-FAIL 403 (');
    expect(warnSpy.mock.calls.map(call => String(call[0])).join('\n')).toContain(
      'Access denied (not a member of the organization)'
    );
    expect(mockedResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledTimes(1);
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();

    // The background lookup rejects after the membership refusal has already returned.
    rejectPolicy(new Error('policy lookup failed'));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(errorLogEvents(errorSpy)).toEqual([]);
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  it('starts the organization SSO policy lookup before the membership read settles', async () => {
    const orgId = randomUUID();
    let resolveMembership!: (value: OrganizationMemberDisplayBalanceWithAccess) => void;
    let resolvePolicy!: (value: EffectiveOrganizationSsoPolicy) => void;
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId.toUpperCase(),
      webSessionId: randomUUID(),
    });
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockReturnValue(
      new Promise<OrganizationMemberDisplayBalanceWithAccess>(resolve => {
        resolveMembership = resolve;
      })
    );
    mockedResolveEffectiveOrganizationSsoPolicy.mockReturnValue(
      new Promise<EffectiveOrganizationSsoPolicy>(resolve => {
        resolvePolicy = resolve;
      })
    );
    mockedGetProfileBalance.mockResolvedValue(42);

    const pendingResponse = GET(new NextRequest('https://example.test/api/profile/balance'));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(mockedResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledWith(orgId);
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();

    resolvePolicy({ status: 'not_required', organizationId: orgId });
    resolveMembership({ hasAccess: true, displayBalanceRow: null });
    const response = await pendingResponse;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 42, isDepleted: false });
  });

  it('logs a UTS non-member refusal without naming the account', async () => {
    const orgId = randomUUID();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      userBearerFamily: 'uts',
    });
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockResolvedValue({
      hasAccess: false,
      displayBalanceRow: null,
    });

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const logs = warnSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logs).toContain('AUTH-FAIL 403 (?): Access denied (not a member of the organization)');
    expect(logs).not.toContain(user.id);
  });

  function databaseFailure(subject: string): Error {
    return Object.assign(new Error(`database password secret for ${subject}`), {
      query: 'select * from organization_memberships where kilo_user_id = $1',
      params: [subject],
      cause: Object.assign(new Error('terminating connection'), { code: '57P01' }),
    });
  }

  it('returns a retryable 503 when the legacy membership read fails', async () => {
    const orgId = randomUUID();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockRejectedValue(
      databaseFailure(user.id)
    );

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      success: false,
      error: 'Account check unavailable',
    });
    const logs = warnSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logs).toContain('uts account_check_unavailable [legacy_bearer]');
    expect(logs).toContain('database 57P01');
    expect(logs).not.toContain(user.id);
    expect(logs).not.toContain('database password secret');
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();
  });

  it('returns a typed retryable 503 when the UTS membership read fails', async () => {
    const orgId = randomUUID();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      userBearerFamily: 'uts',
    });
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockRejectedValue(
      databaseFailure(user.id)
    );

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      success: false,
      error: 'temporarily_unavailable',
    });
    const logs = warnSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logs).toContain('uts account_check_unavailable [bearer]');
    expect(logs).toContain('database 57P01');
    expect(logs).not.toContain(user.id);
    expect(mockedGetProfileBalance).not.toHaveBeenCalled();
  });

  it('propagates a membership read failure that is not a database query error', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockRejectedValue(
      new TypeError('programming error')
    );

    await expect(GET(new NextRequest('https://example.test/api/profile/balance'))).rejects.toThrow(
      'programming error'
    );
  });

  it('reuses the cached organization SSO policy across repeated polls', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'not_required',
      organizationId: orgId,
    });
    mockedGetProfileBalance.mockResolvedValue(42);

    expect((await GET(new NextRequest('https://example.test/api/profile/balance'))).status).toBe(
      200
    );
    expect((await GET(new NextRequest('https://example.test/api/profile/balance'))).status).toBe(
      200
    );
    expect(mockedResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledTimes(1);
    expect(mockedResolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledWith(orgId);
    expect(mockedGetProfileBalance).toHaveBeenCalledTimes(2);
  });

  it('passes the preloaded display balance row to the profile balance read', async () => {
    const orgId = randomUUID();
    const displayBalanceRow = {
      microdollar_limit: null,
      microdollar_usage: null,
      monthly_microdollar_limit: null,
      monthly_microdollar_usage: null,
      is_bot: false,
      total_microdollars_acquired: 1_000_000,
      microdollars_used: 250_000,
      require_seats: false,
      next_credit_expiration_at: null,
    };
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
      userBearerFamily: 'uts',
    });
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockResolvedValue({
      hasAccess: true,
      displayBalanceRow,
    });
    mockedGetProfileBalance.mockResolvedValue(0.75);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 0.75, isDepleted: false });
    expect(mockedGetProfileBalance.mock.calls[0]).toEqual([
      orgId,
      user,
      { fromDb: readDb, displayBalanceRow },
    ]);
  });

  it('returns zero for a member without a direct spendable balance row', async () => {
    const orgId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      organizationId: orgId,
    });
    mockedFindOrganizationMemberDisplayBalanceWithAccessRow.mockResolvedValue({
      hasAccess: true,
      displayBalanceRow: null,
    });
    mockedResolveEffectiveOrganizationSsoPolicy.mockResolvedValue({
      status: 'not_required',
      organizationId: orgId,
    });
    mockedGetProfileBalance.mockResolvedValue(0);

    const response = await GET(new NextRequest('https://example.test/api/profile/balance'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 0, isDepleted: true });
    const [, , options] = mockedGetProfileBalance.mock.calls[0]!;
    expect(options?.displayBalanceRow).toBeNull();
  });
});
