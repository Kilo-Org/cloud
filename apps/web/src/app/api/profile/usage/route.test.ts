import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, gte, isNull, lt, sql, type SQL } from 'drizzle-orm';
import {
  microdollar_usage,
  organization_memberships,
  organization_sso_domains,
  organizations,
  type User,
} from '@kilocode/db/schema';
import type * as EffectiveMembershipModule from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as OrganizationSsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  demoOrganizationSettings,
  isSalesDemoSettings,
} from '@/lib/organizations/sales-demo-settings';
import { clearUsageCoverageCacheForTest, getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { rebuildUsageDailyDay, usageDailyDaysToBuild } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { TimePeriodSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import { getDateThreshold, PeriodSchema, type Period } from '@/routers/user-router';
import { readProfileUsage } from '@/lib/profile-usage';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

let mockFailLoadEffectiveMembershipRows: unknown = null;
let mockFailLoadEffectiveMembershipRowsForUser: unknown = null;
let mockFailResolveEffectiveOrganizationSsoPoliciesFromRows: unknown = null;
let mockLoadEffectiveMembershipSsoRowsCalls = 0;
let mockResolveEffectiveOrganizationSsoPoliciesFromRowsCalls = 0;
let mockLegacyScopeLoaderCalls = 0;
let lastPolicyOrganizationIds: string[] = [];
let lastPolicyRowIds: string[] = [];
let lastMembershipRowCount = 0;

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<typeof EffectiveMembershipModule>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipRows: (
      ...args: Parameters<typeof actual.loadEffectiveMembershipRows>
    ) => {
      mockLegacyScopeLoaderCalls += 1;
      if (mockFailLoadEffectiveMembershipRows) {
        return Promise.reject(mockFailLoadEffectiveMembershipRows);
      }
      return actual.loadEffectiveMembershipRows(...args);
    },
    loadEffectiveMembershipRowsForUser: (
      ...args: Parameters<typeof actual.loadEffectiveMembershipRowsForUser>
    ) => {
      mockLegacyScopeLoaderCalls += 1;
      if (mockFailLoadEffectiveMembershipRowsForUser) {
        return Promise.reject(mockFailLoadEffectiveMembershipRowsForUser);
      }
      return actual.loadEffectiveMembershipRowsForUser(...args);
    },
    loadEffectiveMembershipSsoRows: (
      ...args: Parameters<typeof actual.loadEffectiveMembershipSsoRows>
    ) => {
      mockLoadEffectiveMembershipSsoRowsCalls += 1;
      const failure =
        args[1] === undefined
          ? mockFailLoadEffectiveMembershipRowsForUser
          : mockFailLoadEffectiveMembershipRows;
      if (failure) return Promise.reject(failure);
      return actual.loadEffectiveMembershipSsoRows(...args).then(rows => {
        lastMembershipRowCount = rows.length;
        return rows;
      });
    },
  };
});
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<typeof OrganizationSsoPolicyModule>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPolicy: (
      ...args: Parameters<typeof actual.resolveEffectiveOrganizationSsoPolicy>
    ) => {
      mockLegacyScopeLoaderCalls += 1;
      return actual.resolveEffectiveOrganizationSsoPolicy(...args);
    },
    resolveEffectiveOrganizationSsoPolicies: (
      ...args: Parameters<typeof actual.resolveEffectiveOrganizationSsoPolicies>
    ) => {
      mockLegacyScopeLoaderCalls += 1;
      return actual.resolveEffectiveOrganizationSsoPolicies(...args);
    },
    resolveEffectiveOrganizationSsoPoliciesFromRows: (
      ...args: Parameters<typeof actual.resolveEffectiveOrganizationSsoPoliciesFromRows>
    ) => {
      mockResolveEffectiveOrganizationSsoPoliciesFromRowsCalls += 1;
      lastPolicyOrganizationIds = args[1] === undefined ? [] : [...args[1]];
      lastPolicyRowIds = args[0].map(row => row.id);
      if (mockFailResolveEffectiveOrganizationSsoPoliciesFromRows) {
        return Promise.reject(mockFailResolveEffectiveOrganizationSsoPoliciesFromRows);
      }
      return actual.resolveEffectiveOrganizationSsoPoliciesFromRows(...args);
    },
  };
});

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedCaptureException = jest.mocked(captureException);

function errorLogEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'profile.usage.scope_lookup_error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

afterEach(() => {
  mockFailLoadEffectiveMembershipRows = null;
  mockFailLoadEffectiveMembershipRowsForUser = null;
  mockFailResolveEffectiveOrganizationSsoPoliciesFromRows = null;
  mockLoadEffectiveMembershipSsoRowsCalls = 0;
  mockResolveEffectiveOrganizationSsoPoliciesFromRowsCalls = 0;
  mockLegacyScopeLoaderCalls = 0;
  lastPolicyOrganizationIds = [];
  lastPolicyRowIds = [];
  lastMembershipRowCount = 0;
  jest.restoreAllMocks();
});

let userId: string;
let organizationA: string;
let organizationB: string;

// Each row's cost is a distinct power of ten, so a total names exactly the rows the query read.
const PERSONAL_COST = 1;
const ORGANIZATION_A_COST = 10;
const ORGANIZATION_B_COST = 100;

const USAGE_TIME = '2026-11-01T12:00:00Z';

async function insertUsage(kiloUserId: string, organizationId: string | null, cost: number) {
  await db.insert(microdollar_usage).values({
    kilo_user_id: kiloUserId,
    organization_id: organizationId,
    cost,
    input_tokens: 0,
    output_tokens: 0,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: USAGE_TIME,
  });
}

type Credential = 'uts-bearer' | 'uts-cookie' | 'legacy';

function authenticateAs(credential: Credential, id: string = userId) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: { id } as User,
    authFailedResponse: null,
    ...(credential === 'uts-bearer' && { userBearerFamily: 'uts' as const }),
    ...(credential === 'uts-cookie' && { browserSessionFamily: 'uts' as const }),
  });
}

async function responseFor(query: string): Promise<Response> {
  return GET(new NextRequest(`https://example.test/api/profile/usage?${query}`));
}

async function usageTotal(viewType: string): Promise<number> {
  const response = await GET(
    new NextRequest(`https://example.test/api/profile/usage?period=all&viewType=${viewType}`)
  );
  expect(response.status).toBe(200);
  const { usage } = (await response.json()) as { usage: { total_cost: number }[] };
  return usage.reduce((sum, row) => sum + row.total_cost, 0);
}

describe('GET /api/profile/usage', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    clearUsageCoverageCacheForTest();
    jest.resetAllMocks();
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    userId = user.id;
    organizationA = (await createTestOrganization('Organization A', user.id, 0)).id;
    organizationB = (await createTestOrganization('Organization B', user.id, 0)).id;
    await insertUsage(userId, null, PERSONAL_COST);
    await insertUsage(userId, organizationA, ORGANIZATION_A_COST);
    await insertUsage(userId, organizationB, ORGANIZATION_B_COST);
    // Another account's personal row, which no view of this user may read.
    await insertUsage(otherUser.id, null, 1000);
    await rebuildUsageHourlyHour(USAGE_TIME, { db });
    await recordUsageHours('2026-11-01T11:00:00Z', '2026-11-01T14:00:00Z');
  });

  it('limits a personal UTS bearer to personal rows in the all view', async () => {
    authenticateAs('uts-bearer');

    expect(await usageTotal('all')).toBe(PERSONAL_COST);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      uts: { scope: KILO_API_UTS_SCOPES.profileRead },
    });
  });

  it.each(['legacy', 'uts-cookie'] as const)(
    'keeps every row of the user in the all view for a %s credential',
    async credential => {
      authenticateAs(credential);

      expect(await usageTotal('all')).toBe(
        PERSONAL_COST + ORGANIZATION_A_COST + ORGANIZATION_B_COST
      );
    }
  );

  it.each(['uts-bearer', 'legacy', 'uts-cookie'] as const)(
    'reads personal rows only in the personal view for a %s credential',
    async credential => {
      authenticateAs(credential);

      expect(await usageTotal('personal')).toBe(PERSONAL_COST);
    }
  );

  it('rejects an organization viewType that is not a UUID before authenticating', async () => {
    authenticateAs('legacy');

    const response = await responseFor('period=all&viewType=not-a-uuid');

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid organization ID' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  it.each(['personal', 'all'])(
    'rejects a signed organization credential requesting the %s view with 403 org_mismatch',
    async viewType => {
      authenticateAs('legacy');
      mockedGetUserFromAuth.mockResolvedValue({
        user: { id: userId } as User,
        authFailedResponse: null,
        signedOrganizationId: organizationA,
      });

      const response = await responseFor(`period=all&viewType=${viewType}`);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'org_mismatch' });
    }
  );

  it('rejects a signed organization credential requesting another organization', async () => {
    authenticateAs('legacy');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: userId } as User,
      authFailedResponse: null,
      signedOrganizationId: organizationA,
    });

    const response = await responseFor(`period=all&viewType=${organizationB}`);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'org_mismatch' });
  });

  it('rejects a non-member requesting an organization view', async () => {
    const otherUser = await insertTestUser();
    const otherOrganization = await createTestOrganization('Other Org', otherUser.id, 0);
    authenticateAs('legacy');

    const response = await responseFor(`period=all&viewType=${otherOrganization.id}`);

    expect(response.status).toBe(403);
  });

  it('rejects a member removed from the organization', async () => {
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.kilo_user_id, userId),
          eq(organization_memberships.organization_id, organizationA)
        )
      );
    authenticateAs('legacy');

    const response = await responseFor(`period=all&viewType=${organizationA}`);

    expect(response.status).toBe(403);
  });

  it('rejects a legacy bearer requesting an SSO-required organization with 403 sso_required', async () => {
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organizationA, domain: `sso-${randomUUID()}.example.com` });
    authenticateAs('legacy');

    const response = await responseFor(`period=all&viewType=${organizationA}`);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'sso_required' });
  });

  it('admits a browser session whose SSO provenance matches a required organization policy', async () => {
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organizationA, domain: `sso-${randomUUID()}.example.com` });
    authenticateAs('uts-cookie');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: userId } as User,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: randomUUID(),
      ssoSourceOrganizationId: organizationA,
    });

    expect(await usageTotal(organizationA)).toBe(ORGANIZATION_A_COST);
  });

  it('normalizes an uppercase organization UUID before authenticating and authorizing', async () => {
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organizationA, domain: `sso-${randomUUID()}.example.com` });
    authenticateAs('uts-cookie');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: userId } as User,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: randomUUID(),
      ssoSourceOrganizationId: organizationA,
      signedOrganizationId: organizationA.toUpperCase(),
    });

    const response = await responseFor(`period=all&viewType=${organizationA.toUpperCase()}`);

    expect(response.status).toBe(200);
    const { usage } = (await response.json()) as { usage: { total_cost: number }[] };
    expect(usage.reduce((sum, row) => sum + row.total_cost, 0)).toBe(ORGANIZATION_A_COST);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      uts: {
        scope: KILO_API_UTS_SCOPES.profileRead,
        organizationId: organizationA.toLowerCase(),
      },
    });
  });

  it('rejects a browser session whose SSO provenance is for another organization', async () => {
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organizationA, domain: `sso-${randomUUID()}.example.com` });
    authenticateAs('uts-cookie');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: userId } as User,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: randomUUID(),
      ssoSourceOrganizationId: organizationB,
    });

    const response = await responseFor(`period=all&viewType=${organizationA}`);

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'sso_required' });
  });

  it('excludes SSO-restricted and removed organizations from the all view for legacy credentials', async () => {
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organizationA, domain: `sso-${randomUUID()}.example.com` });
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.kilo_user_id, userId),
          eq(organization_memberships.organization_id, organizationB)
        )
      );
    authenticateAs('legacy');

    expect(await usageTotal('all')).toBe(PERSONAL_COST);
  });

  it('excludes an SSO-restricted organization from the all view while another organization is admitted', async () => {
    await db
      .insert(organization_sso_domains)
      .values({ organization_id: organizationA, domain: `sso-${randomUUID()}.example.com` });
    authenticateAs('legacy');

    expect(await usageTotal('all')).toBe(PERSONAL_COST + ORGANIZATION_B_COST);
  });

  it('excludes a removed organization from the all view while another membership remains admitted', async () => {
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.kilo_user_id, userId),
          eq(organization_memberships.organization_id, organizationB)
        )
      );
    authenticateAs('legacy');

    expect(await usageTotal('all')).toBe(PERSONAL_COST + ORGANIZATION_A_COST);
  });

  it('admits only the SSO-restricted organization matching a browser session provenance in the all view', async () => {
    await db.insert(organization_sso_domains).values([
      { organization_id: organizationA, domain: `sso-${randomUUID()}.example.com` },
      { organization_id: organizationB, domain: `sso-${randomUUID()}.example.com` },
    ]);
    authenticateAs('uts-cookie');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: userId } as User,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: randomUUID(),
      ssoSourceOrganizationId: organizationA,
    });

    expect(await usageTotal('all')).toBe(PERSONAL_COST + ORGANIZATION_A_COST);
  });

  it('filters a mixed-case duplicate organization subset in readProfileUsage', async () => {
    const coverage = await getUsageCoverage();
    const usage = await readProfileUsage(db, {
      userId,
      scope: {
        kind: 'personal_and_organizations',
        organizationIds: [organizationA.toUpperCase(), organizationA, organizationA.toLowerCase()],
      },
      since: null,
      groupBy: {},
      coverage,
    });

    expect(usage.reduce((sum, row) => sum + row.total_cost, 0)).toBe(
      PERSONAL_COST + ORGANIZATION_A_COST
    );
  });

  it('groups an enabled dimension omitted from orderBy', async () => {
    const coverage = await getUsageCoverage();
    const usage = await readProfileUsage(db, {
      userId,
      scope: { kind: 'all' },
      since: null,
      groupBy: { organization: true },
      coverage,
      orderBy: [],
    });

    expect(usage).toHaveLength(3);
    expect(usage.reduce((sum, row) => sum + row.total_cost, 0)).toBe(
      PERSONAL_COST + ORGANIZATION_A_COST + ORGANIZATION_B_COST
    );
  });

  it.each(['personal', 'all'])(
    'rejects bot credentials on the %s view with 403',
    async viewType => {
      authenticateAs('legacy');
      mockedGetUserFromAuth.mockResolvedValue({
        user: { id: userId, is_bot: true } as User,
        authFailedResponse: null,
      });

      const response = await responseFor(`period=all&viewType=${viewType}`);

      expect(response.status).toBe(403);
    }
  );

  it('admits a bot credential requesting its service-account organization', async () => {
    authenticateAs('legacy');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: userId, is_bot: true } as User,
      authFailedResponse: null,
      organizationId: organizationA,
    });

    expect(await usageTotal(organizationA)).toBe(ORGANIZATION_A_COST);
  });

  it.each<[string, () => string | undefined]>([
    ['a different organization', () => organizationB],
    ['no organization', () => undefined],
  ])(
    'rejects a bot credential requesting an organization with %s with 403 Access denied',
    async (_label, getAuthOrganizationId) => {
      const authOrganizationId = getAuthOrganizationId();
      authenticateAs('legacy');
      mockedGetUserFromAuth.mockResolvedValue({
        user: { id: userId, is_bot: true } as User,
        authFailedResponse: null,
        ...(authOrganizationId !== undefined && { organizationId: authOrganizationId }),
      });

      const response = await responseFor(`period=all&viewType=${organizationA}`);

      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Access denied' });
    }
  );

  it('resolves the all-view memberships and SSO policies from one combined membership read', async () => {
    authenticateAs('legacy');

    expect(await usageTotal('all')).toBe(PERSONAL_COST + ORGANIZATION_A_COST + ORGANIZATION_B_COST);

    expect(mockLoadEffectiveMembershipSsoRowsCalls).toBe(1);
    expect(mockResolveEffectiveOrganizationSsoPoliciesFromRowsCalls).toBe(1);
    expect(mockLegacyScopeLoaderCalls).toBe(0);
    expect(lastPolicyOrganizationIds.slice().sort()).toEqual([organizationA, organizationB].sort());
    expect(lastPolicyRowIds).toEqual(lastPolicyOrganizationIds);
  });

  it('resolves the organization-view membership and SSO policy from one combined membership read', async () => {
    authenticateAs('legacy');

    expect(await usageTotal(organizationA)).toBe(ORGANIZATION_A_COST);

    expect(mockLoadEffectiveMembershipSsoRowsCalls).toBe(1);
    expect(mockResolveEffectiveOrganizationSsoPoliciesFromRowsCalls).toBe(1);
    expect(mockLegacyScopeLoaderCalls).toBe(0);
    expect(lastPolicyOrganizationIds).toEqual([organizationA]);
    expect(lastPolicyRowIds).toEqual([organizationA]);
  });

  it('deduplicates direct and inherited membership rows by lowercase organization id', async () => {
    await db
      .update(organizations)
      .set({ parent_organization_id: organizationA })
      .where(eq(organizations.id, organizationB));
    authenticateAs('legacy');

    expect(await usageTotal('all')).toBe(PERSONAL_COST + ORGANIZATION_A_COST + ORGANIZATION_B_COST);

    expect(lastMembershipRowCount).toBeGreaterThan(lastPolicyOrganizationIds.length);
    expect(lastPolicyOrganizationIds.slice().sort()).toEqual([organizationA, organizationB].sort());
    expect(lastPolicyRowIds).toEqual(lastPolicyOrganizationIds);
    expect(new Set(lastPolicyOrganizationIds).size).toBe(lastPolicyOrganizationIds.length);
    expect(mockLegacyScopeLoaderCalls).toBe(0);
  });

  it('fails closed with 503 when the all-view membership lookup fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    authenticateAs('legacy');
    const failure = new Error('membership lookup failed');
    mockFailLoadEffectiveMembershipRowsForUser = failure;

    const response = await responseFor('period=all&viewType=all');

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Organization membership is unavailable' });
    expect(errorLogEvents(errorSpy)).toEqual([
      {
        event: 'profile.usage.scope_lookup_error',
        route: '/api/profile/usage',
        operation: 'load_user_memberships',
        errorName: 'Error',
      },
    ]);
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: { route: '/api/profile/usage', operation: 'load_user_memberships' },
    });
  });

  it('fails closed with 503 when the all-view SSO policy lookup fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    authenticateAs('legacy');
    const failure = new Error('policy lookup failed');
    mockFailResolveEffectiveOrganizationSsoPoliciesFromRows = failure;

    const response = await responseFor('period=all&viewType=all');

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Organization SSO policy is unavailable' });
    expect(errorLogEvents(errorSpy)).toEqual([
      {
        event: 'profile.usage.scope_lookup_error',
        route: '/api/profile/usage',
        operation: 'resolve_organization_sso_policies',
        errorName: 'Error',
      },
    ]);
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: { route: '/api/profile/usage', operation: 'resolve_organization_sso_policies' },
    });
  });

  it('fails closed with 503 when the organization membership lookup fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    authenticateAs('legacy');
    const failure = new Error('membership lookup failed');
    mockFailLoadEffectiveMembershipRows = failure;

    const response = await responseFor(`period=all&viewType=${organizationA}`);

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Organization membership is unavailable' });
    expect(errorLogEvents(errorSpy)).toEqual([
      {
        event: 'profile.usage.scope_lookup_error',
        route: '/api/profile/usage',
        operation: 'load_organization_membership',
        errorName: 'Error',
      },
    ]);
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: { route: '/api/profile/usage', operation: 'load_organization_membership' },
    });
  });

  it('fails closed with 503 when the organization SSO policy lookup fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    authenticateAs('legacy');
    const failure = new Error('policy lookup failed');
    mockFailResolveEffectiveOrganizationSsoPoliciesFromRows = failure;

    const response = await responseFor(`period=all&viewType=${organizationA}`);

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Organization SSO policy is unavailable' });
    expect(errorLogEvents(errorSpy)).toEqual([
      {
        event: 'profile.usage.scope_lookup_error',
        route: '/api/profile/usage',
        operation: 'resolve_organization_sso_policy',
        errorName: 'Error',
      },
    ]);
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: { route: '/api/profile/usage', operation: 'resolve_organization_sso_policy' },
    });
  });

  it('logs a bounded error code without leaking secrets or identifiers', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    authenticateAs('legacy');
    const failure = new Error(`secret=token-value org=${organizationA} user=${userId}`, {
      cause: Object.assign(new Error('inner token-value'), { code: 'ECONNREFUSED' }),
    });
    mockFailLoadEffectiveMembershipRowsForUser = failure;

    const response = await responseFor('period=all&viewType=all');

    expect(response.status).toBe(503);
    expect(errorLogEvents(errorSpy)).toEqual([
      {
        event: 'profile.usage.scope_lookup_error',
        route: '/api/profile/usage',
        operation: 'load_user_memberships',
        errorName: 'Error',
        errorCode: 'ECONNREFUSED',
      },
    ]);
    const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).not.toContain('token-value');
    expect(logged).not.toContain(organizationA);
    expect(logged).not.toContain(userId);
    expect(logged).not.toContain(failure.message);
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: { route: '/api/profile/usage', operation: 'load_user_memberships' },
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
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      authenticateAs('legacy');
      mockFailResolveEffectiveOrganizationSsoPoliciesFromRows = thrown;

      const response = await responseFor(`period=all&viewType=${organizationA}`);

      expect(response.status).toBe(503);
      expect(errorLogEvents(errorSpy)).toEqual([
        {
          event: 'profile.usage.scope_lookup_error',
          route: '/api/profile/usage',
          operation: 'resolve_organization_sso_policy',
          errorName: expectedName,
          ...(expectedCode !== undefined && { errorCode: expectedCode }),
        },
      ]);
      const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
      expect(logged).not.toContain('sensitive');
      expect(mockedCaptureException).toHaveBeenCalledWith(thrown, {
        tags: { route: '/api/profile/usage', operation: 'resolve_organization_sso_policy' },
      });
    }
  );

  it('does not report scope lookup errors on successful lookups', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    authenticateAs('legacy');

    const allResponse = await responseFor('period=all&viewType=all');
    expect(allResponse.status).toBe(200);

    const orgResponse = await responseFor(`period=all&viewType=${organizationA}`);
    expect(orgResponse.status).toBe(200);

    expect(errorLogEvents(errorSpy)).toEqual([]);
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  it.each(['uts-bearer', 'legacy', 'uts-cookie'] as const)(
    "reads the named organization's rows for a %s credential",
    async credential => {
      authenticateAs(credential);

      expect(await usageTotal(organizationA)).toBe(ORGANIZATION_A_COST);
      // The organization view requires a token signed for that organization.
      expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
        adminOnly: false,
        uts: { scope: KILO_API_UTS_SCOPES.profileRead, organizationId: organizationA },
      });
    }
  );

  describe('when the usage query fails', () => {
    // Renaming a table the rollup read needs makes Postgres refuse the statement; the refused
    // query's bound parameters carry the account id.
    async function failedQueryLogEntry(credential: Credential): Promise<string> {
      authenticateAs(credential);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      const request = new NextRequest(
        `https://example.test/api/profile/usage?period=all&viewType=${organizationA}`
      );

      await db.execute(sql`ALTER TABLE usage_hourly RENAME TO usage_hourly_hidden`);
      let failure: unknown;
      try {
        failure = await GET(request).catch((caught: unknown) => caught);
      } finally {
        await db.execute(sql`ALTER TABLE usage_hourly_hidden RENAME TO usage_hourly`);
      }

      const errorCalls = error.mock.calls;
      log.mockRestore();
      error.mockRestore();
      expect(failure).toBeInstanceOf(TRPCError);
      expect(failure).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Usage data temporarily unavailable',
      });
      expect((failure as TRPCError).cause).toBeUndefined();
      expect(errorCalls).toHaveLength(1);
      const [entry] = errorCalls[0] ?? [];
      expect(typeof entry).toBe('string');
      return String(entry);
    }

    it('logs no database error message for a UTS bearer', async () => {
      const entry = await failedQueryLogEntry('uts-bearer');

      expect(entry).not.toContain(userId);
      expect(JSON.parse(entry)).toEqual({
        type: 'usage_query_error',
        route: 'profile/usage',
        queryLabel: 'profile_usage_by_date',
        scope: 'user',
        period: 'all',
        reason: 'query_failed',
      });
    });

    it('keeps logging the database error message for a legacy credential', async () => {
      const entry = await failedQueryLogEntry('legacy');

      expect(entry).toContain(userId);
      expect(JSON.parse(entry)).toHaveProperty('message');
    });
  });
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * The route's query before it read the rollups, restricted to what the rollups hold: whole built
 * hours from the first hour at or after the period's start, of users with a row and of personal
 * and non-demo organization usage. It is the reference the route's results must match.
 */
async function referenceUsage({
  kiloUserId,
  viewType,
  period,
  groupByModel,
  credential,
}: {
  kiloUserId: string;
  viewType: string;
  period: Period;
  groupByModel: boolean;
  credential: Credential;
}) {
  const coverage = await getUsageCoverage();
  if (!coverage) return [];
  const conditions = [
    eq(microdollar_usage.kilo_user_id, kiloUserId),
    sql`${microdollar_usage.kilo_user_id} IN (SELECT id FROM kilocode_users)`,
    sql`(${microdollar_usage.organization_id} IS NULL OR ${microdollar_usage.organization_id} IN (
      SELECT id FROM organizations WHERE NOT ${isSalesDemoSettings(sql`settings`)}
    ))`,
    lt(microdollar_usage.created_at, coverage.endDate),
  ];
  const personalRowsOnly =
    viewType === 'personal' || (viewType === 'all' && credential === 'uts-bearer');
  if (personalRowsOnly) {
    conditions.push(isNull(microdollar_usage.organization_id));
  } else if (viewType !== 'all') {
    conditions.push(eq(microdollar_usage.organization_id, viewType));
  }
  const dateThreshold = getDateThreshold(period);
  const firstHourMs = dateThreshold
    ? Math.ceil(Date.parse(dateThreshold) / HOUR_MS) * HOUR_MS
    : -Infinity;
  conditions.push(
    gte(microdollar_usage.created_at, iso(Math.max(firstHourMs, Date.parse(coverage.startDate))))
  );
  const model = sql<
    string | null
  >`COALESCE(${microdollar_usage.requested_model}, ${microdollar_usage.model})`;
  const utcDay = sql<string>`(${microdollar_usage.created_at} AT TIME ZONE 'UTC')::date`;
  return db
    .select({
      date: utcDay,
      ...(groupByModel && { model }),
      total_cost: sql<number>`SUM(${microdollar_usage.cost})::float`,
      request_count: sql<number>`COUNT(*)::float`,
      total_input_tokens: sql<number>`SUM(${microdollar_usage.input_tokens})::float`,
      total_output_tokens: sql<number>`SUM(${microdollar_usage.output_tokens})::float`,
      total_cache_write_tokens: sql<number>`SUM(${microdollar_usage.cache_write_tokens})::float`,
      total_cache_hit_tokens: sql<number>`SUM(${microdollar_usage.cache_hit_tokens})::float`,
    })
    .from(microdollar_usage)
    .where(and(...conditions))
    .groupBy(utcDay, ...(groupByModel ? [model] : []))
    .orderBy(desc(utcDay), ...(groupByModel ? [model] : []));
}

async function routeUsage(query: string): Promise<unknown[]> {
  const response = await GET(new NextRequest(`https://example.test/api/profile/usage?${query}`));
  expect(response.status).toBe(200);
  const { usage } = (await response.json()) as { usage: unknown[] };
  return usage;
}

const MODELS: { requested_model: string | null; model: string | null }[] = [
  { requested_model: 'anthropic/claude-sonnet', model: 'anthropic/claude-sonnet-served' },
  { requested_model: null, model: 'openai/gpt-mini' },
  { requested_model: 'kilo-auto/frontier', model: null },
  { requested_model: null, model: null },
];

describe('GET /api/profile/usage over the usage rollups', () => {
  let rollupUserId: string;
  let organizationId: string;
  let salesDemoOrganizationId: string;
  let unmappedOrganizationId: string;
  // Hours [builtFrom, builtUntil) are built; usage before and after is only in `microdollar_usage`.
  let builtFrom: number;
  let builtUntil: number;
  let usageTimes: number[];
  let staleDay: string;

  beforeEach(async () => {
    await cleanupDbForTest();
    clearUsageCoverageCacheForTest();
    jest.resetAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});

    // The clock stands still, so the route and the reference read the same period thresholds and
    // the rows placed a minute either side of them stay there however long setup takes. It is
    // 12:30 UTC, so a threshold falls mid-hour and the built hours end inside a UTC day.
    const now = Math.floor(Date.now() / DAY_MS) * DAY_MS - 11.5 * HOUR_MS;
    jest.useFakeTimers({
      now,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    builtFrom = hourStart - 40 * DAY_MS;
    builtUntil = hourStart - 5 * HOUR_MS;
    const midnight = Math.floor((now - 10 * DAY_MS) / DAY_MS) * DAY_MS;
    usageTimes = [
      now - 500 * DAY_MS,
      now - 100 * DAY_MS,
      builtFrom - 1,
      builtFrom,
      builtFrom + 3 * HOUR_MS + 17 * 60 * 1000,
      now - 35 * DAY_MS,
      now - 30 * DAY_MS - 60 * 1000,
      now - 30 * DAY_MS + 60 * 1000,
      midnight - 1,
      midnight,
      midnight + 2 * HOUR_MS,
      now - 7 * DAY_MS - 60 * 1000,
      now - 7 * DAY_MS + 60 * 1000,
      now - 3 * DAY_MS,
      builtUntil - 1,
      builtUntil,
      now - 2 * HOUR_MS,
      now - 60 * 1000,
    ];
    staleDay = iso(now - 35 * DAY_MS).slice(0, 10);

    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    rollupUserId = user.id;
    organizationId = (await createTestOrganization('Rollup Org', user.id, 0)).id;
    const otherOrganizationId = (await createTestOrganization('Other Org', user.id, 0)).id;
    salesDemoOrganizationId = (
      await createTestOrganization('Sales Demo', user.id, 0, demoOrganizationSettings(new Date()))
    ).id;

    // An organization without a row, whose usage the rollups skip.
    unmappedOrganizationId = randomUUID();
    const owners: { kiloUserId: string; organizationId: string | null }[] = [
      { kiloUserId: user.id, organizationId: null },
      { kiloUserId: user.id, organizationId },
      { kiloUserId: user.id, organizationId: otherOrganizationId },
      { kiloUserId: user.id, organizationId: salesDemoOrganizationId },
      { kiloUserId: user.id, organizationId: unmappedOrganizationId },
      { kiloUserId: otherUser.id, organizationId: null },
      { kiloUserId: otherUser.id, organizationId },
    ];
    const rows = usageTimes.flatMap((time, timeIndex) =>
      owners.map((owner, ownerIndex) => {
        const n = timeIndex * owners.length + ownerIndex + 1;
        return {
          kilo_user_id: owner.kiloUserId,
          organization_id: owner.organizationId,
          ...MODELS[n % MODELS.length],
          cost: 1_000 * n + 7,
          input_tokens: 100 * n,
          output_tokens: 10 * n + 1,
          cache_write_tokens: n % 3,
          cache_hit_tokens: 5 * n,
          created_at: iso(time),
        };
      })
    );
    await db.insert(microdollar_usage).values(rows);

    const builtHours = new Set(
      usageTimes
        .filter(time => time >= builtFrom && time < builtUntil)
        .map(time => Math.floor(time / HOUR_MS) * HOUR_MS)
    );
    for (const hour of builtHours) await rebuildUsageHourlyHour(iso(hour), { db });
    await recordUsageHours(iso(builtFrom), iso(builtUntil));
    for (const day of await usageDailyDaysToBuild(db)) await rebuildUsageDailyDay(day, { db });
    // Usage added to an hour after its day was built: rebuilding the hour leaves the day stale
    // in `usage_daily`, which lacks this row, so the day must be read from `usage_hourly`.
    await db.insert(microdollar_usage).values({
      kilo_user_id: user.id,
      organization_id: null,
      model: 'late/model',
      cost: 50_000_000,
      input_tokens: 1,
      output_tokens: 2,
      cache_write_tokens: 3,
      cache_hit_tokens: 4,
      created_at: iso(now - 35 * DAY_MS + 1),
    });
    await rebuildUsageHourlyHour(iso(Math.floor((now - 35 * DAY_MS) / HOUR_MS) * HOUR_MS), { db });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function expectEveryViewToMatchReference() {
    let compared = 0;
    for (const period of ['week', 'month', 'year', 'all'] as const) {
      for (const viewType of [
        'personal',
        'all',
        organizationId,
        salesDemoOrganizationId,
        unmappedOrganizationId,
      ]) {
        for (const groupByModel of [false, true]) {
          for (const credential of ['legacy', 'uts-bearer'] as const) {
            // Non-member organization views are refused before the rollup read for non-UTS
            // credentials; the UTS bearer still reaches the query.
            if (credential === 'legacy' && viewType === unmappedOrganizationId) continue;
            authenticateAs(credential, rollupUserId);
            const query = `period=${period}&viewType=${viewType}&groupByModel=${groupByModel}`;
            const actual = await routeUsage(query);
            const expected = await referenceUsage({
              kiloUserId: rollupUserId,
              viewType,
              period,
              groupByModel,
              credential,
            });
            // Compared as JSON, so key order and number formatting are part of the contract.
            expect({ query, credential, usage: JSON.stringify(actual) }).toEqual({
              query,
              credential,
              usage: JSON.stringify(expected),
            });
            compared++;
          }
        }
      }
    }
    expect(compared).toBe(72);
  }

  it('builds the fixture with usage in daily, hourly and unbuilt hours', async () => {
    const [{ days, stale }] = (
      await db.execute<{ days: number; stale: number }>(sql`
        SELECT count(*)::int AS days, count(*) FILTER (WHERE day = ${staleDay}::date)::int AS stale
        FROM usage_daily_days
      `)
    ).rows;
    expect(days).toBeGreaterThan(30);
    expect(stale).toBe(1);
    authenticateAs('legacy', rollupUserId);
    const usage = await routeUsage('period=all&viewType=all&groupByModel=true');
    expect(usage.length).toBeGreaterThan(20);
  });

  it('returns what the raw query returns over the built hours for every period, view and grouping', async () => {
    await expectEveryViewToMatchReference();
  });

  it('reads built hours from the rollups, not from raw usage', async () => {
    authenticateAs('legacy', rollupUserId);
    const query = 'period=all&viewType=all&groupByModel=true';
    const before = await routeUsage(query);
    await db.execute(sql`
      DELETE FROM microdollar_usage
      WHERE created_at >= ${iso(builtFrom)}::timestamptz
        AND created_at < ${iso(builtUntil)}::timestamptz
    `);
    // Days held current in `usage_daily` are read from it, not from their hours.
    await db.execute(sql`
      DELETE FROM usage_hourly
      WHERE (hour AT TIME ZONE 'UTC')::date IN (
        SELECT day FROM usage_daily_days WHERE day <> ${staleDay}::date
      )
    `);

    expect(await routeUsage(query)).toEqual(before);
  });

  it('counts neither unbuilt hours, history before built coverage nor sales demo usage', async () => {
    authenticateAs('legacy', rollupUserId);
    const rawTotal = async (condition: SQL) =>
      (
        await db.execute<{ total: number }>(sql`
          SELECT COALESCE(SUM(cost), 0)::float AS total
          FROM microdollar_usage
          WHERE kilo_user_id = ${rollupUserId} AND ${condition}
        `)
      ).rows[0].total;
    const builtRange = sql`created_at >= ${iso(builtFrom)}::timestamptz AND created_at < ${iso(builtUntil)}::timestamptz`;
    const owned = sql`(organization_id IS NULL OR organization_id IN (
      SELECT id FROM organizations WHERE NOT ${isSalesDemoSettings(sql`settings`)}
    ))`;
    const expected = await rawTotal(sql`${builtRange} AND ${owned}`);

    const total = (usage: unknown[]) =>
      (usage as { total_cost: number }[]).reduce((sum, row) => sum + row.total_cost, 0);
    expect(total(await routeUsage('period=all&viewType=all'))).toBe(expected);

    // Each kind of usage the route leaves out exists in the fixture.
    expect(await rawTotal(sql`created_at >= ${iso(builtUntil)}::timestamptz`)).toBeGreaterThan(0);
    expect(await rawTotal(sql`created_at < ${iso(builtFrom)}::timestamptz`)).toBeGreaterThan(0);
    expect(
      await rawTotal(sql`${builtRange} AND organization_id = ${salesDemoOrganizationId}::uuid`)
    ).toBeGreaterThan(0);
    expect(
      await rawTotal(sql`${builtRange} AND organization_id = ${unmappedOrganizationId}::uuid`)
    ).toBeGreaterThan(0);
    expect(await routeUsage(`period=all&viewType=${salesDemoOrganizationId}`)).toEqual([]);
    authenticateAs('uts-bearer', rollupUserId);
    expect(await routeUsage(`period=all&viewType=${unmappedOrganizationId}`)).toEqual([]);
  });

  it('starts a period at the first whole hour after its start', async () => {
    authenticateAs('legacy', rollupUserId);
    const weekStart = Date.parse(getDateThreshold('week') as string);
    const firstHour = Math.ceil(weekStart / HOUR_MS) * HOUR_MS;
    // A row in the partial hour before the first whole hour, which the rollups cannot split.
    const partialHour = firstHour - 20 * 60 * 1000;
    expect(partialHour).toBeGreaterThanOrEqual(weekStart);
    await db.insert(microdollar_usage).values({
      kilo_user_id: rollupUserId,
      cost: 123_456_789,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: iso(partialHour),
    });
    await rebuildUsageHourlyHour(iso(Math.floor(partialHour / HOUR_MS) * HOUR_MS), { db });

    const usage = (await routeUsage('period=week&viewType=personal')) as {
      total_cost: number;
    }[];

    expect(usage.map(row => row.total_cost)).not.toContain(123_456_789);
    expect(JSON.stringify(usage)).toBe(
      JSON.stringify(
        await referenceUsage({
          kiloUserId: rollupUserId,
          viewType: 'personal',
          period: 'week',
          groupByModel: false,
          credential: 'legacy',
        })
      )
    );
  });

  it('uses each validated period and falls back to week for an unknown one', async () => {
    authenticateAs('legacy', rollupUserId);
    const byQuery = async (query: string) => JSON.stringify(await routeUsage(query));

    const week = await byQuery('period=week&viewType=personal');
    expect(await byQuery('period=month&viewType=personal')).not.toBe(week);
    expect(await byQuery('period=year&viewType=personal')).not.toBe(week);
    expect(await byQuery('period=all&viewType=personal')).not.toBe(week);
    expect(await byQuery('period=unknown&viewType=personal')).toBe(week);
    expect(await byQuery('period=&viewType=personal')).toBe(week);
    expect(await byQuery('viewType=personal')).toBe(week);
  });

  it('shares the canonical time period schema with the user router', () => {
    expect(PeriodSchema).toBe(TimePeriodSchema);
  });

  it('returns no usage for an account without a user row', async () => {
    const accountlessId = `anon:${randomUUID()}`;
    await db.insert(microdollar_usage).values(
      [builtFrom + 2 * HOUR_MS, builtUntil - HOUR_MS].map((time, index) => ({
        kilo_user_id: accountlessId,
        cost: 100 + index,
        input_tokens: 1,
        output_tokens: 1,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: iso(time),
      }))
    );
    await rebuildUsageHourlyHour(iso(builtFrom + 2 * HOUR_MS), { db });
    await rebuildUsageHourlyHour(iso(builtUntil - HOUR_MS), { db });
    authenticateAs('legacy', accountlessId);

    expect(await routeUsage('period=all&viewType=all')).toEqual([]);
  });

  it('returns no usage while nothing is built', async () => {
    await db.execute(sql`DELETE FROM usage_hourly_hours`);
    clearUsageCoverageCacheForTest();
    authenticateAs('legacy', rollupUserId);

    expect(await routeUsage('period=all&viewType=all')).toEqual([]);
  });

  it('logs no database error message for a UTS bearer when the rollup read fails', async () => {
    authenticateAs('uts-bearer', rollupUserId);
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    await db.execute(sql`ALTER TABLE usage_daily_days RENAME TO usage_daily_days_hidden`);
    let failure: unknown;
    try {
      failure = await GET(
        new NextRequest(
          `https://example.test/api/profile/usage?period=all&viewType=${organizationId}`
        )
      ).catch((caught: unknown) => caught);
    } finally {
      await db.execute(sql`ALTER TABLE usage_daily_days_hidden RENAME TO usage_daily_days`);
    }

    const errorCalls = error.mock.calls;
    error.mockRestore();
    expect(failure).toBeInstanceOf(TRPCError);
    expect(errorCalls).toHaveLength(1);
    const entry = String(errorCalls[0]?.[0]);
    expect(entry).not.toContain(rollupUserId);
    expect(JSON.parse(entry)).toEqual({
      type: 'usage_query_error',
      route: 'profile/usage',
      queryLabel: 'profile_usage_by_date',
      scope: 'user',
      period: 'all',
      reason: 'query_failed',
    });
  });

  it('fails the request when the coverage lookup fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await db.execute(sql`ALTER TABLE usage_hourly_hours RENAME TO usage_hourly_hours_hidden`);
    try {
      authenticateAs('legacy', rollupUserId);

      const failure: unknown = await GET(
        new NextRequest('https://example.test/api/profile/usage?period=all&viewType=all')
      ).catch((caught: unknown) => caught);

      expect(failure).toBeInstanceOf(TRPCError);
    } finally {
      await db.execute(sql`ALTER TABLE usage_hourly_hours_hidden RENAME TO usage_hourly_hours`);
    }
  });

  it('labels a model longer than the rollups store as the rollups store it', async () => {
    const longModel = `provider/${'x'.repeat(300)}`;
    await db.insert(microdollar_usage).values(
      [builtUntil - 30 * 60 * 1000, builtUntil - 10 * 60 * 1000].map(time => ({
        kilo_user_id: rollupUserId,
        model: longModel,
        cost: 1,
        input_tokens: 1,
        output_tokens: 1,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: iso(time),
      }))
    );
    await rebuildUsageHourlyHour(iso(builtUntil - HOUR_MS), { db });
    authenticateAs('legacy', rollupUserId);

    const usage = (await routeUsage('period=week&viewType=personal&groupByModel=true')) as {
      date: string;
      model: string | null;
      request_count: number;
    }[];

    const longRows = usage.filter(row => row.model?.startsWith('provider/x'));
    expect(longRows).toEqual([
      expect.objectContaining({
        date: iso(builtUntil).slice(0, 10),
        model: longModel.slice(0, 256),
        request_count: 2,
      }),
    ]);
  });
});
