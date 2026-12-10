import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { S3ServiceException } from '@aws-sdk/client-s3';
import type * as WebhookEventObjects from '@/lib/r2/webhook-events';
import type * as UtilsServer from '@kilocode/web-shared/lib/utils.server';

const mockAfterCallbacks: Array<() => unknown> = [];
const mockAfter = jest.fn((callback: () => unknown) => {
  mockAfterCallbacks.push(callback);
});
const mockCaptureException = jest.fn();
const mockWebhookEventsBucketName = jest.fn((): string | undefined => undefined);
const mockPutWebhookEventObject = jest.fn(async (_key: string, _body: string) => {});
const mockLog = jest.fn();
const mockWarn = jest.fn();
const mockError = jest.fn();

jest.mock('next/server', () => ({
  after: (callback: () => unknown) => mockAfter(callback),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof UtilsServer>('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: (...args: unknown[]) => mockLog(...args),
  warnExceptInTest: (...args: unknown[]) => mockWarn(...args),
  errorExceptInTest: (...args: unknown[]) => mockError(...args),
}));
jest.mock('@/lib/r2/webhook-events', () => ({
  ...jest.requireActual<typeof WebhookEventObjects>('@/lib/r2/webhook-events'),
  webhookEventsBucketName: () => mockWebhookEventsBucketName(),
  putWebhookEventObject: (key: string, body: string) => mockPutWebhookEventObject(key, body),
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
import {
  WebhookEventsCredentialsNotConfiguredError,
  webhookEventObjectKey,
} from '@/lib/r2/webhook-events';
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
  mockLog.mockClear();
  mockWarn.mockClear();
  mockError.mockClear();
  mockWebhookEventsBucketName.mockReset().mockReturnValue('webhook-events-test');
  mockPutWebhookEventObject.mockReset().mockResolvedValue(undefined);
});

async function findEventBySignature(signature: string) {
  const [event] = await db
    .select()
    .from(webhook_events_v2)
    .where(eq(webhook_events_v2.event_signature, signature));
  if (!event) throw new Error(`webhook_events_v2 row ${signature} not found`);
  return event;
}

function loggedLines(mock: jest.Mock) {
  return mock.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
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
    expect(loggedLines(mockLog)).toEqual([
      {
        event: 'webhook_event_object_stored',
        eventId: result.event.id,
        platform: 'github',
        bytes: Buffer.byteLength(body ?? ''),
        durationMs: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(mockLog.mock.calls)).not.toContain('hello');
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
  });

  test('does not log a stored object when the upload fails', async () => {
    mockPutWebhookEventObject.mockRejectedValueOnce(new Error('R2 unavailable'));

    await logWebhookEvent(eventInput(user.id, `r2-${crypto.randomUUID()}`));
    await runAfterCallbacks();

    expect(mockLog).not.toHaveBeenCalled();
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

  test('stores the payload and headers in the row when the access key is not configured', async () => {
    mockPutWebhookEventObject.mockRejectedValueOnce(
      new WebhookEventsCredentialsNotConfiguredError('not configured')
    );
    const eventSignature = `r2-${crypto.randomUUID()}`;
    const payload = { action: 'opened', comment: { body: 'hello\u0000world' } };
    const headers = { 'x-github-event': 'pull_request' };

    const result = await logWebhookEvent({
      ...eventInput(user.id, eventSignature),
      payload,
      headers,
    });
    expect((await findEventBySignature(eventSignature)).payload).toBeNull();
    await runAfterCallbacks();

    const stored = await findEventBySignature(eventSignature);
    expect(stored.id).toBe(result.event?.id);
    expect(stored.payload).toEqual({ action: 'opened', comment: { body: 'helloworld' } });
    expect(stored.headers).toEqual(headers);
    expect(loggedLines(mockWarn)).toEqual([
      {
        event: 'webhook_event_body_stored_in_table',
        reason: 'credentials_not_configured',
        eventId: result.event?.id,
        platform: 'github',
      },
    ]);
    expect(mockLog).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  test('restores nothing when the event was released before the access key fallback', async () => {
    mockPutWebhookEventObject.mockRejectedValueOnce(
      new WebhookEventsCredentialsNotConfiguredError('not configured')
    );
    const signature = `r2-${crypto.randomUUID()}`;
    const { event } = await logWebhookEvent(eventInput(user.id, signature));
    if (!event) throw new Error('expected a stored event');
    await releaseWebhookEvent(event, signature);

    await runAfterCallbacks();

    expect(mockPutWebhookEventObject).toHaveBeenCalledTimes(1);
    const rows = await db
      .select({ id: webhook_events_v2.id })
      .from(webhook_events_v2)
      .where(eq(webhook_events_v2.event_signature, signature));
    expect(rows).toEqual([]);
    // Nothing was stored, so nothing claims it was.
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  test('keeps the event and reports when the upload fails', async () => {
    mockPutWebhookEventObject.mockRejectedValueOnce(new Error('R2 unavailable'));
    const eventSignature = `r2-${crypto.randomUUID()}`;

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));
    await runAfterCallbacks();

    expect(result.isDuplicate).toBe(false);
    const stored = await findEventBySignature(eventSignature);
    expect(stored.id).toBe(result.event?.id);
    // Only missing configuration falls back to the row.
    expect(stored.payload).toBeNull();
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { source: 'webhook_event_object', stage: 'upload' } })
    );
    expect(loggedLines(mockError)).toEqual([
      {
        event: 'webhook_event_object_failed',
        stage: 'upload',
        eventId: result.event?.id,
        platform: 'github',
        errorType: 'Error',
      },
    ]);
    expect(mockLog).not.toHaveBeenCalled();
  });

  test('logs the S3 status, request id and attempts of a failed upload', async () => {
    const s3Error = new S3ServiceException({
      name: 'SlowDown',
      $fault: 'server',
      $metadata: { httpStatusCode: 503, requestId: 'req-123', attempts: 3 },
      message: 'Please reduce your request rate.',
    });
    mockPutWebhookEventObject.mockRejectedValueOnce(s3Error);

    const result = await logWebhookEvent(eventInput(user.id, `r2-${crypto.randomUUID()}`));
    await runAfterCallbacks();

    expect(loggedLines(mockError)).toEqual([
      {
        event: 'webhook_event_object_failed',
        stage: 'upload',
        eventId: result.event?.id,
        platform: 'github',
        errorType: 'SlowDown',
        httpStatusCode: 503,
        requestId: 'req-123',
        attempts: 3,
      },
    ]);
    expect(JSON.stringify(mockError.mock.calls)).not.toContain('reduce your request rate');
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'SlowDown' }),
      expect.objectContaining({ tags: { source: 'webhook_event_object', stage: 'upload' } })
    );
  });

  test('logs the SQLSTATE when the table fallback fails', async () => {
    mockPutWebhookEventObject.mockRejectedValueOnce(
      new WebhookEventsCredentialsNotConfiguredError('not configured')
    );
    const secretPayload = 'fallback-payload-text';
    const queryError = Object.assign(
      new Error(`Failed query: update "webhook_events_v2"\nparams: ${secretPayload}`),
      {
        name: 'DrizzleQueryError',
        query: 'update "webhook_events_v2" set "payload" = $1',
        params: [secretPayload],
        cause: Object.assign(new Error('canceling statement'), { code: '57014' }),
      }
    );
    const result = await logWebhookEvent(eventInput(user.id, `r2-${crypto.randomUUID()}`));
    const updateSpy = jest.spyOn(db, 'update').mockImplementationOnce(() => {
      throw queryError;
    });

    await runAfterCallbacks();
    updateSpy.mockRestore();

    expect(loggedLines(mockError)).toEqual([
      {
        event: 'webhook_event_object_failed',
        stage: 'table_fallback',
        eventId: result.event?.id,
        platform: 'github',
        errorType: 'DrizzleQueryError',
        sqlState: '57014',
      },
    ]);
    expect(JSON.stringify(mockError.mock.calls)).not.toContain(secretPayload);
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { source: 'webhook_event_object', stage: 'table_fallback' } })
    );
  });

  test('keeps bound query parameters out of failure logs and Sentry', async () => {
    const secretPayload = 'payload-only-text';
    // Shaped like a DrizzleQueryError, whose message embeds every bound parameter.
    const queryError = Object.assign(
      new Error(`Failed query: update "webhook_events_v2"\nparams: ${secretPayload}`),
      { query: 'update "webhook_events_v2" set "payload" = $1', params: [secretPayload] }
    );
    mockPutWebhookEventObject.mockRejectedValueOnce(queryError);
    const eventSignature = `r2-${crypto.randomUUID()}`;

    await logWebhookEvent(eventInput(user.id, eventSignature));
    await runAfterCallbacks();

    expect(mockError).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const logged = [
      ...[mockLog, mockWarn, mockError].flatMap(mock => mock.mock.calls.flat()),
      mockCaptureException.mock.calls[0]?.[0],
    ];
    for (const value of logged) {
      const text =
        value instanceof Error ? `${value.message} ${String(value.stack)}` : String(value);
      expect(text).not.toContain(secretPayload);
    }
    expect(JSON.stringify(mockCaptureException.mock.calls[0]?.[0])).not.toContain(secretPayload);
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

  test('leaves the object of a released event to the lifecycle rule', async () => {
    const signature = `r2-${crypto.randomUUID()}`;
    const { event } = await logWebhookEvent(eventInput(user.id, signature));
    if (!event) throw new Error('expected a stored event');

    await releaseWebhookEvent(event, signature);

    expect(mockAfter).toHaveBeenCalledTimes(1);
    await runAfterCallbacks();
    expect(mockPutWebhookEventObject).toHaveBeenCalledWith(
      webhookEventObjectKey(event),
      expect.any(String)
    );
  });
});

describe('logWebhookEvent without a webhook events bucket', () => {
  let user: User;

  beforeEach(async () => {
    user = await insertTestUser();
    mockWebhookEventsBucketName.mockReturnValue(undefined);
  });

  afterEach(cleanupDbForTest);

  test('stores the payload and headers in the row with a warning and no upload', async () => {
    const eventSignature = `no-bucket-${crypto.randomUUID()}`;

    const result = await logWebhookEvent(eventInput(user.id, eventSignature));

    const stored = await findEventBySignature(eventSignature);
    expect(stored.payload).toEqual({ action: 'opened' });
    expect(stored.headers).toEqual({ 'x-github-event': 'pull_request' });
    expect(loggedLines(mockWarn)).toEqual([
      {
        event: 'webhook_event_body_stored_in_table',
        reason: 'bucket_unset',
        eventId: result.event?.id,
        platform: 'github',
      },
    ]);
    expect(mockAfter).not.toHaveBeenCalled();
    expect(mockPutWebhookEventObject).not.toHaveBeenCalled();
  });

  test('strips NUL bytes from nested payload strings and header values', async () => {
    const eventSignature = `nul-${crypto.randomUUID()}`;

    const result = await logWebhookEvent({
      owner: { type: 'user', id: user.id },
      platform: 'github',
      event_type: 'pull_request_review_comment',
      event_action: 'created',
      payload: {
        action: 'created',
        comment: {
          body: 'hello\u0000world',
          diff_hunk: '\u0000@@ -1 +1 @@\u0000',
        },
        labels: ['a\u0000b', 'clean'],
        count: 2,
        draft: false,
        reviewer: null,
      },
      headers: {
        'x-github-event': 'pull_request_review_comment',
        'x-request-id': 'req\u0000id',
      },
      event_signature: eventSignature,
    });

    expect(result.isDuplicate).toBe(false);

    const stored = await findEventBySignature(eventSignature);
    expect(stored.payload).toEqual({
      action: 'created',
      comment: {
        body: 'helloworld',
        diff_hunk: '@@ -1 +1 @@',
      },
      labels: ['ab', 'clean'],
      count: 2,
      draft: false,
      reviewer: null,
    });
    expect(stored.headers).toEqual({
      'x-github-event': 'pull_request_review_comment',
      'x-request-id': 'reqid',
    });
  });

  test('preserves a __proto__ payload key through sanitization and the jsonb insert', async () => {
    const eventSignature = `proto-${crypto.randomUUID()}`;
    const payload = JSON.parse('{"__proto__":{"polluted":true},"action":"created"}');

    await logWebhookEvent({
      owner: { type: 'user', id: user.id },
      platform: 'github',
      event_type: 'pull_request_review_comment',
      event_action: 'created',
      payload,
      headers: { 'x-github-event': 'pull_request_review_comment' },
      event_signature: eventSignature,
    });

    const stored = await findEventBySignature(eventSignature);
    expect(stored.payload).toEqual(
      JSON.parse('{"__proto__":{"polluted":true},"action":"created"}')
    );
  });

  test('leaves a clean payload and headers unchanged', async () => {
    const eventSignature = `clean-${crypto.randomUUID()}`;
    const payload = {
      action: 'opened',
      installation: { id: 98765 },
      nested: { list: ['x', 'y'] },
      count: 2,
      draft: false,
      reviewer: null,
    };
    const headers = {
      'x-github-event': 'pull_request',
      'content-type': 'application/json',
    };

    await logWebhookEvent({
      owner: { type: 'user', id: user.id },
      platform: 'github',
      event_type: 'pull_request',
      event_action: 'opened',
      payload,
      headers,
      event_signature: eventSignature,
    });

    const stored = await findEventBySignature(eventSignature);
    expect(stored.payload).toEqual(payload);
    expect(stored.headers).toEqual(headers);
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
