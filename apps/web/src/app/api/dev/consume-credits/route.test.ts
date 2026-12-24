import { afterEach, describe, expect, it } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { version } from 'uuid';
import { kilocode_users, microdollar_usage, microdollar_usage_v2 } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as DevAuthModule from '../auth';
import { authorizeDevFixture } from '../auth';
import { POST } from './route';

jest.mock('../auth', () => ({
  ...jest.requireActual<typeof DevAuthModule>('../auth'),
  authorizeDevFixture: jest.fn(),
}));

describe('POST /api/dev/consume-credits', () => {
  afterEach(async () => {
    await cleanupDbForTest();
  });

  it('stores the legacy and v2 usage rows under one UUIDv7 id', async () => {
    const user = await insertTestUser({ microdollars_used: 0 });
    jest.mocked(authorizeDevFixture).mockResolvedValue(user);

    const response = await POST(
      new NextRequest('http://localhost:3000/api/dev/consume-credits', {
        method: 'POST',
        body: JSON.stringify({ dollarAmount: 1.5 }),
      })
    );

    expect(response.status).toBe(200);
    const rows = await db
      .select({
        id: microdollar_usage.id,
        cost: microdollar_usage.cost,
        mirroredId: microdollar_usage_v2.id,
        mirroredCost: microdollar_usage_v2.cost,
      })
      .from(microdollar_usage)
      .leftJoin(
        microdollar_usage_v2,
        and(
          eq(microdollar_usage_v2.id, microdollar_usage.id),
          eq(microdollar_usage_v2.created_at, microdollar_usage.created_at)
        )
      )
      .where(eq(microdollar_usage.kilo_user_id, user.id));
    expect(rows).toEqual([
      { id: expect.any(String), cost: 1_500_000, mirroredId: rows[0]?.id, mirroredCost: 1_500_000 },
    ]);
    expect(version(rows[0]?.id ?? '')).toBe(7);

    const [updated] = await db
      .select({ microdollarsUsed: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(updated?.microdollarsUsed).toBe(1_500_000);
  });
});
