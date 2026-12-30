import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { cleanupDbForTest, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  blacklisted_domains,
  organization_memberships,
  referral_codes,
  user_admin_notes,
} from '@kilocode/db/schema';
import {
  autoTopUpFilterValues,
  blockedStatusFilterValues,
  hasValidationFilterValues,
  orgMembershipFilterValues,
  parseAutoTopUpFilter,
  parseBlockedStatusFilter,
  parseHasValidationFilter,
  parseOrgMembershipFilter,
  parsePaymentStatusFilter,
  paymentStatusFilterValues,
  type UsersApiResponse,
} from '@/types/admin';
import type * as AdminModule from '@/types/admin';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/types/admin', () => {
  const actual = jest.requireActual<typeof AdminModule>('@/types/admin');
  return {
    ...actual,
    parseAutoTopUpFilter: jest.fn(actual.parseAutoTopUpFilter),
  };
});

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

describe('GET /admin/api/users', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('flags users whose email domain or a parent domain is blacklisted', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    await db.insert(blacklisted_domains).values([{ domain: 'spam.org' }, { domain: 'unused.io' }]);
    const exact = await insertTestUser({ google_user_email: 'exact@spam.org' });
    const subdomain = await insertTestUser({ google_user_email: 'sub@Mail.Spam.org' });
    const lookalike = await insertTestUser({ google_user_email: 'lookalike@notspam.org' });

    const response = await GET(new NextRequest('http://localhost:3000/admin/api/users?limit=100'));
    const body = (await response.json()) as UsersApiResponse;

    expect(response.status).toBe(200);
    expect(
      Object.fromEntries(body.users.map(user => [user.id, user.is_blacklisted_by_domain]))
    ).toEqual({
      [admin.id]: false,
      [exact.id]: true,
      [subdomain.id]: true,
      [lookalike.id]: false,
    });
  });

  it('omits credential and token columns from every returned user', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const appStoreAccountToken = crypto.randomUUID();
    const target = await insertTestUser({
      google_user_email: 'target@example.com',
      api_token_pepper: 'route-test-api-pepper',
      web_session_pepper: 'route-test-web-pepper',
      app_store_account_token: appStoreAccountToken,
    });

    const response = await GET(new NextRequest('http://localhost:3000/admin/api/users?limit=100'));
    const body = (await response.json()) as UsersApiResponse;

    expect(response.status).toBe(200);
    expect(body.users.map(user => user.id)).toContain(target.id);
    for (const user of body.users) {
      expect(user).not.toHaveProperty('api_token_pepper');
      expect(user).not.toHaveProperty('web_session_pepper');
      expect(user).not.toHaveProperty('app_store_account_token');
    }
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('route-test-api-pepper');
    expect(serialized).not.toContain('route-test-web-pepper');
    expect(serialized).not.toContain(appStoreAccountToken);
  });

  it('matches notesSearch on note_content and blocked_reason via EXISTS', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const noteOnly = await insertTestUser({ google_user_email: 'note@example.com' });
    const blockedOnly = await insertTestUser({
      google_user_email: 'blocked@example.com',
      blocked_reason: 'Account flagged for Widget abuse',
    });
    const both = await insertTestUser({
      google_user_email: 'both@example.com',
      blocked_reason: 'Widget related block',
    });
    const unrelated = await insertTestUser({ google_user_email: 'other@example.com' });

    await db.insert(user_admin_notes).values([
      { kilo_user_id: noteOnly.id, note_content: 'Suspicious widget activity' },
      { kilo_user_id: both.id, note_content: 'widget note one' },
      { kilo_user_id: both.id, note_content: 'another WIDGET note' },
    ]);

    const querySpy = jest.spyOn(pool, 'query');
    try {
      const response = await GET(
        new NextRequest('https://example.test/admin/api/users?notesSearch=widget&limit=100')
      );
      const body = (await response.json()) as UsersApiResponse;

      expect(response.status).toBe(200);
      expect(body.users.map(user => user.id).sort()).toEqual(
        [noteOnly.id, blockedOnly.id, both.id].sort()
      );
      expect(body.pagination.total).toBe(3);
      expect(body.users.some(user => user.id === unrelated.id)).toBe(false);

      const capturedSql = (querySpy.mock.calls as unknown as unknown[][]).map(call => {
        const first = call[0];
        if (typeof first === 'string') return first;
        if (first && typeof first === 'object' && 'text' in first) {
          return String((first as { text?: unknown }).text ?? '');
        }
        return '';
      });
      expect(
        capturedSql.some(
          sqlText => /select\s+distinct/i.test(sqlText) && /"?user_admin_notes"?/i.test(sqlText)
        )
      ).toBe(false);
      const userQueries = capturedSql.filter(sqlText => /from\s+"?kilocode_users"?/i.test(sqlText));
      expect(userQueries.length).toBeGreaterThanOrEqual(2);
      expect(
        userQueries.some(
          sqlText => /exists\s*\(/i.test(sqlText) && /"?user_admin_notes"?/i.test(sqlText)
        )
      ).toBe(true);
      expect(
        userQueries.some(sqlText => /"?kilocode_users"?\."?id"?\s+in\s*\(/i.test(sqlText))
      ).toBe(false);
    } finally {
      querySpy.mockRestore();
    }
  });

  it('matches search on referral code via EXISTS without a separate pre-query', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const owner = await insertTestUser({ google_user_email: 'owner@example.com' });
    const unrelated = await insertTestUser({ google_user_email: 'unrelated@example.com' });
    await db.insert(referral_codes).values({
      kilo_user_id: owner.id,
      code: 'EXACT-CODE',
    });

    const querySpy = jest.spyOn(pool, 'query');
    try {
      const response = await GET(
        new NextRequest('https://example.test/admin/api/users?search=EXACT-CODE&limit=100')
      );
      const body = (await response.json()) as UsersApiResponse;

      expect(response.status).toBe(200);
      expect(body.users.map(user => user.id)).toEqual([owner.id]);
      expect(body.users.some(user => user.id === unrelated.id)).toBe(false);
      expect(body.pagination.total).toBe(1);

      const capturedSql = (querySpy.mock.calls as unknown as unknown[][]).map(call => {
        const first = call[0];
        if (typeof first === 'string') return first;
        if (first && typeof first === 'object' && 'text' in first) {
          return String((first as { text?: unknown }).text ?? '');
        }
        return '';
      });
      expect(
        capturedSql.some(
          sqlText =>
            /from\s+"?referral_codes"?/i.test(sqlText) &&
            !/from\s+"?kilocode_users"?/i.test(sqlText)
        )
      ).toBe(false);
      const userQueries = capturedSql.filter(sqlText => /from\s+"?kilocode_users"?/i.test(sqlText));
      expect(userQueries.length).toBeGreaterThanOrEqual(2);
      expect(
        userQueries.every(
          sqlText => /exists\s*\(/i.test(sqlText) && /from\s+"?referral_codes"?/i.test(sqlText)
        )
      ).toBe(true);
    } finally {
      querySpy.mockRestore();
    }
  });

  it('returns no users when notesSearch matches nothing', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const target = await insertTestUser({ google_user_email: 'target@example.com' });
    await db
      .insert(user_admin_notes)
      .values({ kilo_user_id: target.id, note_content: 'ordinary note' });

    const response = await GET(
      new NextRequest('https://example.test/admin/api/users?notesSearch=no-such-term')
    );
    const body = (await response.json()) as UsersApiResponse;

    expect(response.status).toBe(200);
    expect(body.users).toEqual([]);
    expect(body.pagination.total).toBe(0);
  });

  it('composes notesSearch with blockedStatus and pagination', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const unblockedMatch = await insertTestUser({ google_user_email: 'unblocked@example.com' });
    const blockedMatch = await insertTestUser({
      google_user_email: 'blocked@example.com',
      blocked_reason: 'blocked for widget',
    });
    await db.insert(user_admin_notes).values([
      { kilo_user_id: unblockedMatch.id, note_content: 'widget note' },
      { kilo_user_id: blockedMatch.id, note_content: 'widget note' },
    ]);

    const url = new URL('https://example.test/admin/api/users');
    url.search = new URLSearchParams({
      notesSearch: 'widget',
      blockedStatus: 'not_blocked',
      page: '1',
      limit: '1',
    }).toString();
    const response = await GET(new NextRequest(url));
    const body = (await response.json()) as UsersApiResponse;

    expect(response.status).toBe(200);
    expect(body.users.map(user => user.id)).toEqual([unblockedMatch.id]);
    expect(body.pagination).toMatchObject({ page: 1, limit: 1, total: 1, totalPages: 1 });
  });

  it('runs the list and enrichment queries in two concurrent waves', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const target = await insertTestUser({ google_user_email: 'concurrent@example.com' });

    const original = pool.query.bind(pool);
    const callOriginal = original as unknown as (...queryArgs: unknown[]) => unknown;
    let activeStage1 = 0;
    let maxStage1 = 0;
    let activeStage2 = 0;
    let maxStage2 = 0;
    const stage2Tables = new Set<string>();
    const enrichmentTables = [
      'payment_methods',
      'user_admin_notes',
      'credit_transactions',
      'blacklisted_domains',
    ];
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      const [config] = args;
      const text =
        typeof config === 'string'
          ? config
          : String((config as { text?: unknown } | undefined)?.text ?? '');
      const isStage1 = /from\s+"?kilocode_users"?/i.test(text);
      let decrement: () => void;
      if (isStage1) {
        activeStage1++;
        maxStage1 = Math.max(maxStage1, activeStage1);
        decrement = () => {
          activeStage1--;
        };
      } else {
        activeStage2++;
        maxStage2 = Math.max(maxStage2, activeStage2);
        decrement = () => {
          activeStage2--;
        };
        for (const table of enrichmentTables) {
          if (new RegExp(`"?${table}"?`).test(text)) stage2Tables.add(table);
        }
      }

      return new Promise((resolve, reject) => {
        setTimeout(() => {
          Promise.resolve(callOriginal(...args)).then(
            value => {
              decrement();
              resolve(value);
            },
            error => {
              decrement();
              reject(error);
            }
          );
        }, 25);
      });
    }) as unknown as typeof pool.query);

    try {
      const response = await GET(new NextRequest('https://example.test/admin/api/users?limit=100'));
      const body = (await response.json()) as UsersApiResponse;

      expect(response.status).toBe(200);
      expect(body.users.map(user => user.id)).toContain(target.id);
      expect(body.users.find(user => user.id === target.id)).toMatchObject({
        is_blacklisted_by_domain: false,
        admin_notes: [],
      });
      expect(body.pagination).toEqual({ page: 1, limit: 100, total: 2, totalPages: 1 });
      expect(maxStage1).toBeGreaterThanOrEqual(2);
      expect(maxStage2).toBeGreaterThanOrEqual(2);
      expect([...stage2Tables].sort()).toEqual([...enrichmentTables].sort());
    } finally {
      querySpy.mockRestore();
    }
  });

  it('exposes one canonical filter contract that normalizes unknown values to all', () => {
    expect(hasValidationFilterValues).toEqual(['all', 'true', 'false']);
    expect(blockedStatusFilterValues).toEqual(['all', 'blocked', 'not_blocked']);
    expect(orgMembershipFilterValues).toEqual(['all', 'in_org', 'not_in_org']);
    expect(paymentStatusFilterValues).toEqual(['all', 'paid', 'never_paid']);
    expect(autoTopUpFilterValues).toEqual(['all', 'enabled', 'disabled']);

    for (const value of hasValidationFilterValues) {
      expect(parseHasValidationFilter(value)).toBe(value);
    }
    for (const value of blockedStatusFilterValues) {
      expect(parseBlockedStatusFilter(value)).toBe(value);
    }
    for (const value of orgMembershipFilterValues) {
      expect(parseOrgMembershipFilter(value)).toBe(value);
    }
    for (const value of paymentStatusFilterValues) {
      expect(parsePaymentStatusFilter(value)).toBe(value);
    }
    for (const value of autoTopUpFilterValues) {
      expect(parseAutoTopUpFilter(value)).toBe(value);
    }

    for (const parse of [
      parseHasValidationFilter,
      parseBlockedStatusFilter,
      parseOrgMembershipFilter,
      parsePaymentStatusFilter,
      parseAutoTopUpFilter,
    ]) {
      expect(parse('unknown')).toBe('all');
      expect(parse(undefined)).toBe('all');
      expect(parse(null)).toBe('all');
    }
  });

  it('applies each shared user filter value and normalizes unknown values to all', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const matching = await insertTestUser({
      google_user_email: 'matching@example.com',
      has_validation_stytch: true,
      has_validation_novel_card_with_hold: true,
      blocked_reason: 'blocked for widget',
      total_microdollars_acquired: 100,
      auto_top_up_enabled: true,
    });
    const opposite = await insertTestUser({
      google_user_email: 'opposite@example.com',
      has_validation_stytch: false,
      has_validation_novel_card_with_hold: false,
      blocked_reason: null,
      total_microdollars_acquired: 0,
      auto_top_up_enabled: false,
    });
    const organization = await createTestOrganization('Filter Org', admin.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: matching.id,
      role: 'member',
    });

    async function fetchUserIds(params: Record<string, string>) {
      const url = new URL('https://example.test/admin/api/users');
      url.search = new URLSearchParams({ limit: '100', ...params }).toString();
      const response = await GET(new NextRequest(url));
      expect(response.status).toBe(200);
      const body = (await response.json()) as UsersApiResponse;
      return new Set(body.users.map(user => user.id));
    }

    const cases: [Record<string, string>, string][] = [
      [{ hasValidationStytch: hasValidationFilterValues[1] }, matching.id],
      [{ hasValidationStytch: hasValidationFilterValues[2] }, opposite.id],
      [{ hasValidationNovelCard: hasValidationFilterValues[1] }, matching.id],
      [{ hasValidationNovelCard: hasValidationFilterValues[2] }, opposite.id],
      [{ blockedStatus: blockedStatusFilterValues[1] }, matching.id],
      [{ blockedStatus: blockedStatusFilterValues[2] }, opposite.id],
      [{ orgMembership: 'in_org' }, matching.id],
      [{ orgMembership: 'not_in_org' }, opposite.id],
      [{ paymentStatus: 'paid' }, matching.id],
      [{ paymentStatus: 'never_paid' }, opposite.id],
      [{ autoTopUp: 'enabled' }, matching.id],
      [{ autoTopUp: 'disabled' }, opposite.id],
    ];

    for (const [params, expectedId] of cases) {
      const ids = await fetchUserIds(params);
      expect([...ids].sort()).toContain(expectedId);
      expect([...ids].sort()).not.toContain(expectedId === matching.id ? opposite.id : matching.id);
    }

    const fallbackCases: Record<string, string>[] = [
      {},
      {
        hasValidationStytch: 'unknown',
        hasValidationNovelCard: 'unknown',
        blockedStatus: 'unknown',
        orgMembership: 'unknown',
        paymentStatus: 'unknown',
        autoTopUp: 'unknown',
      },
    ];
    for (const params of fallbackCases) {
      const ids = await fetchUserIds(params);
      expect(ids.has(matching.id)).toBe(true);
      expect(ids.has(opposite.id)).toBe(true);
    }

    const parseAutoTopUp = jest.mocked(parseAutoTopUpFilter);
    parseAutoTopUp.mockReturnValueOnce('disabled');
    const normalizedIds = await fetchUserIds({ autoTopUp: 'enabled' });
    expect([...normalizedIds].sort()).toContain(opposite.id);
    expect(normalizedIds.has(matching.id)).toBe(false);
    expect(parseAutoTopUp).toHaveBeenCalledWith('enabled');
  });

  it('skips enrichment queries when the page has no users', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    await insertTestUser({ google_user_email: 'not-blocked@example.com' });

    const original = pool.query.bind(pool);
    const callOriginal = original as unknown as (...queryArgs: unknown[]) => unknown;
    const queries: string[] = [];
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      const [config] = args;
      queries.push(
        typeof config === 'string'
          ? config
          : String((config as { text?: unknown } | undefined)?.text ?? '')
      );
      return callOriginal(...args);
    }) as unknown as typeof pool.query);

    try {
      const response = await GET(
        new NextRequest('https://example.test/admin/api/users?blockedStatus=blocked&limit=100')
      );
      const body = (await response.json()) as UsersApiResponse;

      expect(response.status).toBe(200);
      expect(body.users).toEqual([]);
      expect(body.pagination).toEqual({ page: 1, limit: 100, total: 0, totalPages: 0 });
      expect(
        queries.filter(text =>
          /payment_methods|user_admin_notes|credit_transactions|blacklisted_domains/i.test(text)
        )
      ).toEqual([]);
      expect(queries.filter(text => /from\s+"?kilocode_users"?/i.test(text))).toHaveLength(2);
    } finally {
      querySpy.mockRestore();
    }
  });
});
