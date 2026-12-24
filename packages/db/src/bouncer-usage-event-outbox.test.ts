import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';

import { createDrizzleClient } from './client';
import { computeDatabaseUrl } from './database-url';
import { enqueueBouncerUsageEvents } from './bouncer-usage-event-outbox';
import { bouncer_usage_event_outbox } from './schema';

const outboxTestDb = createDrizzleClient({
  connectionString: computeDatabaseUrl(),
  poolConfig: { application_name: 'db-bouncer-usage-outbox-test', max: 1 },
});

afterAll(async () => {
  await outboxTestDb.pool.end();
});

const kiloUserId = `test-bouncer-usage-batch-${crypto.randomUUID()}`;
const firstRequestId = '00000000-0000-4000-8000-000000000021';
const secondRequestId = '00000000-0000-4000-8000-000000000022';
const thirdRequestId = '00000000-0000-4000-8000-000000000023';

afterEach(async () => {
  await outboxTestDb.db
    .delete(bouncer_usage_event_outbox)
    .where(eq(bouncer_usage_event_outbox.user_id, kiloUserId));
});

describe('enqueueBouncerUsageEvents', () => {
  it('enqueues multiple events idempotently, deduplicating within and across batches', async () => {
    const firstPayload = {
      requestId: firstRequestId,
      accountId: `user:${kiloUserId}`,
      costMicrodollars: 100,
    };
    const secondPayload = {
      requestId: secondRequestId,
      accountId: `user:${kiloUserId}`,
      costMicrodollars: 200,
    };

    await enqueueBouncerUsageEvents(outboxTestDb.db, [
      { requestId: firstRequestId, userId: kiloUserId, payload: firstPayload },
      { requestId: secondRequestId, userId: kiloUserId, payload: secondPayload },
      { requestId: firstRequestId, userId: kiloUserId, payload: firstPayload },
    ]);

    const initial = await outboxTestDb.db
      .select()
      .from(bouncer_usage_event_outbox)
      .where(eq(bouncer_usage_event_outbox.user_id, kiloUserId));
    expect(initial.map(row => row.request_id).sort()).toEqual(
      [firstRequestId, secondRequestId].sort()
    );

    await enqueueBouncerUsageEvents(outboxTestDb.db, [
      {
        requestId: secondRequestId,
        userId: kiloUserId,
        payload: { ...secondPayload, costMicrodollars: 999 },
      },
      {
        requestId: thirdRequestId,
        userId: kiloUserId,
        payload: { ...secondPayload, requestId: thirdRequestId },
      },
    ]);

    const stored = await outboxTestDb.db
      .select()
      .from(bouncer_usage_event_outbox)
      .where(eq(bouncer_usage_event_outbox.user_id, kiloUserId));
    expect(stored.map(row => row.request_id).sort()).toEqual(
      [firstRequestId, secondRequestId, thirdRequestId].sort()
    );
    expect(stored.find(row => row.request_id === secondRequestId)?.payload).toEqual(secondPayload);
  });
});
