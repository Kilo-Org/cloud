import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  cloud_agent_code_reviews,
  kiloclaw_instances,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import type { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { parseCsvRecords } from '@/lib/admin-csv';
import {
  encodeOssSponsorshipKeysetCursor,
  fetchOssSponsorshipKeysetPage,
  type OssSponsorshipKeysetCursor,
} from '@/lib/oss-sponsorship/list-query';
import { sponsorshipsCsv, type SponsorshipExportRow } from '@/app/admin/oss/export-csv';
import type * as OssSponsorshipExportRoute from './route';

const mockedGetUserFromAuth = jest.fn<typeof getUserFromAuth>();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: mockedGetUserFromAuth,
}));

const { GET } = jest.requireActual<typeof OssSponsorshipExportRoute>('./route');

function makeRequest(
  params: Record<string, string> = {},
  headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' },
  init: { signal?: AbortSignal } = {}
): NextRequest {
  const query = new URLSearchParams(params).toString();
  const suffix = query ? `?${query}` : '';
  return new NextRequest(`https://example.test/admin/api/oss-sponsorships/export${suffix}`, {
    headers,
    signal: init.signal,
  });
}

function hasSortKeySelection(fields: unknown): boolean {
  return typeof fields === 'object' && fields !== null && 'sort_key' in fields;
}

function captureKeysetSelectSql<T>(
  run: () => Promise<T>
): Promise<{ result: T; queryTexts: string[] }> {
  const queryTexts: string[] = [];
  const originalSelect = db.select.bind(db);
  const wrap = (builder: object): object =>
    new Proxy(builder, {
      get(target, property) {
        if (property === 'then') {
          return (onFulfilled: unknown, onRejected: unknown) => {
            const queryable = target as { toSQL?: () => { sql?: unknown } };
            const query = queryable.toSQL?.();
            if (typeof query?.sql === 'string') {
              queryTexts.push(query.sql);
            }
            return (target as PromiseLike<unknown>).then(onFulfilled as never, onRejected as never);
          };
        }
        const value = Reflect.get(target, property, target);
        if (typeof value === 'function') {
          return (...args: unknown[]) => wrap(value.apply(target, args) as object);
        }
        return value;
      },
    });

  const callOriginalSelect = (args: unknown[]): object =>
    (originalSelect as (...selectArgs: unknown[]) => object)(...args);
  const wrappedSelect = (...args: unknown[]) => {
    const builder = callOriginalSelect(args);
    return hasSortKeySelection(args[0]) ? wrap(builder) : builder;
  };
  const spy = jest
    .spyOn(db, 'select')
    .mockImplementation(wrappedSelect as unknown as typeof db.select);
  return run()
    .then(result => ({ result, queryTexts }))
    .finally(() => spy.mockRestore());
}

const insertedOrgIds: string[] = [];
const insertedUserIds: string[] = [];
let adminUserId = '';

async function insertTiedOrganizations(
  prefix: string,
  count: number,
  createdAt = '2026-04-01T12:00:00.123456Z'
): Promise<Array<{ id: string; name: string }>> {
  const rows = Array.from({ length: count }, (_, index) => ({
    name: `${prefix}-${String(index).padStart(4, '0')}`,
    plan: 'enterprise' as const,
    settings: { oss_sponsorship_tier: 1 as const },
    created_at: createdAt,
  }));
  const inserted = await db
    .insert(organizations)
    .values(rows)
    .returning({ id: organizations.id, name: organizations.name });
  insertedOrgIds.push(...inserted.map(row => row.id));
  return inserted;
}

function expectedRow(org: { id: string; name: string }, createdAt: string): SponsorshipExportRow {
  return {
    organizationName: org.name,
    organizationId: org.id,
    email: null,
    kiloUserId: null,
    hasKiloAccount: false,
    hasGitHubIntegration: false,
    hasCodeReviewsEnabled: false,
    isOnboardingComplete: false,
    hasCompletedCodeReview: false,
    hasKiloClawInstance: false,
    lastCodeReviewDate: null,
    tier: 1,
    monthlyCreditsUsd: null,
    currentBalanceUsd: 0,
    createdAt,
  };
}

beforeEach(async () => {
  jest.clearAllMocks();
  const adminUser = await insertTestUser({ is_admin: true });
  adminUserId = adminUser.id;
  insertedUserIds.push(adminUser.id);
  mockedGetUserFromAuth.mockResolvedValue({
    user: adminUser,
    authFailedResponse: null,
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  if (insertedUserIds.length > 0) {
    await db.delete(kiloclaw_instances).where(inArray(kiloclaw_instances.user_id, insertedUserIds));
  }
  if (insertedOrgIds.length > 0) {
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, insertedOrgIds));
    await db.delete(organizations).where(inArray(organizations.id, insertedOrgIds));
    insertedOrgIds.length = 0;
  }
  if (insertedUserIds.length > 0) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, insertedUserIds));
    insertedUserIds.length = 0;
  }
});

describe('GET /admin/api/oss-sponsorships/export', () => {
  it('refuses cross-origin requests before authentication', async () => {
    const response = await GET(makeRequest({}, { 'sec-fetch-site': 'cross-site' }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Cross-origin request refused' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  it('returns the admin auth failure response', async () => {
    const failure = NextResponse.json<FailureResult<string>>(
      { success: false, error: 'Unauthorized' },
      { status: 401 }
    );
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: failure,
    });

    const response = await GET(makeRequest());

    expect(response).toBe(failure);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({ adminOnly: true });
  });

  it('rejects invalid tier, sort, filter, and cursor query values', async () => {
    const encodeCursor = (cursor: Record<string, string>) =>
      Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
    const validId = '00000000-0000-4000-8000-000000000000';
    const validCreatedAt = '2026-04-01 12:00:00.123456+00';
    const invalidParams: Array<Record<string, string>> = [
      { tier: '9' },
      { sortField: 'unknown' },
      { sortDirection: 'sideways' },
      { hasKiloAccount: 'maybe' },
      { cursor: 'not-a-cursor' },
      {
        cursor: encodeCursor({ sortKey: validCreatedAt, createdAt: 'not-a-date', id: validId }),
      },
      {
        cursor: encodeCursor({
          sortKey: validCreatedAt,
          createdAt: validCreatedAt,
          id: 'not-a-uuid',
        }),
      },
      {
        sortField: 'hasKiloAccount',
        cursor: encodeCursor({
          sortKey: 'not-an-integer',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'tier',
        cursor: encodeCursor({
          sortKey: 'not-a-number',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'lastCodeReviewDate',
        cursor: encodeCursor({
          sortKey: 'not-a-timestamp',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'createdAt',
        cursor: encodeCursor({
          sortKey: '2026-02-30 00:00:00+00',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'lastCodeReviewDate',
        cursor: encodeCursor({
          sortKey: '2026-04-01 12:00:00+99:99',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'lastCodeReviewDate',
        cursor: encodeCursor({
          sortKey: '2026-04-01 12:00:00+16:00',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'lastCodeReviewDate',
        cursor: encodeCursor({
          sortKey: '2026-04-01 12:00:00+00:60',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'lastCodeReviewDate',
        cursor: encodeCursor({
          sortKey: '2026-04-01Z',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'lastCodeReviewDate',
        cursor: encodeCursor({
          sortKey: '2026-04-01+00',
          createdAt: validCreatedAt,
          id: validId,
        }),
      },
      {
        sortField: 'createdAt',
        cursor: encodeCursor({
          sortKey: validCreatedAt,
          createdAt: '2026-04-01Z',
          id: validId,
        }),
      },
      {
        sortField: 'createdAt',
        cursor: encodeCursor({
          sortKey: validCreatedAt,
          createdAt: '0000-01-01 00:00:00+00',
          id: validId,
        }),
      },
    ];
    for (const params of invalidParams) {
      const response = await GET(makeRequest(params));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.any(String) });
    }
  });

  it('returns the header without a trailing newline for empty results', async () => {
    const prefix = `oss-export-empty-${Date.now()}-${Math.random()}`;
    const response = await GET(makeRequest({ search: prefix }));

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    const csv = await response.text();
    expect(csv).toBe(sponsorshipsCsv([]));
    expect(csv.endsWith('\n')).toBe(false);
  });

  it('streams keyset pages with tied microsecond timestamps exactly once and without OFFSET or window counts', async () => {
    const prefix = `oss-export-ties-${Date.now()}-${Math.random()}`;
    const createdAt = '2026-04-01T12:00:00.123456Z';
    const inserted = await insertTiedOrganizations(prefix, 201, createdAt);
    const expectedOrder = [...inserted].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const expectedRows = expectedOrder.map(org => expectedRow(org, createdAt));

    const { result: response, queryTexts } = await captureKeysetSelectSql(async () => {
      const res = await GET(
        makeRequest({
          search: prefix,
          sortField: 'createdAt',
          sortDirection: 'desc',
        })
      );
      const text = await res.text();
      return { res, text };
    });

    expect(response.res.status).toBe(200);
    expect(response.text).toBe(sponsorshipsCsv(expectedRows));

    const records = parseCsvRecords(response.text);
    expect(records).toHaveLength(202);
    expect(records.slice(1).map(record => record.fields[1])).toEqual(
      expectedOrder.map(org => org.id)
    );

    expect(queryTexts).toHaveLength(2);
    for (const query of queryTexts) {
      expect(query).not.toMatch(/\bOFFSET\b/i);
      expect(query).not.toMatch(/count\s*\(\s*\*\s*\)\s*OVER/i);
      expect(query).toContain('::text');
      expect(query).toMatch(/limit \$\d+/i);
    }
    expect(queryTexts[1]).toContain('created_at');
    expect(queryTexts[1]).toContain('organizations');
  });

  it('uses limit plus one lookahead so exact multiples do not issue a trailing query', async () => {
    const prefix = `oss-export-lookahead-${Date.now()}-${Math.random()}`;
    await insertTiedOrganizations(prefix, 2);

    const selectSpy = jest.spyOn(db, 'select');
    const keysetSelectCount = () =>
      selectSpy.mock.calls.filter(call => hasSortKeySelection(call[0])).length;
    const first = await fetchOssSponsorshipKeysetPage({
      limit: 2,
      cursor: null,
      filters: { search: prefix },
    });
    expect(first.hasMore).toBe(false);
    expect(first.nextCursor).toBeNull();
    expect(first.items).toHaveLength(2);
    expect(keysetSelectCount()).toBe(1);

    selectSpy.mockClear();
    const firstOfTwoPages = await fetchOssSponsorshipKeysetPage({
      limit: 1,
      cursor: null,
      filters: { search: prefix },
    });
    expect(firstOfTwoPages.hasMore).toBe(true);
    expect(firstOfTwoPages.nextCursor).not.toBeNull();
    expect(keysetSelectCount()).toBe(1);
    const secondOfTwoPages = await fetchOssSponsorshipKeysetPage({
      limit: 1,
      cursor: firstOfTwoPages.nextCursor,
      filters: { search: prefix },
    });
    expect(secondOfTwoPages.hasMore).toBe(false);
    expect(secondOfTwoPages.nextCursor).toBeNull();
    expect([...firstOfTwoPages.items, ...secondOfTwoPages.items]).toHaveLength(2);
    expect(keysetSelectCount()).toBe(2);
  });

  it('paginates non-createdAt sorts across tied sort keys and timestamps using the id tie-breaker', async () => {
    const prefix = `oss-export-name-ties-${Date.now()}-${Math.random()}`;
    const createdAt = '2026-04-01T12:00:00.123456Z';
    const inserted = await db
      .insert(organizations)
      .values(
        Array.from({ length: 5 }, () => ({
          name: `${prefix}-same-name`,
          plan: 'enterprise' as const,
          settings: { oss_sponsorship_tier: 1 as const },
          created_at: createdAt,
        }))
      )
      .returning({ id: organizations.id });
    insertedOrgIds.push(...inserted.map(row => row.id));

    const collected: string[] = [];
    let cursor: OssSponsorshipKeysetCursor | null = null;
    for (;;) {
      const page = await fetchOssSponsorshipKeysetPage({
        limit: 2,
        cursor,
        filters: {
          search: prefix,
          sortField: 'organizationName',
          sortDirection: 'asc',
        },
      });
      collected.push(...page.items.map(item => item.organizationId));
      if (!page.hasMore) break;
      cursor = page.nextCursor;
    }

    const expectedOrder = [...inserted]
      .map(row => row.id)
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    expect(collected).toEqual(expectedOrder);
  });

  it('resumes after a valid encoded cursor query parameter', async () => {
    const prefix = `oss-export-cursor-${Date.now()}-${Math.random()}`;
    const createdAt = '2026-04-01T12:00:00.123456Z';
    const inserted = await insertTiedOrganizations(prefix, 3, createdAt);
    const expectedOrder = [...inserted].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

    const firstPage = await fetchOssSponsorshipKeysetPage({
      limit: 1,
      cursor: null,
      filters: {
        search: prefix,
        sortField: 'createdAt',
        sortDirection: 'desc',
      },
    });
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.items.map(item => item.organizationId)).toEqual([expectedOrder[0].id]);
    if (!firstPage.nextCursor) throw new Error('Expected a next cursor');
    const cursor = encodeOssSponsorshipKeysetCursor(firstPage.nextCursor);
    const response = await GET(
      makeRequest({
        search: prefix,
        sortField: 'createdAt',
        sortDirection: 'desc',
        cursor,
      })
    );

    expect(response.status).toBe(200);
    const csv = await response.text();
    expect(csv).toBe(
      sponsorshipsCsv(expectedOrder.slice(1).map(org => expectedRow(org, createdAt)))
    );
    const records = parseCsvRecords(csv);
    expect(records).toHaveLength(3);
    expect(records.slice(1).map(record => record.fields[1])).toEqual(
      expectedOrder.slice(1).map(org => org.id)
    );
    expect(records.slice(1).map(record => record.fields[1])).not.toContain(expectedOrder[0].id);
  });

  it('maps every exported column from non-default organization records', async () => {
    const prefix = `oss-export-fields-${Date.now()}-${Math.random()}`;
    const createdAtA = '2026-05-01T10:00:00.000Z';
    const createdAtB = '2026-05-01T11:00:00.000Z';
    const createdAtC = '2026-05-01T09:00:00.000Z';
    const lastReviewDate = '2026-06-15T08:30:00.000Z';
    const installationBase = `${Date.now()}${Math.floor(Math.random() * 1000)
      .toString()
      .padStart(3, '0')}`;

    const [userA, userC] = await Promise.all([
      insertTestUser({ google_user_email: `${prefix}-owner-a@example.com` }),
      insertTestUser({ google_user_email: `${prefix}-owner-c@example.com` }),
    ]);
    insertedUserIds.push(userA.id, userC.id);

    const insertedOrgs = await db
      .insert(organizations)
      .values([
        {
          name: `${prefix}-a`,
          plan: 'enterprise' as const,
          settings: {
            oss_sponsorship_tier: 1 as const,
            oss_monthly_credit_amount_microdollars: 250_000_000,
          },
          total_microdollars_acquired: 123_450_000,
          microdollars_used: 0,
          created_at: createdAtA,
        },
        {
          name: `${prefix}-b`,
          plan: 'enterprise' as const,
          settings: {
            oss_sponsorship_tier: 2 as const,
            oss_monthly_credit_amount_microdollars: 100_000_000,
          },
          total_microdollars_acquired: 0,
          microdollars_used: 12_340_000,
          created_at: createdAtB,
        },
        {
          name: `${prefix}-c`,
          plan: 'enterprise' as const,
          settings: {
            oss_sponsorship_tier: 3 as const,
            oss_monthly_credit_amount_microdollars: 0,
          },
          total_microdollars_acquired: 7_500_000,
          microdollars_used: 0,
          created_at: createdAtC,
        },
      ])
      .returning({ id: organizations.id, name: organizations.name });
    insertedOrgIds.push(...insertedOrgs.map(row => row.id));
    const orgA = insertedOrgs.find(row => row.name === `${prefix}-a`);
    const orgB = insertedOrgs.find(row => row.name === `${prefix}-b`);
    const orgC = insertedOrgs.find(row => row.name === `${prefix}-c`);
    if (!orgA || !orgB || !orgC) throw new Error('Expected all inserted organizations');

    await db.insert(organization_memberships).values([
      { organization_id: orgA.id, kilo_user_id: userA.id, role: 'owner' },
      { organization_id: orgC.id, kilo_user_id: userC.id, role: 'owner' },
    ]);
    await db.insert(platform_integrations).values([
      {
        owned_by_organization_id: orgA.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `${installationBase}1`,
        integration_status: 'active',
        github_connection_role: 'workflow',
      },
      {
        owned_by_organization_id: orgB.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `${installationBase}2`,
        integration_status: 'active',
        github_connection_role: 'workflow',
      },
    ]);
    await db.insert(agent_configs).values([
      {
        owned_by_organization_id: orgB.id,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: true,
        created_by: 'oss-export-test',
      },
      {
        owned_by_organization_id: orgC.id,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: true,
        created_by: 'oss-export-test',
      },
    ]);
    await db.insert(cloud_agent_code_reviews).values({
      owned_by_organization_id: orgA.id,
      repo_full_name: `${prefix}/repo`,
      pr_number: 1,
      pr_url: `https://github.com/example/${prefix}/pull/1`,
      pr_title: 'Test review',
      pr_author: 'author',
      base_ref: 'main',
      head_ref: 'feature',
      head_sha: 'abcdef',
      status: 'completed',
      completed_at: lastReviewDate,
    });
    await db.insert(kiloclaw_instances).values({
      user_id: userC.id,
      sandbox_id: `sandbox-${prefix}`,
    });

    const response = await GET(
      makeRequest({
        search: prefix,
        sortField: 'organizationName',
        sortDirection: 'asc',
      })
    );

    expect(response.status).toBe(200);
    const csv = await response.text();
    expect(csv).toBe(
      sponsorshipsCsv([
        {
          organizationName: orgA.name,
          organizationId: orgA.id,
          email: userA.google_user_email,
          kiloUserId: userA.id,
          hasKiloAccount: true,
          hasGitHubIntegration: true,
          hasCodeReviewsEnabled: false,
          isOnboardingComplete: false,
          hasCompletedCodeReview: true,
          hasKiloClawInstance: false,
          lastCodeReviewDate: lastReviewDate,
          tier: 1,
          monthlyCreditsUsd: 250,
          currentBalanceUsd: 123.45,
          createdAt: createdAtA,
        },
        {
          organizationName: orgB.name,
          organizationId: orgB.id,
          email: null,
          kiloUserId: null,
          hasKiloAccount: false,
          hasGitHubIntegration: true,
          hasCodeReviewsEnabled: true,
          isOnboardingComplete: true,
          hasCompletedCodeReview: false,
          hasKiloClawInstance: false,
          lastCodeReviewDate: null,
          tier: 2,
          monthlyCreditsUsd: 100,
          currentBalanceUsd: -12.34,
          createdAt: createdAtB,
        },
        {
          organizationName: orgC.name,
          organizationId: orgC.id,
          email: userC.google_user_email,
          kiloUserId: userC.id,
          hasKiloAccount: true,
          hasGitHubIntegration: false,
          hasCodeReviewsEnabled: true,
          isOnboardingComplete: false,
          hasCompletedCodeReview: false,
          hasKiloClawInstance: true,
          lastCodeReviewDate: null,
          tier: 3,
          monthlyCreditsUsd: null,
          currentBalanceUsd: 7.5,
          createdAt: createdAtC,
        },
      ])
    );

    const records = parseCsvRecords(csv);
    expect(records).toHaveLength(4);
    expect(records.slice(1).map(record => record.fields[1])).toEqual([orgA.id, orgB.id, orgC.id]);
  });

  it('filters exported rows by tier and boolean query parameters', async () => {
    const prefix = `oss-export-filters-${Date.now()}-${Math.random()}`;
    const installationBase = `${Date.now()}${Math.floor(Math.random() * 1000)
      .toString()
      .padStart(3, '0')}`;

    const [userA, userC] = await Promise.all([
      insertTestUser({ google_user_email: `${prefix}-owner-a@example.com` }),
      insertTestUser({ google_user_email: `${prefix}-owner-c@example.com` }),
    ]);
    insertedUserIds.push(userA.id, userC.id);

    const insertedOrgs = await db
      .insert(organizations)
      .values([
        {
          name: `${prefix}-a`,
          plan: 'enterprise' as const,
          settings: { oss_sponsorship_tier: 1 as const },
          created_at: '2026-05-01T10:00:00.000Z',
        },
        {
          name: `${prefix}-b`,
          plan: 'enterprise' as const,
          settings: { oss_sponsorship_tier: 2 as const },
          created_at: '2026-05-01T11:00:00.000Z',
        },
        {
          name: `${prefix}-c`,
          plan: 'enterprise' as const,
          settings: { oss_sponsorship_tier: 3 as const },
          created_at: '2026-05-01T09:00:00.000Z',
        },
      ])
      .returning({ id: organizations.id, name: organizations.name });
    insertedOrgIds.push(...insertedOrgs.map(row => row.id));
    const orgA = insertedOrgs.find(row => row.name === `${prefix}-a`);
    const orgB = insertedOrgs.find(row => row.name === `${prefix}-b`);
    const orgC = insertedOrgs.find(row => row.name === `${prefix}-c`);
    if (!orgA || !orgB || !orgC) throw new Error('Expected all inserted organizations');

    await db.insert(organization_memberships).values([
      { organization_id: orgA.id, kilo_user_id: userA.id, role: 'owner' },
      { organization_id: orgC.id, kilo_user_id: userC.id, role: 'owner' },
    ]);
    await db.insert(platform_integrations).values([
      {
        owned_by_organization_id: orgA.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `${installationBase}1`,
        integration_status: 'active',
        github_connection_role: 'workflow',
      },
      {
        owned_by_organization_id: orgB.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `${installationBase}2`,
        integration_status: 'active',
        github_connection_role: 'workflow',
      },
    ]);
    await db.insert(agent_configs).values([
      {
        owned_by_organization_id: orgB.id,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: true,
        created_by: 'oss-export-test',
      },
      {
        owned_by_organization_id: orgC.id,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: true,
        created_by: 'oss-export-test',
      },
    ]);

    const exportedIds = async (params: Record<string, string>): Promise<string[]> => {
      const response = await GET(
        makeRequest({
          search: prefix,
          sortField: 'organizationName',
          sortDirection: 'asc',
          ...params,
        })
      );
      expect(response.status).toBe(200);
      return parseCsvRecords(await response.text())
        .slice(1)
        .map(record => record.fields[1]);
    };

    expect(await exportedIds({ tier: '1' })).toEqual([orgA.id]);
    expect(await exportedIds({ tier: '2' })).toEqual([orgB.id]);
    expect(await exportedIds({ tier: '3' })).toEqual([orgC.id]);
    expect(await exportedIds({ hasKiloAccount: 'yes' })).toEqual([orgA.id, orgC.id]);
    expect(await exportedIds({ hasKiloAccount: 'no' })).toEqual([orgB.id]);
    expect(await exportedIds({ hasGitHubIntegration: 'yes' })).toEqual([orgA.id, orgB.id]);
    expect(await exportedIds({ hasGitHubIntegration: 'no' })).toEqual([orgC.id]);
    expect(await exportedIds({ hasCodeReviewsEnabled: 'yes' })).toEqual([orgB.id, orgC.id]);
    expect(await exportedIds({ hasCodeReviewsEnabled: 'no' })).toEqual([orgA.id]);
    expect(await exportedIds({ isOnboardingComplete: 'yes' })).toEqual([orgB.id]);
    expect(await exportedIds({ isOnboardingComplete: 'no' })).toEqual([orgA.id, orgC.id]);
    expect(await exportedIds({ hasKiloAccount: 'yes', hasCodeReviewsEnabled: 'yes' })).toEqual([
      orgC.id,
    ]);
  });

  it('stops querying after the stream is cancelled', async () => {
    const prefix = `oss-export-cancel-${Date.now()}-${Math.random()}`;
    await insertTiedOrganizations(prefix, 201);

    const selectSpy = jest.spyOn(db, 'select');
    const response = await GET(makeRequest({ search: prefix }));
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Response body missing');
    await reader.read();
    await reader.cancel();
    await new Promise(resolve => setTimeout(resolve, 20));

    const keysetCalls = selectSpy.mock.calls.filter(call => {
      const fields = call[0];
      return typeof fields === 'object' && fields !== null && 'sort_key' in fields;
    });
    expect(keysetCalls).toHaveLength(1);
  });

  it('stops querying when the request is already aborted', async () => {
    const prefix = `oss-export-abort-${Date.now()}-${Math.random()}`;
    await insertTiedOrganizations(prefix, 2);
    const controller = new AbortController();
    controller.abort();

    const selectSpy = jest.spyOn(db, 'select');
    const response = await GET(
      makeRequest({ search: prefix }, undefined, { signal: controller.signal })
    );
    const text = await response.text();

    expect(text).toBe('');
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it('stops streaming when admin access is revoked mid-export', async () => {
    const prefix = `oss-export-revoked-${Date.now()}-${Math.random()}`;
    await insertTiedOrganizations(prefix, 201);
    const originalFindFirst = db.query.kilocode_users.findFirst.bind(db.query.kilocode_users);
    const findFirst = originalFindFirst as (
      ...args: unknown[]
    ) => ReturnType<typeof originalFindFirst>;
    let authChecks = 0;
    jest.spyOn(db.query.kilocode_users, 'findFirst').mockImplementation((async (
      ...args: unknown[]
    ) => {
      const currentUser = await findFirst(...args);
      authChecks += 1;
      if (authChecks === 1) {
        await db
          .update(kilocode_users)
          .set({ is_admin: false })
          .where(eq(kilocode_users.id, adminUserId));
      }
      return currentUser;
    }) as never);

    const response = await GET(makeRequest({ search: prefix }));
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Response body missing');
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(decoder.decode(value));
        }
      })()
    ).rejects.toThrow('Admin access required');

    const records = parseCsvRecords(chunks.join(''));
    expect(records).toHaveLength(201);
    expect(records.slice(1).every(record => record.fields[0].includes(prefix))).toBe(true);
  });

  it('errors the stream instead of closing cleanly when a later batch fails', async () => {
    const prefix = `oss-export-midfail-${Date.now()}-${Math.random()}`;
    await insertTiedOrganizations(prefix, 201);
    const originalSelect = db.select.bind(db);
    let selectCalls = 0;
    jest.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
      selectCalls += 1;
      if (selectCalls === 5) {
        throw new Error('mid-stream failure');
      }
      return (originalSelect as (...selectArgs: unknown[]) => unknown)(...args);
    }) as unknown as typeof db.select);

    const response = await GET(makeRequest({ search: prefix }));
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Response body missing');
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(decoder.decode(value));
        }
      })()
    ).rejects.toThrow('mid-stream failure');
    expect(chunks.join('')).toContain(prefix);
  });
});
