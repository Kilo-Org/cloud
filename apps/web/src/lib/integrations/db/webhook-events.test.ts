import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type * as WebhookEventObjects from '@/lib/r2/webhook-events';

const mockAfterCallbacks: Array<() => unknown> = [];
const mockAfter = jest.fn((callback: () => unknown) => {
  mockAfterCallbacks.push(callback);
});
const mockCaptureException = jest.fn();
const mockWebhookEventsBucketName = jest.fn((): string | undefined => undefined);
const mockPutWebhookEventObject = jest.fn(async (_key: string, _body: string) => {});
const mockDeleteWebhookEventObjects = jest.fn(async (_keys: readonly string[]) => {});

jest.mock('next/server', () => ({
  after: (callback: () => unknown) => mockAfter(callback),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: jest.fn(),
}));
jest.mock('@/lib/r2/webhook-events', () => ({
  ...jest.requireActual<typeof WebhookEventObjects>('@/lib/r2/webhook-events'),
  webhookEventsBucketName: () => mockWebhookEventsBucketName(),
  putWebhookEventObject: (key: string, body: string) => mockPutWebhookEventObject(key, body),
  deleteWebhookEventObjects: (keys: readonly string[]) => mockDeleteWebhookEventObjects(keys),
}));

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  webhook_event_signatures,
  webhook_events,
  webhook_events_v2,
  type User,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { webhookEventObjectKey } from '@/lib/r2/webhook-events';
import { logWebhookEvent, releaseWebhookEvent, updateWebhookEvent } from './webhook-events';
import {
  provisionWebhookEventPartitions,
  webhookEventPartitionName,
} from './webhook-event-partitions';

function takeAfterCallbacks() {
  return mockAfterCallbacks.splice(0);
}

async function runAfterCallbacks() {
  for (const callback of takeAfterCallbacks()) await callback();
}

beforeEach(() => {
  mockAfterCallbacks.length = 0;
  mockAfter.mockClear();
  mockCaptureException.mockClear();
  mockWebhookEventsBucketName.mockReset().mockReturnValue('webhook-events-test');
  mockPutWebhookEventObject.mockReset().mockResolvedValue(undefined);
  mockDeleteWebhookEventObjects.mockReset().mockResolvedValue(undefined);
});

async function findEventBySignature(signature: string) {
  const [event] = await db
    .select()
    .from(webhook_events_v2)
    .where(eq(webhook_events_v2.event_signature, signature));
  if (!event) throw new Error(`webhook_events_v2 row ${signature} not found`);
  return event;
}

function eventInput(userId: string, eventSignature: string) {
  return {
    owner: { type: 'user' as const, id: userId },
    platform: 'github',
    event_type: 'pull_request',
    event_action: 'opened',
    payload: { action: 'opened' },
    headers: { 'x-github-event': 'pull_request' },
    event_signature: eventSignature,
  };
}

describe('logWebhookEvent R2 storage', () => {
  let user: User;

  beforeEach(async () => {
    user = await insertTestUser();
  });

  afterEach(cleanupDbForTest);

  test('stores NULL payload and headers and uploads both after the response', async () => {
    const eventSignature = `r2-${crypto.randomUUID()}`;
    const payload = {
      action: 'created',
      comment: { body: 'hello\u0000world' },
      reviewer: null,
    };
    const headers = { 'x-github-event': 'pull_request_review_comment' };

    const result = await logWebhookEvent({
      ...eventInput(user.id, eventSignature),
      payload,
      headers,
    });
    if (!result.event) throw new Error('expected a stored event');

    const stored = await findEventBySignature(eventSignature);
    expect(stored.payload).toBeNull();
    expect(stored.headers).toBeNull();
    expect(mockPutWebhookEventObject).not.toHaveBeenCalled();

    await runAfterCallbacks();

    expect(mockPutWebhookEventObject).toHaveBeenCalledTimes(1);
    const [key, body] = mockPutWebhookEventObject.mock.calls[0] ?? [];
    expect(key).toBe(webhookEventObjectKey(result.event));
    expect(key).toBe(
      `${result.event.createdAt.slice(0, 10).replaceAll('-', '/')}/${result.event.id}.json`
    );
    expect(JSON.parse(body ?? '')).toEqual({ payload, headers });
    expect(mockDeleteWebhookEventObjects).not.toHaveBeenCalled();
  });

  test('uploads nothing for a duplicate delivery', async () => {
    const eventSignature = `r2-${crypto.randomUUID()}`;
    await logWebhookEvent(eventInput(user.id, eventSignature));
    await runAfterCallbacks();
    mockPutWebhookEventObject.mockClear();

    const redelivery = await logWebhookEvent(eventInput(user.id, eventSignature));

    expect(redelivery.isDuplicate).toBe(true);
    await runAfterCallbacks();
    expect(mockPutWebhookEventObject).not.toHaveBeenCalled();
  });

  test('uploads nothing when the bucket is not configured', async () => {
    mockWebhookEventsBucketName.mockReturnValue(undefined);
    const eventSignature = `r2-${crypto.randomUUID()}`;

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));

    expect(result.isDuplicate).toBe(false);
    expect(mockAfter).not.toHaveBeenCalled();
    expect(mockPutWebhookEventObject).not.toHaveBeenCalled();
  });

  test('keeps the event and reports when the upload fails', async () => {
    mockPutWebhookEventObject.mockRejectedValueOnce(new Error('R2 unavailable'));
    const eventSignature = `r2-${crypto.randomUUID()}`;

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));
    await runAfterCallbacks();

    expect(result.isDuplicate).toBe(false);
    expect((await findEventBySignature(eventSignature)).id).toBe(result.event?.id);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { source: 'webhook_event_object', stage: 'upload' } })
    );
  });

  test('keeps the event and reports when the upload cannot be scheduled', async () => {
    mockAfter.mockImplementationOnce(() => {
      throw new Error('after() called outside a request scope');
    });
    const eventSignature = `r2-${crypto.randomUUID()}`;

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));

    expect(result.isDuplicate).toBe(false);
    expect((await findEventBySignature(eventSignature)).id).toBe(result.event?.id);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { source: 'webhook_event_object', stage: 'schedule' } })
    );
  });

  test('deletes the object of a released event', async () => {
    const signature = `r2-${crypto.randomUUID()}`;
    const { event } = await logWebhookEvent(eventInput(user.id, signature));
    if (!event) throw new Error('expected a stored event');
    await runAfterCallbacks();

    await releaseWebhookEvent(event, signature);
    await runAfterCallbacks();

    expect(mockDeleteWebhookEventObjects).toHaveBeenCalledWith([webhookEventObjectKey(event)]);
  });

  test('deletes its own object when the event was released before the upload finished', async () => {
    const signature = `r2-${crypto.randomUUID()}`;
    const { event } = await logWebhookEvent(eventInput(user.id, signature));
    if (!event) throw new Error('expected a stored event');
    const [upload] = takeAfterCallbacks();
    // The release's own delete ran before the object existed.
    await releaseWebhookEvent(event, signature);
    takeAfterCallbacks();

    await upload?.();

    expect(mockPutWebhookEventObject).toHaveBeenCalledTimes(1);
    expect(mockDeleteWebhookEventObjects).toHaveBeenCalledWith([webhookEventObjectKey(event)]);
  });

  test('deletes the object when a PUT that failed may have stored it after a release', async () => {
    mockPutWebhookEventObject.mockRejectedValueOnce(new Error('response lost'));
    const signature = `r2-${crypto.randomUUID()}`;
    const { event } = await logWebhookEvent(eventInput(user.id, signature));
    if (!event) throw new Error('expected a stored event');
    const [upload] = takeAfterCallbacks();
    await releaseWebhookEvent(event, signature);
    takeAfterCallbacks();

    await upload?.();

    expect(mockDeleteWebhookEventObjects).toHaveBeenCalledWith([webhookEventObjectKey(event)]);
  });

  test('reports a failed delete of a released event without failing the release', async () => {
    mockDeleteWebhookEventObjects.mockRejectedValueOnce(new Error('R2 unavailable'));
    const signature = `r2-${crypto.randomUUID()}`;
    const { event } = await logWebhookEvent(eventInput(user.id, signature));
    if (!event) throw new Error('expected a stored event');
    await runAfterCallbacks();

    await expect(releaseWebhookEvent(event, signature)).resolves.toBeUndefined();
    await runAfterCallbacks();

    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { source: 'webhook_event_object', stage: 'delete' } })
    );
    const retried = await logWebhookEvent(eventInput(user.id, signature));
    expect(retried.isDuplicate).toBe(false);
  });
});

describe('logWebhookEvent deduplication', () => {
  let user: User;

  beforeEach(async () => {
    user = await insertTestUser();
  });

  afterEach(cleanupDbForTest);

  test('stores the event and its signature claim with the returned identity', async () => {
    const eventSignature = `delivery-${crypto.randomUUID()}`;

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));

    expect(result.isDuplicate).toBe(false);
    const stored = await findEventBySignature(eventSignature);
    expect(stored.id).toBe(result.event?.id);
    expect(new Date(stored.created_at).toISOString()).toBe(result.event?.createdAt);
    const [claim] = await db
      .select()
      .from(webhook_event_signatures)
      .where(eq(webhook_event_signatures.event_signature, eventSignature));
    expect(claim?.webhook_event_id).toBe(result.event?.id);
  });

  test('reports a redelivery as a duplicate without storing it again', async () => {
    const eventSignature = `delivery-${crypto.randomUUID()}`;

    await logWebhookEvent(eventInput(user.id, eventSignature));
    const redelivery = await logWebhookEvent(eventInput(user.id, eventSignature));

    expect(redelivery).toEqual({ isDuplicate: true });
    const stored = await db
      .select({ id: webhook_events_v2.id })
      .from(webhook_events_v2)
      .where(eq(webhook_events_v2.event_signature, eventSignature));
    expect(stored).toHaveLength(1);
  });

  test('allows the same delivery again after a retryable attempt releases its claim', async () => {
    const signature = `delivery-${crypto.randomUUID()}`;
    const first = await logWebhookEvent(eventInput(user.id, signature));
    if (!first.event) throw new Error('Expected the first delivery to be recorded');
    await releaseWebhookEvent(first.event, signature);
    const retried = await logWebhookEvent(eventInput(user.id, signature));
    expect(retried.isDuplicate).toBe(false);
    expect((await findEventBySignature(signature)).id).toBe(retried.event?.id);
  });

  test('stores one event when the same delivery arrives concurrently', async () => {
    const eventSignature = `delivery-${crypto.randomUUID()}`;

    const results = await Promise.all(
      Array.from({ length: 4 }, () => logWebhookEvent(eventInput(user.id, eventSignature)))
    );

    expect(results.filter(result => !result.isDuplicate)).toHaveLength(1);
    const stored = await db
      .select({ id: webhook_events_v2.id })
      .from(webhook_events_v2)
      .where(eq(webhook_events_v2.event_signature, eventSignature));
    expect(stored).toHaveLength(1);
  });

  test('treats a delivery already in the pre-partitioning table as a duplicate', async () => {
    const eventSignature = `delivery-${crypto.randomUUID()}`;
    await db.insert(webhook_events).values({
      owned_by_user_id: user.id,
      platform: 'github',
      event_type: 'pull_request',
      payload: {},
      headers: {},
      event_signature: eventSignature,
    });

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));

    expect(result).toEqual({ isDuplicate: true });
    const stored = await db
      .select({ id: webhook_events_v2.id })
      .from(webhook_events_v2)
      .where(eq(webhook_events_v2.event_signature, eventSignature));
    expect(stored).toHaveLength(0);
  });

  test('releases the claim when the event insert fails, so a retry is stored', async () => {
    const eventSignature = `delivery-${crypto.randomUUID()}`;
    const invalidEvent = { ...eventInput(user.id, eventSignature), platform: null as never };

    await expect(logWebhookEvent(invalidEvent)).rejects.toThrow();
    const claims = await db
      .select()
      .from(webhook_event_signatures)
      .where(eq(webhook_event_signatures.event_signature, eventSignature));
    expect(claims).toHaveLength(0);

    const retry = await logWebhookEvent(eventInput(user.id, eventSignature));
    expect(retry.isDuplicate).toBe(false);
  });
});

describe('logWebhookEvent without a partition for today', () => {
  let user: User;

  beforeEach(async () => {
    user = await insertTestUser();
  });

  afterEach(async () => {
    await cleanupDbForTest();
    await provisionWebhookEventPartitions(db);
  });

  test('creates the missing partition and stores the event', async () => {
    // Where no cron keeps partitions ahead, such as local development.
    const today = webhookEventPartitionName(new Date());
    await db.execute(sql.raw(`ALTER TABLE webhook_events_v2 DETACH PARTITION ${today}`));
    await db.execute(sql.raw(`DROP TABLE ${today}`));
    const eventSignature = `delivery-${crypto.randomUUID()}`;

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));

    expect(result.isDuplicate).toBe(false);
    const stored = await findEventBySignature(eventSignature);
    expect(stored.id).toBe(result.event?.id);
  });
});

describe('updateWebhookEvent', () => {
  let user: User;

  beforeEach(async () => {
    user = await insertTestUser();
  });

  afterEach(cleanupDbForTest);

  test('marks the event processed through the identity logWebhookEvent returned', async () => {
    const eventSignature = `delivery-${crypto.randomUUID()}`;
    const { event } = await logWebhookEvent(eventInput(user.id, eventSignature));
    if (!event) throw new Error('expected a stored event');

    await updateWebhookEvent(event, {
      processed: true,
      processed_at: '2026-11-19T10:00:00.000Z',
      handlers_triggered: ['code_review'],
      errors: null,
    });

    const stored = await findEventBySignature(eventSignature);
    expect(stored.processed).toBe(true);
    expect(stored.handlers_triggered).toEqual(['code_review']);
  });
});
