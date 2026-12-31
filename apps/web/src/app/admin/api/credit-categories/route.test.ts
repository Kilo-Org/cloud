import { NextRequest, NextResponse } from 'next/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions } from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as CreditCategoryStatsModule from '@/lib/admin/credit-category-stats';
import {
  getCachedCreditCategoryStats,
  invalidateCreditCategoryStatsCache,
} from '@/lib/admin/credit-category-stats';
import type * as PromoCreditCategoriesModule from '@kilocode/web-shared/lib/promoCreditCategories';
import { getPromoCreditCategories } from '@kilocode/web-shared/lib/promoCreditCategories';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));
jest.mock('@/lib/admin/credit-category-stats', () => {
  const actual = jest.requireActual<typeof CreditCategoryStatsModule>(
    '@/lib/admin/credit-category-stats'
  );
  return { ...actual, getCachedCreditCategoryStats: jest.fn(actual.getCachedCreditCategoryStats) };
});
jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => {
  const actual = jest.requireActual<typeof PromoCreditCategoriesModule>(
    '@kilocode/web-shared/lib/promoCreditCategories'
  );
  return { ...actual, getPromoCreditCategories: jest.fn(actual.getPromoCreditCategories) };
});

const actualCreditCategoryStats = jest.requireActual<typeof CreditCategoryStatsModule>(
  '@/lib/admin/credit-category-stats'
);
const actualPromoCreditCategories = jest.requireActual<typeof PromoCreditCategoriesModule>(
  '@kilocode/web-shared/lib/promoCreditCategories'
);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetCachedCreditCategoryStats = jest.mocked(getCachedCreditCategoryStats);
const mockedGetPromoCreditCategories = jest.mocked(getPromoCreditCategories);

function createRequest(search = '') {
  return new NextRequest(`https://example.test/admin/api/credit-categories${search}`);
}

describe('GET /admin/api/credit-categories', () => {
  beforeEach(() => {
    invalidateCreditCategoryStatsCache();
    mockedGetCachedCreditCategoryStats
      .mockReset()
      .mockImplementation(actualCreditCategoryStats.getCachedCreditCategoryStats);
    mockedGetPromoCreditCategories
      .mockReset()
      .mockImplementation(actualPromoCreditCategories.getPromoCreditCategories);
    mockedGetUserFromAuth.mockResolvedValue({
      user: defineTestUser({ is_admin: true }),
      authFailedResponse: null,
    });
  });

  it('returns credit category stats for a current admin', async () => {
    const user = await insertTestUser();
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      credit_category: null,
      amount_microdollars: 1_000_000,
      is_free: false,
    });

    const response = await GET(createRequest());
    expect(response.status).toBe(200);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({ adminOnly: true });
    const body = await response.json();
    expect(body).toHaveProperty('creditCategories');
    expect(Array.isArray(body.creditCategories)).toBe(true);
  });

  it('starts the promo metadata lookup while credit category stats are still pending', async () => {
    let resolveStats!: (stats: Awaited<ReturnType<typeof getCachedCreditCategoryStats>>) => void;
    const pendingStats = new Promise<Awaited<ReturnType<typeof getCachedCreditCategoryStats>>>(
      resolve => {
        resolveStats = resolve;
      }
    );
    mockedGetCachedCreditCategoryStats.mockReturnValueOnce(pendingStats);

    const responsePromise = GET(createRequest());
    await new Promise(resolve => setImmediate(resolve));

    expect(mockedGetCachedCreditCategoryStats).toHaveBeenCalledWith(null);
    expect(mockedGetPromoCreditCategories).toHaveBeenCalledTimes(1);

    resolveStats([]);
    const response = await responsePromise;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      creditCategories: expect.any(Array),
    });
  });

  it('rejects the request before touching the database when authorization fails', async () => {
    const user = await insertTestUser();
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      credit_category: null,
      amount_microdollars: 1_000_000,
      is_free: false,
    });

    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false as const, error: 'Unauthorized' },
        { status: 401 }
      ),
    });

    const selectSpy = jest.spyOn(db, 'select');
    try {
      const response = await GET(createRequest());
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ success: false, error: 'Unauthorized' });
      // The route must return the auth-failure response before ever querying
      // credit_transactions/kilocode_users — not just produce a matching body.
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('serves repeated requests from cache until explicitly invalidated', async () => {
    const user = await insertTestUser();
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      credit_category: null,
      amount_microdollars: 1_000_000,
      is_free: false,
    });

    const selectSpy = jest.spyOn(db, 'select');
    try {
      const firstResponse = await GET(createRequest());
      const secondResponse = await GET(createRequest());
      expect(selectSpy).toHaveBeenCalledTimes(1);

      const firstBody = await firstResponse.json();
      const secondBody = await secondResponse.json();
      expect(secondBody).toEqual(firstBody);
      expect(secondBody.creditCategories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            credit_category: '<null:paid>',
            adminUI_label: 'Paid Credits',
            description: 'Credits purchased by users',
          }),
        ])
      );

      invalidateCreditCategoryStatsCache();
      await GET(createRequest());
      expect(selectSpy).toHaveBeenCalledTimes(2);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('serves a keyed detail request from a warm all-categories cache without another query', async () => {
    const user = await insertTestUser();
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      credit_category: null,
      amount_microdollars: 1_000_000,
      is_free: false,
    });

    const selectSpy = jest.spyOn(db, 'select');
    try {
      const allResponse = await GET(createRequest());
      expect(allResponse.status).toBe(200);
      expect(selectSpy).toHaveBeenCalledTimes(1);

      const detailResponse = await GET(createRequest('?key=%3Cnull%3Apaid%3E'));
      expect(detailResponse.status).toBe(200);
      expect(selectSpy).toHaveBeenCalledTimes(1);
      const detailBody = await detailResponse.json();
      expect(detailBody.creditCategories).toEqual([
        expect.objectContaining({
          credit_category: '<null:paid>',
          adminUI_label: 'Paid Credits',
          description: 'Credits purchased by users',
        }),
      ]);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('does not share a cache entry between ?key=* and the all-categories request', async () => {
    const user = await insertTestUser();
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      credit_category: null,
      amount_microdollars: 1_000_000,
      is_free: false,
    });

    // Cold cache: a ?key=* request must not poison the all-categories entry.
    const filteredFirst = await GET(createRequest('?key=*'));
    expect(filteredFirst.status).toBe(200);
    const filteredFirstBody = await filteredFirst.json();
    expect(filteredFirstBody.creditCategories).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ credit_category: '<null:paid>' })])
    );

    const allResponse = await GET(createRequest());
    expect(allResponse.status).toBe(200);
    const allBody = await allResponse.json();
    expect(allBody.creditCategories).toEqual(
      expect.arrayContaining([expect.objectContaining({ credit_category: '<null:paid>' })])
    );

    // Warm cache: a ?key=* request must not reuse the all-categories entry.
    const filteredWarm = await GET(createRequest('?key=*'));
    expect(filteredWarm.status).toBe(200);
    const filteredWarmBody = await filteredWarm.json();
    expect(filteredWarmBody.creditCategories).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ credit_category: '<null:paid>' })])
    );
  });
});
