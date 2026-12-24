import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, test } from '@jest/globals';
import { alias } from 'drizzle-orm/pg-core';
import { eq, inArray, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';

import { POST } from './route';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { deliverUsageEventWireBody } from '@kilocode/web-shared/lib/bouncer/client';
import { dispatchQueuedBouncerUsageEvents } from '@kilocode/web-shared/lib/bouncer/dispatch-usage-event-outbox';
import { defineMicrodollarUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  bouncer_usage_event_outbox,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  microdollar_usage_v2,
  routing_model,
  routing_variant,
  routing_table_version,
} from '@kilocode/db/schema';
import {
  UsageRecordRequestSchema,
  toUsageRecordBatchWireBody,
  toUsageRecordWireBody,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';

jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/client'),
  deliverUsageEventWireBody: jest.fn(),
}));

const internalApiSecret = getEnvVariable('INTERNAL_API_SECRET');

const deliver = jest.mocked(deliverUsageEventWireBody);

async function fixture(): Promise<UsageRecordRequest> {
  const user = await insertTestUser({ microdollars_used: 0 });
  const usage = await defineMicrodollarUsage();
  const requestId = randomUUID();
  return UsageRecordRequestSchema.parse({
    ...usage,
    core: { ...usage.core, kilo_user_id: user.id, cost: 700 },
    metadata: { ...usage.metadata, created_at: usage.core.created_at },
    prior_microdollar_usage: 0,
    posthog_distinct_id: null,
    bouncer_usage_event: {
      request_id: requestId,
      payload: { requestId, accountId: `user:${user.id}`, costMicrodollars: 700 },
    },
  });
}

async function write(payload: UsageRecordRequest) {
  const response = await POST(
    new NextRequest('http://localhost/api/internal/usage/record', {
      method: 'POST',
      headers: { 'x-internal-api-key': internalApiSecret },
      body: JSON.stringify(payload),
    })
  );
  expect(response.status).toBe(200);
  return response.json();
}

async function outboxRow(payload: UsageRecordRequest) {
  const [row] = await db
    .select()
    .from(bouncer_usage_event_outbox)
    .where(
      eq(bouncer_usage_event_outbox.request_id, payload.bouncer_usage_event?.request_id ?? '')
    );
  return row;
}

async function expectOneCharge(payload: UsageRecordRequest) {
  expect(
    await db.select().from(microdollar_usage).where(eq(microdollar_usage.id, payload.core.id))
  ).toHaveLength(1);
  expect(
    await db
      .select()
      .from(microdollar_usage_metadata)
      .where(eq(microdollar_usage_metadata.id, payload.core.id))
  ).toHaveLength(1);
  const [user] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, payload.core.kilo_user_id));
  expect(user?.microdollars_used).toBe(700);
}

beforeEach(async () => {
  deliver.mockReset();
  deliver.mockResolvedValue({ delivered: true, status: 204 });
  await db.delete(bouncer_usage_event_outbox).where(sql`true`);
});
afterEach(() => {
  jest.restoreAllMocks();
});

test('queue writer resolves opaque routing keys and bills replay once with independent nulls', async () => {
  for (const values of [
    {
      picked_model: 'queue/Case Model',
      fresh_pick_model: 'queue/Case Model',
      picked_variant: 'queue/variant',
      fresh_pick_variant: 'queue/variant',
      routing_table_version: 'queue/version',
    },
    {
      picked_model: null,
      fresh_pick_model: 'queue/model-only',
      picked_variant: 'queue/variant-only',
      fresh_pick_variant: null,
      routing_table_version: null,
    },
  ]) {
    const payload = await fixture();
    Object.assign(payload.metadata, values);
    for (const status of ['recorded', 'duplicate']) {
      const response = await POST(
        new NextRequest('http://localhost/api/internal/usage/record', {
          method: 'POST',
          headers: { 'x-internal-api-key': internalApiSecret, 'x-usage-write-source': 'queue' },
          body: JSON.stringify(toUsageRecordWireBody(payload)),
        })
      );
      expect(response.status).toBe(200);
      expect((await response.json()).status).toBe(status);
    }
    await expectOneCharge(payload);
    const pm = alias(routing_model, 'queue_picked_model');
    const fm = alias(routing_model, 'queue_fresh_model');
    const pv = alias(routing_variant, 'queue_picked_variant');
    const fv = alias(routing_variant, 'queue_fresh_variant');
    const [stored] = await db
      .select({
        picked_model: pm.routing_model,
        fresh_pick_model: fm.routing_model,
        picked_variant: pv.routing_variant,
        fresh_pick_variant: fv.routing_variant,
        routing_table_version: routing_table_version.routing_table_version,
      })
      .from(microdollar_usage_metadata)
      .leftJoin(pm, eq(pm.routing_model_id, microdollar_usage_metadata.picked_model_id))
      .leftJoin(fm, eq(fm.routing_model_id, microdollar_usage_metadata.fresh_pick_model_id))
      .leftJoin(pv, eq(pv.routing_variant_id, microdollar_usage_metadata.picked_variant_id))
      .leftJoin(fv, eq(fv.routing_variant_id, microdollar_usage_metadata.fresh_pick_variant_id))
      .leftJoin(
        routing_table_version,
        eq(
          routing_table_version.routing_table_version_id,
          microdollar_usage_metadata.routing_table_version_id
        )
      )
      .where(eq(microdollar_usage_metadata.id, payload.core.id));
    expect(stored).toEqual(values);
  }
});

describe('usage writer post-commit Bouncer delivery', () => {
  test('the writer commits the outbox row and leaves delivery to the drainer without a request lifetime', async () => {
    const payload = await fixture();
    deliver.mockImplementation(async body => {
      // These independent pool queries cannot see an uncommitted usage transaction.
      await expectOneCharge(payload);
      expect((await outboxRow(payload))?.status).toBe('sending');
      expect(body).toEqual(payload.bouncer_usage_event?.payload);
      return { delivered: true, status: 204 };
    });

    expect(await write(payload)).toMatchObject({
      status: 'recorded',
      result: { usageId: payload.core.id, newMicrodollarsUsed: 700 },
    });
    expect(deliver).not.toHaveBeenCalled();
    expect(await outboxRow(payload)).toMatchObject({ status: 'pending' });

    const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10 });
    expect(summary.delivered).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await outboxRow(payload))?.status).toBe('delivered');

    expect(await write(payload)).toMatchObject({ status: 'duplicate' });
    expect(deliver).toHaveBeenCalledTimes(1);
    await expectOneCharge(payload);
  });

  test('Bouncer unavailability keeps the write successful and leaves retry to the drainer', async () => {
    const payload = await fixture();
    deliver.mockResolvedValueOnce({
      delivered: false,
      permanent: false,
      status: 503,
      error: 'http_503',
    });

    expect(await write(payload)).toMatchObject({ status: 'recorded' });
    expect(await outboxRow(payload)).toMatchObject({ status: 'pending', attempts: 0 });
    await expectOneCharge(payload);

    expect(await write(payload)).toMatchObject({ status: 'duplicate' });
    expect(deliver).not.toHaveBeenCalled();
    expect(await outboxRow(payload)).toMatchObject({ status: 'pending', attempts: 0 });

    const retried = await dispatchQueuedBouncerUsageEvents({ limit: 10 });
    expect(retried.retried).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await outboxRow(payload)).toMatchObject({ status: 'pending', attempts: 1 });

    // Make this row due as it would be on the cron pass after its backoff.
    await db
      .update(bouncer_usage_event_outbox)
      .set({ next_attempt_at: null })
      .where(eq(bouncer_usage_event_outbox.request_id, payload.bouncer_usage_event!.request_id));
    const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10 });
    expect(summary.delivered).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect((await outboxRow(payload))?.status).toBe('delivered');
    await expectOneCharge(payload);
  });

  test('concurrent duplicate writer calls charge and deliver once', async () => {
    const payload = await fixture();
    const results = await Promise.all([write(payload), write(payload)]);
    expect(results.map(result => result.status).sort()).toEqual(['duplicate', 'recorded']);
    expect(deliver).not.toHaveBeenCalled();
    expect(await outboxRow(payload)).toMatchObject({ status: 'pending' });

    const summary = await dispatchQueuedBouncerUsageEvents({ limit: 10 });
    expect(summary.delivered).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await outboxRow(payload))?.status).toBe('delivered');
    await expectOneCharge(payload);
  });

  test('a failed usage transaction never attempts delivery', async () => {
    const payload = await fixture();
    jest
      .spyOn(db, 'transaction')
      .mockRejectedValue(
        Object.assign(new Error('synthetic transaction failure'), { code: '23514' })
      );
    jest.spyOn(console, 'error').mockImplementation(() => {});

    expect(await write(payload)).toEqual({ status: 'not_recorded', result: null });
    expect(deliver).not.toHaveBeenCalled();
    expect(await outboxRow(payload)).toBeUndefined();
    expect(
      await db.select().from(microdollar_usage).where(eq(microdollar_usage.id, payload.core.id))
    ).toHaveLength(0);
  });

  test('a database connection outage answers 503 without retrying or delivering', async () => {
    const payload = await fixture();
    const transaction = jest.spyOn(db, 'transaction').mockRejectedValue(
      Object.assign(new Error('terminating connection due to administrator command'), {
        code: '57P01',
      })
    );
    const findExisting = jest.spyOn(db, 'select');
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await POST(
      new NextRequest('http://localhost/api/internal/usage/record', {
        method: 'POST',
        headers: { 'x-internal-api-key': internalApiSecret },
        body: JSON.stringify(payload),
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe('30');
    await expect(response.json()).resolves.toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
    expect(transaction).toHaveBeenCalledTimes(1);
    // The redelivery lookup would hit the same unavailable database.
    expect(findExisting).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(await outboxRow(payload)).toBeUndefined();
  });

  test('usage without a Bouncer outbox event performs no delivery', async () => {
    const payload = { ...(await fixture()), bouncer_usage_event: null };
    expect(await write(payload)).toMatchObject({ status: 'recorded' });
    expect(deliver).not.toHaveBeenCalled();
    await expectOneCharge(payload);
  });
});

describe('usage writer batch', () => {
  test('writes a batch once with aggregated balance and per-record duplicates', async () => {
    const user = await insertTestUser({ microdollars_used: 0 });
    const firstUsage = await defineMicrodollarUsage();
    const secondUsage = await defineMicrodollarUsage();
    const firstRequestId = '00000000-0000-4000-8000-000000000001';
    const secondRequestId = '00000000-0000-4000-8000-000000000002';

    const request = (
      usage: Awaited<ReturnType<typeof defineMicrodollarUsage>>,
      cost: number,
      requestId: string
    ): UsageRecordRequest =>
      UsageRecordRequestSchema.parse({
        ...usage,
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
    const writeBatch = (records: UsageRecordRequest[]) =>
      POST(
        new NextRequest('https://example.test/api/internal/usage/record', {
          method: 'POST',
          headers: { 'x-internal-api-key': internalApiSecret },
          body: JSON.stringify(toUsageRecordBatchWireBody(records)),
        })
      );

    const response = await writeBatch([first, second]);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      results: [
        {
          status: 'recorded',
          result: {
            usageId: first.core.id,
            createdAt: first.core.created_at,
            newMicrodollarsUsed: 700,
          },
        },
        {
          status: 'recorded',
          result: {
            usageId: second.core.id,
            createdAt: second.core.created_at,
            newMicrodollarsUsed: 1000,
          },
        },
      ],
    });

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
    const [storedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(storedUser).toMatchObject({ microdollars_used: 1000, has_usage: true });
    expect(await outboxRow(first)).toMatchObject({ status: 'pending' });
    expect(await outboxRow(second)).toMatchObject({ status: 'pending' });

    const replay = await writeBatch([first, second]);
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toEqual({
      results: [
        { status: 'duplicate', result: expect.objectContaining({ usageId: first.core.id }) },
        { status: 'duplicate', result: expect.objectContaining({ usageId: second.core.id }) },
      ],
    });
  });
});
