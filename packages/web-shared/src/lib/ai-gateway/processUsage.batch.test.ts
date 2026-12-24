import { describe, expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { defineMicrodollarUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { insertUsageRecordBatch } from './processUsage';

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

describe('insertUsageRecordBatch', () => {
  test('isolates organization rows from personal balances and reports first personal usage once', async () => {
    const user = await insertTestUser({
      microdollars_used: 0,
      has_usage: false,
      auto_top_up_enabled: true,
    });
    const organization = await createTestOrganization(`usage-batch-${user.id}`, user.id, 10_000);
    const fixture = await defineMicrodollarUsage();

    const makeItem = (id: string, overrides: { organization_id: string | null; cost: number }) => ({
      core: {
        ...fixture.core,
        ...overrides,
        id,
        kilo_user_id: user.id,
      },
      metadata: { ...fixture.metadata, id },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    });

    const items = [
      makeItem('00000000-0000-4000-8000-000000000001', {
        organization_id: organization.id,
        cost: 200,
      }),
      makeItem('00000000-0000-4000-8000-000000000002', {
        organization_id: null,
        cost: 100,
      }),
      makeItem('00000000-0000-4000-8000-000000000003', {
        organization_id: null,
        cost: 50,
      }),
    ];

    const results = await insertUsageRecordBatch(items);

    expect(
      results.map(result => ({
        usageId: result?.usageId,
        wasRedelivery: result?.wasRedelivery,
        isFirstUsage: result?.isFirstUsage,
        newMicrodollarsUsed: result?.newMicrodollarsUsed,
      }))
    ).toEqual([
      {
        usageId: '00000000-0000-4000-8000-000000000001',
        wasRedelivery: false,
        isFirstUsage: false,
        newMicrodollarsUsed: null,
      },
      {
        usageId: '00000000-0000-4000-8000-000000000002',
        wasRedelivery: false,
        isFirstUsage: true,
        newMicrodollarsUsed: 150,
      },
      {
        usageId: '00000000-0000-4000-8000-000000000003',
        wasRedelivery: false,
        isFirstUsage: false,
        newMicrodollarsUsed: 150,
      },
    ]);

    const [chargedUser] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(chargedUser?.microdollars_used).toBe(150);

    const redelivery = await insertUsageRecordBatch(items);
    expect(redelivery.every(result => result?.wasRedelivery)).toBe(true);
    const [afterRedelivery] = await db
      .select({ microdollars_used: kilocode_users.microdollars_used })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(afterRedelivery?.microdollars_used).toBe(150);
  });
});
