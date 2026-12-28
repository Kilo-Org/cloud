import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleFetch, type Env } from './publish-usage';
import { usage } from './usage.test-fixture';

afterEach(() => vi.restoreAllMocks());

function executionContext() {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil: vi.fn((promise: Promise<unknown>) => {
        pending.push(Promise.resolve(promise));
      }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext,
  };
}

function captureLogs() {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  return {
    info,
    warn,
    records: () =>
      [...info.mock.calls, ...warn.mock.calls].map(([line]) => JSON.parse(String(line))),
  };
}

function postRequest() {
  return new Request('https://test.invalid/usage', {
    method: 'POST',
    headers: { authorization: 'Bearer secret' },
    body: JSON.stringify(usage),
  });
}

function envWith(send: ReturnType<typeof vi.fn>): Env {
  return {
    STS_ENVIRONMENT: 'development',
    USAGE_INGEST_PUBLISH_SECRET: 'secret',
    USAGE_INGEST_QUEUE: { send },
  } as unknown as Env;
}

function acceptedLogs(records: Record<string, unknown>[]) {
  return records.filter(record => record.outcome === 'accepted');
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

async function state(promise: Promise<unknown>): Promise<'pending' | 'fulfilled' | 'rejected'> {
  let settled: 'fulfilled' | 'rejected' | undefined;
  void promise.then(
    () => (settled = 'fulfilled'),
    () => (settled = 'rejected')
  );
  for (let turn = 0; turn < 200 && settled === undefined; turn += 1) await Promise.resolve();
  return settled ?? 'pending';
}

describe('enqueue completion observed while the send is still pending', () => {
  it('logs exactly one enriched acceptance from the registered pending send', async () => {
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(20_000);
    const monotonicClock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const logs = captureLogs();
    const send = Promise.withResolvers<unknown>();
    const { ctx, pending } = executionContext();
    const env = envWith(vi.fn().mockReturnValue(send.promise));

    const handler = handleFetch(postRequest(), env, ctx);
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    expect(await state(handler)).toBe('pending');
    expect(acceptedLogs(logs.records())).toEqual([]);

    wallClock.mockReturnValue(19_500);
    monotonicClock.mockReturnValue(12_500);
    send.resolve({
      metadata: {
        metrics: { backlogCount: 7, backlogBytes: 120, oldestMessageTimestamp: new Date(500) },
      },
    });
    await pending[0];
    await expect(handler).resolves.toHaveProperty('status', 202);

    expect(env.USAGE_INGEST_QUEUE.send).toHaveBeenCalledTimes(1);
    expect(acceptedLogs(logs.records())).toEqual([
      {
        level: 'info',
        event: 'usage_ingest_enqueue',
        usage_id: usage.core.id,
        outcome: 'accepted',
        publisher_entry_at_ms: 20_000,
        before_send_at_ms: 20_000,
        after_send_at_ms: 19_500,
        send_duration_ms: 12_500,
        queue_backlog_count: 7,
        queue_backlog_bytes: 120,
        queue_oldest_message_at_ms: 500,
      },
    ]);
  });

  it('records a failed pending send as unavailable without suppressing the original failure', async () => {
    const logs = captureLogs();
    const send = Promise.withResolvers<undefined>();
    const { ctx, pending } = executionContext();
    const env = envWith(vi.fn().mockReturnValue(send.promise));

    const handler = handleFetch(postRequest(), env, ctx);
    await flushMicrotasks();
    expect(pending).toHaveLength(1);

    expect(await state(handler)).toBe('pending');
    send.reject(new Error('secret queue failure'));
    await pending[0];
    await expect(handler).resolves.toHaveProperty('status', 503);

    expect(env.USAGE_INGEST_QUEUE.send).toHaveBeenCalledTimes(1);
    const observed = logs
      .records()
      .filter(record => record.event === 'usage_ingest_enqueue_observed');
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      level: 'warn',
      event: 'usage_ingest_enqueue_observed',
      usage_id: usage.core.id,
      outcome: 'unavailable',
      error_name: 'Error',
    });
    expect(JSON.stringify(observed)).not.toContain('secret queue failure');
  });

  it('registers the observation before awaiting the send', async () => {
    captureLogs();
    const send = Promise.withResolvers<undefined>();
    const registered: string[] = [];
    const ctx = {
      waitUntil: vi.fn(() => {
        registered.push('waitUntil');
      }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const handler = handleFetch(postRequest(), envWith(vi.fn().mockReturnValue(send.promise)), ctx);
    await new Promise(resolve => setImmediate(resolve));
    expect(registered).toEqual(['waitUntil']);

    send.resolve(undefined);
    await handler;
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it('does not change the accepted response when the settlement log sink throws', async () => {
    const successLogAttempts = vi.fn();
    vi.spyOn(console, 'info').mockImplementation(line => {
      if (JSON.parse(String(line)).outcome === 'accepted') {
        successLogAttempts();
        throw new Error('sink');
      }
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const { ctx, pending } = executionContext();

    const response = await handleFetch(postRequest(), envWith(send), ctx);
    expect(response.status).toBe(202);
    await Promise.all(pending);
    expect(send).toHaveBeenCalledTimes(1);
    expect(successLogAttempts).toHaveBeenCalledTimes(1);
  });

  it.each(['accept', 'reject'] as const)(
    'keeps the send result when registration throws and the send later %ss',
    async result => {
      const logs = captureLogs();
      const { ctx, pending } = executionContext();
      vi.mocked(ctx.waitUntil).mockImplementation(promise => {
        pending.push(promise);
        throw new Error('secret registration failure');
      });
      const send = Promise.withResolvers<undefined>();
      const queueSend = vi.fn().mockReturnValue(send.promise);
      const handler = handleFetch(postRequest(), envWith(queueSend), ctx);
      await flushMicrotasks();
      expect(pending).toHaveLength(1);
      expect(await state(handler)).toBe('pending');
      expect(logs.records()).toContainEqual({
        level: 'warn',
        event: 'usage_ingest_enqueue_observation_unregistered',
        usage_id: usage.core.id,
      });

      if (result === 'accept') send.resolve(undefined);
      else send.reject(new Error('secret queue failure'));
      await pending[0];
      await expect(handler).resolves.toHaveProperty('status', result === 'accept' ? 202 : 503);

      expect(queueSend).toHaveBeenCalledTimes(1);
      const settlements = logs.records().filter(record => record.outcome !== undefined);
      if (result === 'accept') {
        expect(settlements).toMatchObject([
          {
            event: 'usage_ingest_enqueue',
            outcome: 'accepted',
            after_send_at_ms: expect.any(Number),
          },
        ]);
      } else {
        expect(settlements).toMatchObject([
          { event: 'usage_ingest_enqueue_observed', outcome: 'unavailable' },
          { event: 'usage_ingest_enqueue', outcome: 'unavailable' },
        ]);
      }
      expect(JSON.stringify(logs.records())).not.toContain('secret');
    }
  );

  it('does not read the body, register observation or send for an unauthorized request', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const { ctx } = executionContext();
    const env = envWith(send);
    const bodyRead = vi.fn();
    const request = new Request('https://test.invalid/usage', { method: 'POST', body: '{}' });
    Object.defineProperty(request, 'body', {
      get() {
        bodyRead();
        return null;
      },
    });

    const response = await handleFetch(request, env, ctx);

    expect(response.status).toBe(401);
    expect(bodyRead).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });
});
