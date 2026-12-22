import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { cleanupDbForTest, db, pool, readDb } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  blacklisted_domains,
  credit_transactions,
  kilocode_users,
  referral_codes,
  user_admin_notes,
} from '@kilocode/db/schema';
import { getPaymentStatusByUserIds } from '@kilocode/web-shared/lib/admin-utils-serverside';
import type { UsersApiResponse } from '@/types/admin';
import { GET } from './route';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';

type QueryOverride = (...args: unknown[]) => unknown;

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  const primary = actual.db;
  const queryOverrides: Record<string, Record<string, QueryOverride>> = {};
  const methodOverrides: Record<string, QueryOverride> = {};
  const originalSelect = primary.select.bind(primary);

  const primaryQuery = primary.query as unknown as Record<string, Record<string, unknown>>;
  const primaryRecord = primary as unknown as Record<string, unknown>;

  const readQuery = new Proxy(
    {},
    {
      get(_target, tableProperty) {
        const table = String(tableProperty);
        return new Proxy(
          {},
          {
            get(_target, methodProperty) {
              const method = String(methodProperty);
              const override = queryOverrides[table]?.[method];
              if (override) return override;
              const tableQuery = primaryQuery[table];
              const methodValue = tableQuery?.[method];
              return typeof methodValue === 'function' ? methodValue.bind(tableQuery) : methodValue;
            },
          }
        );
      },
    }
  );

  const readDb = new Proxy(
    {},
    {
      get(_target, propertyProperty) {
        const property = String(propertyProperty);
        if (methodOverrides[property]) return methodOverrides[property];
        if (property === 'query') return readQuery;
        if (property === 'select') return originalSelect;
        const value = primaryRecord[property];
        return typeof value === 'function' ? value.bind(primary) : value;
      },
    }
  );

  return { ...actual, readDb, __readDbTest: { queryOverrides, methodOverrides } };
});

jest.mock('@kilocode/web-shared/lib/user/server');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const readDbTest = (
  jest.requireMock('@kilocode/web-shared/lib/drizzle') as {
    __readDbTest: {
      queryOverrides: Record<string, Record<string, QueryOverride>>;
      methodOverrides: Record<string, QueryOverride>;
    };
  }
).__readDbTest;

function clearReadDbTestOverrides() {
  for (const key of Object.keys(readDbTest.queryOverrides)) {
    delete readDbTest.queryOverrides[key];
  }
  for (const key of Object.keys(readDbTest.methodOverrides)) {
    delete readDbTest.methodOverrides[key];
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => {
        timeoutId = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function selectBuilder(
  resolveForTable: (table: unknown, whereArg?: unknown) => unknown
): (fields: unknown) => unknown {
  return () => ({
    from(table: unknown) {
      return {
        where(whereArg?: unknown) {
          const result = Promise.resolve(resolveForTable(table, whereArg));
          return Object.assign(result, { limit: () => result });
        },
      };
    },
  });
}

describe('GET /admin/api/users', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    clearReadDbTestOverrides();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearReadDbTestOverrides();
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

  it('runs page/count and enrichment reads concurrently on readDb', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    const first = await insertTestUser({ google_user_email: 'first@example.com' });
    const second = await insertTestUser({ google_user_email: 'second@example.com' });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const pageStarted = deferred<void>();
    const countStarted = deferred<void>();
    const paymentStarted = deferred<void>();
    const notesStarted = deferred<void>();
    const creditsStarted = deferred<void>();
    const domainsStarted = deferred<void>();

    const pageResult = deferred<(typeof admin)[]>();
    const countResult = deferred<{ count: number }[]>();
    const paymentResult = deferred<never[]>();
    const notesResult = deferred<never[]>();
    const creditsResult = deferred<never[]>();
    const domainsResult = deferred<never[]>();

    readDbTest.queryOverrides.kilocode_users = {
      findMany: () => {
        pageStarted.resolve();
        return pageResult.promise;
      },
    };
    readDbTest.queryOverrides.payment_methods = {
      findMany: () => {
        paymentStarted.resolve();
        return paymentResult.promise;
      },
    };
    readDbTest.queryOverrides.user_admin_notes = {
      findMany: () => {
        notesStarted.resolve();
        return notesResult.promise;
      },
    };
    readDbTest.methodOverrides.select = selectBuilder(table => {
      if (table === kilocode_users) {
        countStarted.resolve();
        return countResult.promise;
      }
      if (table === credit_transactions) {
        creditsStarted.resolve();
        return creditsResult.promise;
      }
      if (table === blacklisted_domains) {
        domainsStarted.resolve();
        return domainsResult.promise;
      }
      throw new Error('Unexpected select table');
    });

    const responsePromise = GET(new NextRequest('https://example.test/admin/api/users?limit=100'));
    try {
      const firstWave = await settlesWithin(
        Promise.all([pageStarted.promise, countStarted.promise]),
        500
      );
      expect(firstWave).toBe(true);

      pageResult.resolve([admin, first, second]);
      countResult.resolve([{ count: 3 }]);

      const enrichmentWave = await settlesWithin(
        Promise.all([
          paymentStarted.promise,
          notesStarted.promise,
          creditsStarted.promise,
          domainsStarted.promise,
        ]),
        500
      );
      expect(enrichmentWave).toBe(true);

      paymentResult.resolve([]);
      notesResult.resolve([]);
      creditsResult.resolve([]);
      domainsResult.resolve([]);

      const response = await responsePromise;
      const body = (await response.json()) as UsersApiResponse;
      expect(response.status).toBe(200);
      expect(body.users.map(user => user.id)).toEqual([admin.id, first.id, second.id]);
      expect(body.pagination).toEqual({ page: 1, limit: 100, total: 3, totalPages: 1 });
    } finally {
      pageResult.resolve([admin, first, second]);
      countResult.resolve([{ count: 3 }]);
      paymentResult.resolve([]);
      notesResult.resolve([]);
      creditsResult.resolve([]);
      domainsResult.resolve([]);
      await responsePromise.catch(() => undefined);
    }
  });

  it('skips enrichment queries when the page has no users', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const pageQuery = jest.fn().mockResolvedValue([]);
    const paymentQuery = jest.fn();
    const notesQuery = jest.fn();
    const queriedTables: unknown[] = [];
    const select = jest.fn(
      selectBuilder(table => {
        queriedTables.push(table);
        if (table === referral_codes) return [];
        if (table === kilocode_users) return [{ count: 0 }];
        throw new Error('Enrichment select must not run for an empty page');
      })
    );
    readDbTest.queryOverrides.kilocode_users = { findMany: pageQuery };
    readDbTest.queryOverrides.payment_methods = { findMany: paymentQuery };
    readDbTest.queryOverrides.user_admin_notes = { findMany: notesQuery };
    readDbTest.methodOverrides.select = select;

    const response = await GET(
      new NextRequest('https://example.test/admin/api/users?search=no-such-user')
    );
    const body = (await response.json()) as UsersApiResponse;

    expect(response.status).toBe(200);
    expect(body.users).toEqual([]);
    expect(body.pagination).toEqual({ page: 1, limit: 25, total: 0, totalPages: 0 });
    expect(pageQuery).toHaveBeenCalledTimes(1);
    expect(queriedTables).toEqual([referral_codes, kilocode_users]);
    expect(paymentQuery).not.toHaveBeenCalled();
    expect(notesQuery).not.toHaveBeenCalled();
  });

  it('returns no payment methods for an empty user list without querying the database', async () => {
    const findMany = jest
      .spyOn(db.query.payment_methods, 'findMany')
      .mockRejectedValue(new Error('payment method query must not run for empty user ids'));

    await expect(getPaymentStatusByUserIds([], readDb)).resolves.toEqual({});
    await expect(getPaymentStatusByUserIds([])).resolves.toEqual({});
    expect(findMany).not.toHaveBeenCalled();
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
});
