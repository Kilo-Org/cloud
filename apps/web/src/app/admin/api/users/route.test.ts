import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleLib from '@kilocode/web-shared/lib/drizzle';
import { getPaymentStatusByUserIds } from '@kilocode/web-shared/lib/admin-utils-serverside';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { blacklisted_domains } from '@kilocode/db/schema';
import type { UsersApiResponse } from '@/types/admin';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<DrizzleLib>('@kilocode/web-shared/lib/drizzle');
  const createDatabaseProxy = (database: object) => {
    const tableProxies = new Map<PropertyKey, object>();
    const queryProxy = new Proxy(
      {},
      {
        get(target, prop, receiver) {
          if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
          let tableProxy = tableProxies.get(prop);
          if (!tableProxy) {
            const table = Reflect.get(database, 'query', database) as object;
            const tableValue = Reflect.get(table, prop, table) as unknown;
            if (!tableValue || typeof tableValue !== 'object') return tableValue;
            tableProxy = new Proxy(
              {},
              {
                get(tableTarget, tableProp, tableReceiver) {
                  if (Reflect.has(tableTarget, tableProp)) {
                    return Reflect.get(tableTarget, tableProp, tableReceiver);
                  }
                  const value = Reflect.get(tableValue, tableProp, tableValue) as unknown;
                  return typeof value === 'function' ? value.bind(tableValue) : value;
                },
              }
            );
            tableProxies.set(prop, tableProxy);
          }
          return tableProxy;
        },
      }
    );
    return new Proxy(
      {},
      {
        get(target, prop, receiver) {
          if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
          if (prop === 'query') return queryProxy;
          const value = Reflect.get(database, prop, database) as unknown;
          return typeof value === 'function' ? value.bind(database) : value;
        },
      }
    );
  };
  return {
    ...actual,
    db: createDatabaseProxy(actual.db),
    readDb: createDatabaseProxy(actual.readDb),
  };
});

jest.mock('@kilocode/web-shared/lib/user/server');

const EVENT_LOOP_TICK_MS = 10;

function wrapQueryBuilder<T extends object>(
  builder: T,
  onStart: () => void,
  onDone: () => void
): T {
  return new Proxy(builder, {
    get(target, prop) {
      if (prop === 'then') {
        return (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          const then = Reflect.get(target, 'then', target) as (
            onFulfilled: (value: unknown) => unknown,
            onRejected: (reason: unknown) => unknown
          ) => Promise<unknown>;
          onStart();
          return Promise.resolve(
            then.call(
              target,
              value => (onFulfilled ? onFulfilled(value) : value),
              reason => (onRejected ? onRejected(reason) : Promise.reject(reason))
            )
          ).finally(async () => {
            await new Promise(resolve => setTimeout(resolve, EVENT_LOOP_TICK_MS));
            onDone();
          });
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const result = (value as (...methodArgs: unknown[]) => unknown).apply(target, args);
          return result && typeof result === 'object' && 'then' in result
            ? wrapQueryBuilder(result, onStart, onDone)
            : result;
        };
      }
      return value;
    },
  });
}

function trackConcurrency() {
  let active = 0;
  let maxActive = 0;
  return {
    onStart: () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
    },
    onDone: () => {
      active -= 1;
    },
    maxActive: () => maxActive,
    trackPromise: <T>(start: () => Promise<T>): Promise<T> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return start().finally(async () => {
        await new Promise(resolve => setTimeout(resolve, EVENT_LOOP_TICK_MS));
        active -= 1;
      });
    },
  };
}

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

describe('GET /admin/api/users', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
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

  it('runs independent query stages concurrently and reads only from readDb', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    await insertTestUser({ google_user_email: 'target@example.com', blocked_reason: 'note' });

    const tracker = trackConcurrency();
    const originalSelect = readDb.select.bind(readDb) as unknown as (
      ...selectArgs: unknown[]
    ) => object;
    const originalSelectDistinct = readDb.selectDistinct.bind(readDb) as unknown as (
      ...selectArgs: unknown[]
    ) => object;
    jest.spyOn(readDb, 'select').mockImplementation(((...args: unknown[]) => {
      const builder = originalSelect(...args);
      return wrapQueryBuilder(builder, tracker.onStart, tracker.onDone);
    }) as unknown as typeof readDb.select);
    jest.spyOn(readDb, 'selectDistinct').mockImplementation(((...args: unknown[]) => {
      const builder = originalSelectDistinct(...args);
      return wrapQueryBuilder(builder, tracker.onStart, tracker.onDone);
    }) as unknown as typeof readDb.selectDistinct);

    const originalUsersFindMany = readDb.query.kilocode_users.findMany.bind(
      readDb.query.kilocode_users
    ) as unknown as (...args: unknown[]) => Promise<unknown>;
    jest
      .spyOn(readDb.query.kilocode_users, 'findMany')
      .mockImplementation(((...args: unknown[]) =>
        tracker.trackPromise(() =>
          originalUsersFindMany(...args)
        )) as unknown as typeof readDb.query.kilocode_users.findMany);
    const originalNotesFindMany = readDb.query.user_admin_notes.findMany.bind(
      readDb.query.user_admin_notes
    ) as unknown as (...args: unknown[]) => Promise<unknown>;
    jest
      .spyOn(readDb.query.user_admin_notes, 'findMany')
      .mockImplementation(((...args: unknown[]) =>
        tracker.trackPromise(() =>
          originalNotesFindMany(...args)
        )) as unknown as typeof readDb.query.user_admin_notes.findMany);
    const originalPaymentFindMany = readDb.query.payment_methods.findMany.bind(
      readDb.query.payment_methods
    ) as unknown as (...args: unknown[]) => Promise<unknown>;
    jest
      .spyOn(readDb.query.payment_methods, 'findMany')
      .mockImplementation(((...args: unknown[]) =>
        tracker.trackPromise(() =>
          originalPaymentFindMany(...args)
        )) as unknown as typeof readDb.query.payment_methods.findMany);

    const primarySelectSpy = jest.spyOn(db, 'select');
    const primarySelectDistinctSpy = jest.spyOn(db, 'selectDistinct');
    const primaryUsersFindManySpy = jest.spyOn(db.query.kilocode_users, 'findMany');
    const primaryNotesFindManySpy = jest.spyOn(db.query.user_admin_notes, 'findMany');
    const primaryPaymentFindManySpy = jest.spyOn(db.query.payment_methods, 'findMany');

    const response = await GET(
      new NextRequest(
        'https://example.test/admin/api/users?limit=100&search=example&notesSearch=note'
      )
    );
    const body = (await response.json()) as UsersApiResponse;

    expect(response.status).toBe(200);
    expect(body.users.length).toBeGreaterThan(0);
    expect(tracker.maxActive()).toBeGreaterThanOrEqual(4);
    expect(primarySelectSpy).not.toHaveBeenCalled();
    expect(primarySelectDistinctSpy).not.toHaveBeenCalled();
    expect(primaryUsersFindManySpy).not.toHaveBeenCalled();
    expect(primaryNotesFindManySpy).not.toHaveBeenCalled();
    expect(primaryPaymentFindManySpy).not.toHaveBeenCalled();
  });

  it('skips enrichment queries when the page has no users', async () => {
    const admin = await insertTestUser({
      google_user_email: 'admin@admin.example',
      is_admin: true,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const usersFindManySpy = jest.spyOn(readDb.query.kilocode_users, 'findMany');
    const notesFindManySpy = jest.spyOn(readDb.query.user_admin_notes, 'findMany');
    const paymentFindManySpy = jest.spyOn(readDb.query.payment_methods, 'findMany');
    const selectSpy = jest.spyOn(readDb, 'select');

    const response = await GET(
      new NextRequest('https://example.test/admin/api/users?search=no-such-user-xyz')
    );
    const body = (await response.json()) as UsersApiResponse;

    expect(response.status).toBe(200);
    expect(body.users).toEqual([]);
    expect(body.pagination).toMatchObject({ total: 0, totalPages: 0 });
    expect(usersFindManySpy).toHaveBeenCalledTimes(1);
    expect(selectSpy).toHaveBeenCalledTimes(2);
    expect(notesFindManySpy).not.toHaveBeenCalled();
    expect(paymentFindManySpy).not.toHaveBeenCalled();
  });

  it('returns no payment statuses without querying for an empty user list', async () => {
    const paymentFindManySpy = jest.spyOn(db.query.payment_methods, 'findMany');

    await expect(getPaymentStatusByUserIds([])).resolves.toEqual({});
    expect(paymentFindManySpy).not.toHaveBeenCalled();
  });
});
