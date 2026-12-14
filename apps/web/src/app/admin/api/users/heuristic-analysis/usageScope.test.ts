import { NextRequest } from 'next/server';
import { microdollar_usage } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { GET as grouped } from './grouped/route';
import { GET as raw } from './raw/route';
import type { GroupedDataResponse, PaginatedRawDataResponse } from './types';

jest.mock('@kilocode/web-shared/lib/user/server');

describe('admin user usage scope', () => {
  beforeEach(async () => {
    const admin = await insertTestUser({ is_admin: true });
    jest.mocked(getUserFromAuth).mockResolvedValue({ user: admin, authFailedResponse: null });
  });

  it('keeps grouped totals and raw rows scoped to the same user and payer', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const first = await createTestOrganization('First', user.id, 0);
    const second = await createTestOrganization('Second', user.id, 0);
    const hour = '2026-11-01T12:00:00Z';
    const row = {
      kilo_user_id: user.id,
      created_at: hour,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    };
    await db.insert(microdollar_usage).values([
      { ...row, organization_id: null, cost: 1_000_000 },
      { ...row, organization_id: first.id, cost: 2_000_000 },
      { ...row, organization_id: second.id, cost: 4_000_000 },
      { ...row, kilo_user_id: other.id, organization_id: first.id, cost: 8_000_000 },
    ]);
    await rebuildUsageHourlyHour(hour, { db });
    await recordUsageHours('2026-11-01T11:00:00Z', '2026-11-01T14:00:00Z');
    clearUsageCoverageCacheForTest();

    for (const [scope, costs, total] of [
      ['all', [1, 2, 4], 7],
      ['personal', [1], 1],
      [first.id, [2], 2],
      [second.id, [4], 4],
    ] as const) {
      const params = new URLSearchParams({ userId: user.id, since: 'all', scope });
      const summary = await grouped(
        new NextRequest(`http://localhost/grouped?${params}&groupBy=month`)
      );
      const details = await raw(new NextRequest(`http://localhost/raw?${params}`));
      const totals = (await summary.json()) as GroupedDataResponse;
      const rows = (await details.json()) as PaginatedRawDataResponse;
      expect(totals.data).toEqual([
        expect.objectContaining({ count: costs.length, costDollars: total }),
      ]);
      expect(rows.data.map(entry => entry.cost / 1_000_000).sort((a, b) => a - b)).toEqual(costs);
    }
  });

  it('rejects an invalid scope instead of returning all usage', async () => {
    const url = 'http://localhost/usage?userId=test&groupBy=day&scope=invalid';
    expect((await grouped(new NextRequest(url))).status).toBe(400);
    expect((await raw(new NextRequest(url))).status).toBe(400);
  });
});
