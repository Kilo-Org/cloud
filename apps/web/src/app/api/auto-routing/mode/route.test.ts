import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  customRouterEntryKey,
  type AutoRoutingModeResponse,
} from '@kilocode/auto-routing-contracts';
import {
  admin_action_audit_logs,
  auto_routing_custom_routers,
  organization_memberships,
  type User,
} from '@kilocode/db/schema';
import {
  getAutoRoutingMode,
  updateAutoRoutingMode,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import type * as OrganizationSsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { invalidateAllOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import {
  getUserFromAuth,
  requireStaffAuthorityForRequest,
} from '@kilocode/web-shared/lib/user/server';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { staffStepUpRefusal } from '@/tests/helpers/staff-refusal.helper';
import { GET, PUT } from './route';

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client');
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware');
jest.mock('@kilocode/web-shared/lib/user/server');
const mockResolveSsoPolicy = jest.fn();
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<typeof OrganizationSsoPolicyModule>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  ),
  resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => mockResolveSsoPolicy(...args),
}));

const mockedGetMode = jest.mocked(getAutoRoutingMode);
const mockedUpdateMode = jest.mocked(updateAutoRoutingMode);
const mockedRequireActiveSubscription = jest.mocked(requireActiveSubscriptionOrTrial);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedStaffAuthority = jest.mocked(requireStaffAuthorityForRequest);

function request(query = '', body?: unknown) {
  return new NextRequest(`http://localhost:3000/api/auto-routing/mode${query}`, {
    method: body === undefined ? 'GET' : 'PUT',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function signIn(user: User) {
  mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null } as never);
}

describe('/api/auto-routing/mode', () => {
  let user: User;

  beforeEach(async () => {
    jest.resetAllMocks();
    invalidateAllOrganizationSsoPolicyCache();
    user = await insertTestUser();
    signIn(user);
    mockResolveSsoPolicy.mockResolvedValue({ status: 'not_required', organizationId: 'unused' });
    mockedRequireActiveSubscription.mockResolvedValue({ isReadOnly: false, daysRemaining: 30 });
    mockedGetMode.mockImplementation(async owner => ({
      status: 200,
      body: {
        ...owner,
        mode: 'cost_per_accuracy',
        configuredMode: null,
        defaultMode: 'cost_per_accuracy',
      },
    }));
    mockedUpdateMode.mockImplementation(async ({ mode, ...owner }) => ({
      status: 200,
      body: {
        ...owner,
        mode: mode ?? 'cost_per_accuracy',
        configuredMode: mode,
        defaultMode: 'cost_per_accuracy',
      },
    }));
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  test('requires authentication for reads and writes', async () => {
    mockedGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: null } as never);
    expect((await GET(request())).status).toBe(401);
    expect((await PUT(request('', { mode: 'best_accuracy' }))).status).toBe(401);
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('refuses an oversized body without updating the mode', async () => {
    const response = await PUT(request('', { mode: 'best_accuracy', pad: 'x'.repeat(5_000) }));

    expect(response.status).toBe(413);
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('forwards an anonymous UTS discovery challenge instead of a bare 401', async () => {
    const challenge =
      'Bearer resource_metadata="https://kilo.test/.well-known/oauth-protected-resource"';
    const discovery = NextResponse.json(failureResult('Unauthorized'), {
      status: 401,
      headers: { 'www-authenticate': challenge, 'cache-control': 'no-store' },
    });
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: discovery,
      utsDiscoveryChallenge: true,
    } as never);

    const getResponse = await GET(request());
    const putResponse = await PUT(request('', { mode: 'best_accuracy' }));

    for (const response of [getResponse, putResponse]) {
      expect(response).toBe(discovery);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(challenge);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    await expect(getResponse.json()).resolves.toEqual(failureResult('Unauthorized'));
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('keeps its bare 401 when the shared code did not mark discovery', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('Invalid API token'), { status: 401 }),
      credentialsRejected: true,
    } as never);

    const response = await GET(request());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Authentication required' });
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test.each<[string, number, string, string | null, Record<string, unknown>]>([
    [
      'an unchecked session keeps its 503 and Retry-After',
      503,
      'Session check unavailable',
      '60',
      { sessionCheckUnavailable: { retryAfterSeconds: 60 } },
    ],
    [
      'a rejected session cookie keeps its 401',
      401,
      'Reauthentication required',
      null,
      { credentialsRejected: true },
    ],
  ])('a selected UTS browser session: %s', async (_label, status, error, retryAfter, fields) => {
    const refused = NextResponse.json(failureResult(error), {
      status,
      headers: {
        'cache-control': 'no-store',
        ...(retryAfter !== null && { 'retry-after': retryAfter }),
      },
    });
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: refused,
      utsBrowserRefusal: true,
      ...fields,
    } as never);

    const getResponse = await GET(request());
    const putResponse = await PUT(request('', { mode: 'best_accuracy' }));

    for (const response of [getResponse, putResponse]) {
      expect(response).toBe(refused);
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBe(retryAfter);
    }
    await expect(getResponse.json()).resolves.toEqual(failureResult(error));
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('an unchecked legacy bearer keeps its 503 and Retry-After', async () => {
    const refused = NextResponse.json(failureResult('Account check unavailable'), {
      status: 503,
      headers: { 'retry-after': '60' },
    });
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: refused,
      sessionCheckUnavailable: { retryAfterSeconds: 60 },
      authorizationRefused: true,
      credentialsRejected: false,
    } as never);

    const getResponse = await GET(request());
    const putResponse = await PUT(request('', { mode: 'best_accuracy' }));

    for (const response of [getResponse, putResponse]) {
      expect(response).toBe(refused);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
    }
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('passes the selected bearer refusal through without reading or changing routing mode', async () => {
    const refused = NextResponse.json(failureResult('temporarily_unavailable'), {
      status: 503,
      headers: { 'retry-after': '11', 'cache-control': 'no-store' },
    });
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: refused,
      utsRefusal: { error: 'temporarily_unavailable' },
    });
    const organizationId = crypto.randomUUID();
    const query = `?organizationId=${organizationId}`;
    expect(await GET(request(query))).toBe(refused);
    expect(mockedGetUserFromAuth).toHaveBeenLastCalledWith({
      adminOnly: false,
      uts: { scope: 'kilo-api:auto-routing.read', organizationId },
    });
    expect(await PUT(request(query, { mode: 'best_accuracy' }))).toBe(refused);
    expect(mockedGetUserFromAuth).toHaveBeenLastCalledWith({
      adminOnly: false,
      uts: { scope: 'kilo-api:auto-routing.write', organizationId },
    });
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test.each(['not-a-uuid', '', '00000000-0000-0000-0000-00000000000g'])(
    'rejects malformed organization IDs before resolving organization access: %j',
    async organizationId => {
      const query = `?organizationId=${encodeURIComponent(organizationId)}`;
      for (const response of [
        await GET(request(query)),
        await PUT(request(query, { mode: 'best_accuracy' })),
      ]) {
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: 'Invalid organization ID' });
      }
      expect(mockedGetMode).not.toHaveBeenCalled();
      expect(mockedUpdateMode).not.toHaveBeenCalled();
      expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
    }
  );

  test('reads the authenticated personal mode, ignoring caller-supplied owner fields', async () => {
    const body: AutoRoutingModeResponse = {
      ownerType: 'user',
      ownerId: user.id,
      mode: 'best_accuracy',
      configuredMode: 'best_accuracy',
      defaultMode: 'cost_per_accuracy',
    };
    mockedGetMode.mockResolvedValue({ status: 200, body });

    const response = await GET(request('?ownerType=org&ownerId=someone-else'));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(body);
    expect(mockedGetMode).toHaveBeenCalledWith({ ownerType: 'user', ownerId: user.id });
  });

  test.each(['cost_per_accuracy', 'best_accuracy', 'cheapest', null] as const)(
    'updates the authenticated personal mode to %s with null preserved as inheritance',
    async mode => {
      const response = await PUT(
        request('', { mode, ownerType: 'org', ownerId: 'someone-else', pool: [] })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ownerType: 'user',
        ownerId: user.id,
        mode: mode ?? 'cost_per_accuracy',
        configuredMode: mode,
      });
      expect(mockedUpdateMode).toHaveBeenCalledWith({ ownerType: 'user', ownerId: user.id, mode });
      expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
    }
  );

  test.each(['owner', 'admin', 'billing_manager'] as const)(
    'allows an organization %s to set and clear its mode',
    async role => {
      const organization = await createTestOrganization('Mode settings', user.id, 0);
      await db
        .update(organization_memberships)
        .set({ role })
        .where(eq(organization_memberships.kilo_user_id, user.id));
      const query = `?organizationId=${organization.id}`;

      for (const mode of ['best_accuracy', null] as const) {
        const response = await PUT(request(query, { mode }));
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          ownerType: 'org',
          ownerId: organization.id,
          configuredMode: mode,
        });
        expect(mockedUpdateMode).toHaveBeenLastCalledWith({
          ownerType: 'org',
          ownerId: organization.id,
          mode,
        });
      }
      expect(mockedRequireActiveSubscription).toHaveBeenCalledWith(organization.id);
    }
  );

  test('a UTS organization request uses the canonical owner for reads and writes despite another case in the URL', async () => {
    const organization = await createTestOrganization('UTS canonical owner', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      userBearerFamily: 'uts',
      organizationId: organization.id,
    } as never);
    const query = `?organizationId=${organization.id.toUpperCase()}`;

    const read = await GET(request(query));
    expect(read.status).toBe(200);
    expect(mockedGetMode).toHaveBeenCalledWith({ ownerType: 'org', ownerId: organization.id });

    const write = await PUT(request(query, { mode: 'best_accuracy' }));
    expect(write.status).toBe(200);
    expect(mockedUpdateMode).toHaveBeenCalledWith({
      ownerType: 'org',
      ownerId: organization.id,
      mode: 'best_accuracy',
    });
    expect(mockedRequireActiveSubscription).toHaveBeenCalledWith(organization.id);
  });

  test('a UTS organization request without a trusted organization fails closed before the Worker', async () => {
    const organization = await createTestOrganization('UTS missing owner', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      userBearerFamily: 'uts',
    } as never);
    const query = `?organizationId=${organization.id}`;

    for (const response of [
      await GET(request(query)),
      await PUT(request(query, { mode: 'best_accuracy' })),
    ]) {
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid organization ID' });
    }
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('a legacy organization-bound token cannot read or update the personal mode when organizationId is omitted', async () => {
    const organization = await createTestOrganization('Bound mode', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      signedOrganizationId: organization.id,
    } as never);

    for (const response of [
      await GET(request()),
      await PUT(request('', { mode: 'best_accuracy' })),
    ]) {
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'Organization does not match the credential',
      });
    }
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
  });

  test('a legacy organization-bound token still works for its bound organization and is rejected for another', async () => {
    const organization = await createTestOrganization('Bound mode target', user.id, 0);
    const otherOrganization = await createTestOrganization('Other mode target', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      signedOrganizationId: organization.id,
    } as never);

    const boundQuery = `?organizationId=${organization.id.toUpperCase()}`;
    expect((await GET(request(boundQuery))).status).toBe(200);
    expect((await PUT(request(boundQuery, { mode: 'best_accuracy' }))).status).toBe(200);

    const otherQuery = `?organizationId=${otherOrganization.id}`;
    for (const response of [
      await GET(request(otherQuery)),
      await PUT(request(otherQuery, { mode: 'best_accuracy' })),
    ]) {
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'Organization does not match the credential',
      });
    }
    expect(mockedGetMode).toHaveBeenCalledTimes(1);
    expect(mockedUpdateMode).toHaveBeenCalledTimes(1);
  });

  test('a legacy organization request keeps the raw URL id for the owner', async () => {
    const organization = await createTestOrganization('Legacy raw owner', user.id, 0);
    const upper = organization.id.toUpperCase();
    const query = `?organizationId=${upper}`;

    expect((await GET(request(query))).status).toBe(200);
    expect(mockedGetMode).toHaveBeenCalledWith({ ownerType: 'org', ownerId: upper });
  });

  test('rejects legacy human bearer tokens on SSO-required and misconfigured organizations before reading or changing mode', async () => {
    const organization = await createTestOrganization('SSO enforced mode', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer',
      signedOrganizationId: organization.id,
    } as never);
    const query = `?organizationId=${organization.id.toUpperCase()}`;
    const policies = [
      {
        status: 'required',
        organizationId: organization.id,
        source: 'self',
        sourceOrganizationId: organization.id,
        domains: ['example.com'],
      },
      {
        status: 'required',
        organizationId: organization.id,
        source: 'direct_parent',
        sourceOrganizationId: organization.id,
        domains: ['example.com'],
      },
      {
        status: 'misconfigured',
        organizationId: organization.id,
        reason: 'ambiguous_domain',
      },
    ];

    for (const policy of policies) {
      invalidateAllOrganizationSsoPolicyCache();
      mockResolveSsoPolicy.mockResolvedValue(policy);
      for (const response of [
        await GET(request(query)),
        await PUT(request(query, { mode: 'best_accuracy' })),
      ]) {
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({
          error: 'This organization requires SSO sign-in',
        });
      }
      expect(mockResolveSsoPolicy).toHaveBeenLastCalledWith(organization.id);
    }
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
  });

  test('rejects a legacy personal bearer token targeting an SSO-required organization', async () => {
    const organization = await createTestOrganization('Personal SSO mode', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer',
    } as never);
    mockResolveSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['example.com'],
    });
    const query = `?organizationId=${organization.id}`;

    for (const response of [
      await GET(request(query)),
      await PUT(request(query, { mode: 'best_accuracy' })),
    ]) {
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'This organization requires SSO sign-in',
      });
    }
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(organization.id);
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
  });

  test('fails closed with 503 when a legacy bearer organization SSO policy cannot be resolved', async () => {
    const organization = await createTestOrganization('SSO unavailable mode', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer',
    } as never);
    mockResolveSsoPolicy.mockRejectedValue(new Error('policy lookup failed'));
    const query = `?organizationId=${organization.id}`;

    for (const response of [
      await GET(request(query)),
      await PUT(request(query, { mode: 'best_accuracy' })),
    ]) {
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        error: 'Organization SSO policy is unavailable',
      });
    }
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
  });

  test('reuses the cached SSO policy across repeated org-scoped requests while enforcing and executing each one', async () => {
    const organization = await createTestOrganization('Cached SSO mode', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer',
      signedOrganizationId: organization.id,
    } as never);
    mockResolveSsoPolicy.mockResolvedValue({
      status: 'not_required',
      organizationId: organization.id,
    });
    const query = `?organizationId=${organization.id}`;

    expect((await GET(request(query))).status).toBe(200);
    expect((await PUT(request(query, { mode: 'best_accuracy' }))).status).toBe(200);

    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(2);
    expect(mockedGetMode).toHaveBeenCalledTimes(1);
    expect(mockedUpdateMode).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicy).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(organization.id);
  });

  test('admits a legacy bearer on a non-SSO organization with uppercase UUID lookup', async () => {
    const organization = await createTestOrganization('Non-SSO mode', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer',
      signedOrganizationId: organization.id,
    } as never);
    const query = `?organizationId=${organization.id.toUpperCase()}`;

    expect((await GET(request(query))).status).toBe(200);
    expect((await PUT(request(query, { mode: 'best_accuracy' }))).status).toBe(200);
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(organization.id);
    expect(mockedGetMode).toHaveBeenCalledTimes(1);
    expect(mockedUpdateMode).toHaveBeenCalledTimes(1);
  });

  test.each<
    [
      string,
      {
        credential: 'human_bearer' | 'delegated_workload' | 'service_assertion';
        botUser?: boolean;
        botId?: string;
        internalApiUse?: boolean;
        cloudAgentAuthority?: unknown;
        cloudAgentRuntimeProxied?: boolean;
      },
    ]
  >([
    ['a bot account', { credential: 'human_bearer', botUser: true }],
    ['a bot credential', { credential: 'human_bearer', botId: 'bot-1' }],
    ['a service assertion', { credential: 'service_assertion' }],
    ['an internal API assertion', { credential: 'human_bearer', internalApiUse: true }],
    [
      'a cloud agent authority',
      { credential: 'delegated_workload', cloudAgentAuthority: { kind: 'caller' } },
    ],
    [
      'a runtime-proxied Cloud Agent bearer',
      { credential: 'human_bearer', cloudAgentRuntimeProxied: true },
    ],
  ])('keeps %s exempt from organization SSO enforcement', async (_label, fields) => {
    const organization = await createTestOrganization('Exempt SSO mode', user.id, 0);
    const { botUser, ...authFields } = fields;
    mockedGetUserFromAuth.mockResolvedValue({
      user: botUser ? { ...user, is_bot: true } : user,
      authFailedResponse: null,
      signedOrganizationId: organization.id,
      ...authFields,
    } as never);
    mockResolveSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['example.com'],
    });
    const query = `?organizationId=${organization.id}`;

    expect((await GET(request(query))).status).toBe(200);
    expect((await PUT(request(query, { mode: 'best_accuracy' }))).status).toBe(200);
    expect(mockResolveSsoPolicy).not.toHaveBeenCalled();
  });

  test.each<[string, Record<string, unknown>]>([
    ['a delegated workload', { credential: 'delegated_workload' }],
    [
      'a user-mintable delegated token',
      { credential: 'delegated_workload', tokenSource: 'kilo-chat' },
    ],
  ])('enforces organization SSO policy for %s', async (_label, authFields) => {
    const organization = await createTestOrganization('Delegated SSO mode', user.id, 0);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      signedOrganizationId: organization.id,
      ...authFields,
    } as never);
    mockResolveSsoPolicy.mockResolvedValue({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['example.com'],
    });
    const query = `?organizationId=${organization.id}`;

    for (const response of [
      await GET(request(query)),
      await PUT(request(query, { mode: 'best_accuracy' })),
    ]) {
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'This organization requires SSO sign-in',
      });
    }
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(organization.id);
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('lets ordinary members read organization modes but not change them', async () => {
    const organization = await createTestOrganization('Read-only mode', user.id, 0);
    const member = await insertTestUser();
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    signIn(member);
    const query = `?organizationId=${organization.id}`;

    expect((await GET(request(query))).status).toBe(200);
    expect(mockedGetMode).toHaveBeenCalledWith({ ownerType: 'org', ownerId: organization.id });
    expect((await PUT(request(query, { mode: 'best_accuracy' }))).status).toBe(401);
    expect((await PUT(request(query, { mode: null }))).status).toBe(401);
    expect(mockedUpdateMode).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
  });

  test('denies organization reads and writes to a nonmember', async () => {
    const organization = await createTestOrganization('Private mode', user.id, 0);
    signIn(await insertTestUser());
    const query = `?organizationId=${organization.id}`;

    expect((await GET(request(query))).status).toBe(401);
    expect((await PUT(request(query, { mode: 'best_accuracy' }))).status).toBe(401);
    expect(mockedGetMode).not.toHaveBeenCalled();
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  describe('staff without a membership', () => {
    let staff: User;
    let query: string;
    let organizationId: string;

    beforeEach(async () => {
      const organization = await createTestOrganization('Staff mode', user.id, 0);
      organizationId = organization.id;
      query = `?organizationId=${organization.id}`;
      staff = await insertTestUser({ is_admin: true });
      signIn(staff);
      mockedStaffAuthority.mockImplementation(async (_auth, params) =>
        staffStepUpRefusal(params, '/api/auto-routing/mode')
      );
    });

    test('a read returns the staff guard session step-up refusal and reads nothing', async () => {
      const response = await GET(request(query));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error: 'MFA_REQUIRED',
        stepUp: {
          code: 'MFA_REQUIRED',
          actionClass: 'support_read',
          purpose: 'session',
          maxAgeSeconds: 1800,
          binding: null,
        },
      });
      expect(mockedGetMode).not.toHaveBeenCalled();
    });

    test('a write returns the operation step-up refusal for this organization and writes nothing', async () => {
      const response = await PUT(request(query, { mode: 'best_accuracy' }));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        stepUp: {
          actionClass: 'support_write',
          purpose: 'operation',
          binding: { method: 'put', targetKind: 'organization', targetId: organizationId },
        },
      });
      expect(mockedUpdateMode).not.toHaveBeenCalled();
      expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
      expect(await db.select().from(admin_action_audit_logs)).toEqual([]);
    });

    test('a staff member without an approved support grant is denied and writes nothing', async () => {
      mockedStaffAuthority.mockImplementation(async (auth, params) => {
        await params.authorize?.(auth.user);
        return { ...auth, user: staff };
      });

      for (const response of [
        await GET(request(query)),
        await PUT(request(query, { mode: 'best_accuracy' })),
      ]) {
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({
          error: 'Explicit support access is required for this organization',
        });
      }
      expect(mockedUpdateMode).not.toHaveBeenCalled();
      expect(mockedRequireActiveSubscription).not.toHaveBeenCalled();
      expect(mockedStaffAuthority).toHaveBeenCalledTimes(2);
      expect(await db.select().from(admin_action_audit_logs)).toEqual([]);
    });

    test('staff who hold a real billing role never reach the staff guard', async () => {
      await addUserToOrganization(organizationId, staff.id, 'billing_manager');

      expect((await GET(request(query))).status).toBe(200);
      expect((await PUT(request(query, { mode: 'cheapest' }))).status).toBe(200);
      expect(mockedStaffAuthority).not.toHaveBeenCalled();
      expect(await db.select().from(admin_action_audit_logs)).toEqual([]);
    });
  });

  test('keeps expired organization settings readable while blocking writes', async () => {
    const organization = await createTestOrganization('Expired mode', user.id, 0);
    mockedRequireActiveSubscription.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization trial has expired.' })
    );
    const query = `?organizationId=${organization.id}`;

    expect((await GET(request(query))).status).toBe(200);
    const response = await PUT(request(query, { mode: 'best_accuracy' }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'Organization trial has expired.' });
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test.each([{}, { mode: 'fastest' }, { mode: false }, null])(
    'rejects invalid mode bodies without changing saved settings: %j',
    async body => {
      const response = await PUT(request('', body));
      expect(response.status).toBe(400);
      expect(mockedUpdateMode).not.toHaveBeenCalled();
    }
  );

  test('rejects malformed JSON', async () => {
    const response = await PUT(
      new NextRequest('http://localhost:3000/api/auto-routing/mode', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON body' });
    expect(mockedUpdateMode).not.toHaveBeenCalled();
  });

  test('returns worker write failures instead of reporting success', async () => {
    mockedUpdateMode.mockResolvedValue({
      status: 503,
      body: { error: 'Mode storage unavailable' },
    });
    const response = await PUT(request('', { mode: null }));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'Mode storage unavailable' });
  });

  test('platform mode writes never change an independent custom router mode or pool', async () => {
    const entry = { kind: 'gateway' as const, model: 'anthropic/claude-sonnet-4' };
    const [saved] = await db
      .insert(auto_routing_custom_routers)
      .values({
        owned_by_user_id: user.id,
        created_by_user_id: user.id,
        slug: 'efficient',
        name: 'My router',
        base_router: 'frontier',
        mode: 'best_accuracy',
        entries: [entry],
        default_entry_key: customRouterEntryKey(entry),
        legacy_pool: true,
        legacy_mode_inherited: true,
      })
      .returning();
    expect(saved).toBeDefined();

    expect((await PUT(request('', { mode: 'cost_per_accuracy' }))).status).toBe(200);
    expect((await PUT(request('', { mode: null }))).status).toBe(200);
    const rows = await db
      .select()
      .from(auto_routing_custom_routers)
      .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id));
    expect(rows).toEqual([saved]);
  });
});
