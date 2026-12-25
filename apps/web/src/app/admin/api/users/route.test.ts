import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { cleanupDbForTest, db, pool, readDb } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { blacklisted_domains, user_admin_notes } from '@kilocode/db/schema';
import type { UsersApiResponse } from '@/types/admin';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  const tables = ['kilocode_users', 'user_admin_notes', 'payment_methods'] as const;
  const query: Record<string, Record<string, (...args: unknown[]) => unknown>> = {};
  const actualQuery = actual.readDb.query as unknown as Record<
    string,
    Record<string, unknown> | undefined
  >;
  for (const table of tables) {
    const tableQuery = actualQuery[table];
    if (!tableQuery) continue;
    const methods: Record<string, (...args: unknown[]) => unknown> = {};
    for (const method of ['findMany', 'findFirst']) {
      const fn = tableQuery[method];
      if (typeof fn === 'function') {
        methods[method] = (fn as (...args: unknown[]) => unknown).bind(tableQuery);
      }
    }
    query[table] = methods;
  }
  const readDb = new Proxy(
    {
      query,
      select: actual.readDb.select.bind(actual.readDb),
      execute: actual.readDb.execute.bind(actual.readDb),
    },
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        const value: unknown = Reflect.get(actual.readDb, prop, actual.readDb);
        return typeof value === 'function' ? value.bind(actual.readDb) : value;
      },
    }
  );
  return { ...actual, readDb };
});

jest.mock('@kilocode/web-shared/lib/user/server');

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

  it('reads every query from readDb and never touches the primary db', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    await insertTestUser({ google_user_email: 'target@example.com' });

    const readSelectSpy = jest.spyOn(readDb, 'select');
    const readUsersFindManySpy = jest.spyOn(readDb.query.kilocode_users, 'findMany');
    const readNotesFindManySpy = jest.spyOn(readDb.query.user_admin_notes, 'findMany');
    const readPaymentsFindManySpy = jest.spyOn(readDb.query.payment_methods, 'findMany');
    const primarySelectSpy = jest.spyOn(db, 'select');
    const primaryExecuteSpy = jest.spyOn(db, 'execute');
    const primaryUsersFindManySpy = jest.spyOn(db.query.kilocode_users, 'findMany');
    const primaryNotesFindManySpy = jest.spyOn(db.query.user_admin_notes, 'findMany');
    const primaryPaymentsFindManySpy = jest.spyOn(db.query.payment_methods, 'findMany');

    try {
      const response = await GET(
        new NextRequest('https://example.test/admin/api/users?limit=100&search=example')
      );
      const body = (await response.json()) as UsersApiResponse;

      expect(response.status).toBe(200);
      expect(body.users.map(user => user.google_user_email)).toContain('target@example.com');
      expect(readSelectSpy).toHaveBeenCalledTimes(4);
      expect(readUsersFindManySpy).toHaveBeenCalledTimes(1);
      expect(readNotesFindManySpy).toHaveBeenCalledTimes(1);
      expect(readPaymentsFindManySpy).toHaveBeenCalledTimes(1);
      expect(primarySelectSpy).not.toHaveBeenCalled();
      expect(primaryExecuteSpy).not.toHaveBeenCalled();
      expect(primaryUsersFindManySpy).not.toHaveBeenCalled();
      expect(primaryNotesFindManySpy).not.toHaveBeenCalled();
      expect(primaryPaymentsFindManySpy).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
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
