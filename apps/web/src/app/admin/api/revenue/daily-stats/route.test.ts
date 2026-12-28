import { NextRequest } from 'next/server';
import { cleanupDbForTest, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { invalidateRevenueKpiCache } from '@/lib/revenueKpi';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function request(query: string): NextRequest {
  return new NextRequest(`${APP_URL}/admin/api/revenue/daily-stats?${query}`);
}

describe('GET /admin/api/revenue/daily-stats', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    invalidateRevenueKpiCache();
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: defineTestUser({ is_admin: true }),
      authFailedResponse: null,
    });
  });

  afterEach(() => {
    invalidateRevenueKpiCache();
    jest.restoreAllMocks();
  });

  it.each([
    ['an invalid calendar date', 'startDate=2026-02-30&endDate=2026-03-01'],
    ['year zero', 'startDate=0000-01-01&endDate=0000-01-01'],
    ['a malformed date', 'startDate=2026/02/01&endDate=2026-03-01'],
    ['a reversed range', 'startDate=2026-03-02&endDate=2026-03-01'],
    ['a range over 366 days', 'startDate=2025-01-01&endDate=2026-01-02'],
  ])('rejects %s without querying the database', async (_label, query) => {
    const executeSpy = jest.spyOn(readDb, 'execute');

    const response = await GET(request(query));

    expect(response.status).toBe(400);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('admits a full leap year', async () => {
    const response = await GET(request('startDate=2024-01-01&endDate=2024-12-31'));

    expect(response.status).toBe(200);
  });

  it('serves repeated identical requests from the bounded cache', async () => {
    const executeSpy = jest.spyOn(readDb, 'execute');
    const url = request('startDate=2025-05-01&endDate=2025-05-01');

    const first = await GET(url);
    const second = await GET(request('startDate=2025-05-01&endDate=2025-05-01'));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstBody = await first.json();
    const secondBody = await second.json();
    expect(secondBody).toEqual(firstBody);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });
});
