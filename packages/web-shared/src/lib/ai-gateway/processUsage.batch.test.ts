import { describe, expect, test } from '@jest/globals';
import { inArray } from 'drizzle-orm';
import {
  bouncer_usage_event_outbox,
  microdollar_usage,
  microdollar_usage_metadata,
  microdollar_usage_v2,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { defineMicrodollarUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { saveUsageRelatedDataBatchLocally, type UsageBatchWriteInput } from './processUsage';

describe('saveUsageRelatedDataBatchLocally', () => {
  test('writes each new record once with metadata, v2 mirror, outbox rows and one balance update', async () => {
    const user = await insertTestUser({ microdollars_used: 0 });
    const firstUsage = await defineMicrodollarUsage();
    const secondUsage = await defineMicrodollarUsage();
    const firstRequestId = '00000000-0000-4000-8000-000000000011';
    const secondRequestId = '00000000-0000-4000-8000-000000000012';

    const request = (
      usage: Awaited<ReturnType<typeof defineMicrodollarUsage>>,
      cost: number,
      requestId: string
    ): UsageBatchWriteInput => ({
      core: { ...usage.core, kilo_user_id: user.id, cost },
      metadata: { ...usage.metadata, created_at: usage.core.created_at },
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
      bouncer_usage_event: {
        request_id: requestId,
        payload: {
          requestId,
          accountId: `user:${user.id}`,
          costMicrodollars: cost,
        },
      },
    });

    const first = request(firstUsage, 700, firstRequestId);
    const second = request(secondUsage, 300, secondRequestId);
    const outcomes = await saveUsageRelatedDataBatchLocally([first, second, first]);

    expect(outcomes).toMatchObject([
      {
        usageId: first.core.id,
        newMicrodollarsUsed: 700,
        wasRedelivery: false,
        isFirstUsage: true,
      },
      {
        usageId: second.core.id,
        newMicrodollarsUsed: 1000,
        wasRedelivery: false,
        isFirstUsage: false,
      },
      {
        usageId: first.core.id,
        newMicrodollarsUsed: null,
        wasRedelivery: true,
        isFirstUsage: false,
      },
    ]);

    const usageIds = [first.core.id, second.core.id];
    expect(
      await db.select().from(microdollar_usage).where(inArray(microdollar_usage.id, usageIds))
    ).toHaveLength(2);
    expect(
      await db
        .select()
        .from(microdollar_usage_metadata)
        .where(inArray(microdollar_usage_metadata.id, usageIds))
    ).toHaveLength(2);
    expect(
      await db.select().from(microdollar_usage_v2).where(inArray(microdollar_usage_v2.id, usageIds))
    ).toHaveLength(2);
    expect(await findUserById(user.id)).toMatchObject({
      microdollars_used: 1000,
      has_usage: true,
    });
    expect(
      await db
        .select()
        .from(bouncer_usage_event_outbox)
        .where(inArray(bouncer_usage_event_outbox.request_id, [firstRequestId, secondRequestId]))
    ).toHaveLength(2);
  });
});
