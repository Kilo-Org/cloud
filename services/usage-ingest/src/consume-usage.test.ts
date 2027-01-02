import {
  RoutingUsageMetadataSchema,
  TAGGED_USAGE_QUEUE_KINDS,
  UsageRecordRequestSchema,
} from '@kilocode/usage-contracts';
import type * as UsageContracts from '@kilocode/usage-contracts';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './index';
import { parseQueuedUsage } from './queued-usage';
import { handleFetch, type Env } from './publish-usage';
import { toUsageRecordWireBody } from '@kilocode/usage-contracts';
import { usage, wireUsage } from './usage.test-fixture';
import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import { USAGE_WRITER_TIMEOUT_MS } from '@kilocode/worker-utils/usage-writer-client';
import { WRITER_TEST_TOKEN, writerTokenBinding } from './writer-credential.test-fixture';
import { taggedUsagePublishSecret } from './tagged-usage-ingress.test-fixture';
import { createWriterCredentials } from './writer-auth';
import type * as WriterAuth from './writer-auth';

const credentialTest = vi.hoisted(() => ({
  calls: 0,
  onCall: undefined as ((call: number) => Promise<void> | void) | undefined,
}));

vi.mock('./writer-auth', async importOriginal => {
  const actual = await importOriginal<typeof WriterAuth>();
  return {
    ...actual,
    createWriterCredentials: (...args: Parameters<typeof actual.createWriterCredentials>) => {
      const read = actual.createWriterCredentials(...args);
      return async () => {
        const call = ++credentialTest.calls;
        const credential = await read();
        await credentialTest.onCall?.(call);
        return credential;
      };
    },
  };
});

const env = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  STS: writerTokenBinding(),
  USAGE_WRITER_URL: 'http://127.0.0.1:8799/api/internal/usage/record',
  USAGE_WRITER_PROTECTION_BYPASS: 'synthetic-bypass',
} as unknown as Env;

function message(body: unknown = usage) {
  return {
    id: 'queue-92',
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}
function batch(messages: Message<unknown>[]) {
  return {
    queue: 'usage',
    messages,
    ackAll: vi.fn(),
    retryAll: vi.fn(),
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  };
}
function acknowledgement(status = 'recorded', usageId = usage.core.id) {
  return Response.json({
    status,
    result: { usageId, createdAt: usage.core.created_at, newMicrodollarsUsed: 1234 },
  });
}
async function warmWriterToken() {
  await createWriterCredentials(env, undefined)();
  credentialTest.calls = 0;
}
function setup() {
  credentialTest.calls = 0;
  credentialTest.onCall = undefined;
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn')];
  logs.forEach(log => log.mockImplementation(() => {}));
  const processingLogs = () =>
    logs.flatMap(log =>
      log.mock.calls
        .filter(([value]) => typeof value === 'string' && value.startsWith('{'))
        .map(([value]) => JSON.parse(value))
    );
  return { fetch, logs, processingLogs };
}
afterEach(() => {
  credentialTest.onCall = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('usage consumer', () => {
  it('batches multiple LLM usage messages in one queue delivery into one writer request', async () => {
    const { fetch } = setup();
    const second = {
      ...usage,
      core: { ...usage.core, id: '00000000-0000-4000-8000-000000000002' },
      metadata: { ...usage.metadata, id: '00000000-0000-4000-8000-000000000002' },
    };
    fetch.mockResolvedValue(
      Response.json({
        results: [
          {
            status: 'recorded',
            result: {
              usageId: usage.core.id,
              createdAt: usage.core.created_at,
              newMicrodollarsUsed: 1234,
            },
          },
          {
            status: 'duplicate',
            result: {
              usageId: second.core.id,
              createdAt: second.core.created_at,
              newMicrodollarsUsed: null,
            },
          },
        ],
      })
    );
    const first = message(usage);
    const secondMessage = { ...message(second), id: 'queue-2' };
    await worker.queue(batch([first, secondMessage]), env);
    expect(first.ack).toHaveBeenCalledExactlyOnceWith();
    expect(secondMessage.ack).toHaveBeenCalledExactlyOnceWith();
    expect(first.retry).not.toHaveBeenCalled();
    expect(secondMessage.retry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(env.USAGE_WRITER_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${WRITER_TEST_TOKEN}`,
        'x-usage-write-source': 'queue',
        'x-vercel-protection-bypass': env.USAGE_WRITER_PROTECTION_BYPASS,
      },
      body: JSON.stringify({
        records: [toUsageRecordWireBody(usage), toUsageRecordWireBody(second)],
      }),
      signal: expect.any(AbortSignal),
    });
  });

  it('keeps billing and valid routing fields when a sender uses an unknown code', async () => {
    const { fetch } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const msg = message({
      ...usage,
      metadata: { ...usage.metadata, task_type: 32767, risk_level: 3, model_switched: false },
    });
    await worker.queue(batch([msg]), env);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    const body = fetch.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('Expected JSON writer body');
    const forwarded = JSON.parse(body);
    expect(forwarded.core).toEqual(toUsageRecordWireBody(usage).core);
    expect(forwarded.metadata).toMatchObject({
      task_type: null,
      risk_level: 3,
      model_switched: false,
    });
  });
  it('forwards routing metadata and legacy nulls with the original cost', async () => {
    const { fetch } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const legacy = structuredClone(usage);
    delete (legacy.metadata as Record<string, unknown>).client_request_id;
    for (const key of Object.keys(RoutingUsageMetadataSchema.shape)) {
      delete (legacy.metadata as Record<string, unknown>)[key];
    }
    expect(legacy.metadata).not.toHaveProperty('client_request_id');
    for (const body of [
      legacy,
      {
        ...usage,
        metadata: {
          ...usage.metadata,
          routing_mode_setting: 3,
          fresh_pick_mode: 2,
          routing_mode_source: 1,
          routing_mode_override: 2,
          fresh_pick_model: 'vendor/fresh',
          fresh_pick_variant: null,
          routing_candidates: [
            {
              model: 'vendor/fresh',
              variant: null,
              accuracy: 0,
              avgCostUsd: 0,
              estimatedRequestCostUsd: null,
            },
          ],
          routing_candidate_count: 12,
          task_type: 2,
          subtask_type: 4,
          routing_outcome: 2,
          classification_source: 3,
          switch_reason: 2,
          model_switched: false,
          requires_tools: false,
          picked_model: 'vendor/pick',
          parent_session_id: 'parent/local',
        },
      },
    ]) {
      const msg = message(body);
      await worker.queue(batch([msg]), env);
      expect(msg.ack).toHaveBeenCalledOnce();
    }
    const bodies = fetch.mock.calls.map(([, init]) => {
      if (typeof init?.body !== 'string') throw new Error('Expected JSON writer body');
      return JSON.parse(init.body);
    });
    expect(bodies[0].metadata).toMatchObject(RoutingUsageMetadataSchema.parse({}));
    expect(bodies[0].metadata.client_request_id).toBeNull();
    expect(bodies[1].metadata).toMatchObject({
      routing_mode_setting: 3,
      fresh_pick_mode: 2,
      routing_mode_source: 1,
      routing_mode_override: 2,
      fresh_pick_model: 'vendor/fresh',
      fresh_pick_variant: null,
      routing_candidate_count: 12,
      routing_candidates: [
        {
          model: 'vendor/fresh',
          variant: null,
          accuracy: 0,
          avgCostUsd: 0,
          estimatedRequestCostUsd: null,
        },
      ],
      task_type: 2,
      subtask_type: 4,
      routing_outcome: 2,
      classification_source: 3,
      switch_reason: 2,
      model_switched: false,
      requires_tools: false,
      picked_model: 'vendor/pick',
      parent_session_id: 'parent/local',
    });
    for (const body of bodies) expect(body.metadata).not.toHaveProperty('sticky');
    expect(bodies[0].metadata).toHaveProperty('client_request_id', null);
    expect(bodies.map(body => body.core.cost)).toEqual([usage.core.cost, usage.core.cost]);
  });
  it('nulls malformed reporting fields independently while preserving billing', async () => {
    const { fetch } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const malformed = Object.fromEntries(
      Object.keys(RoutingUsageMetadataSchema.shape).map(key => [key, {}])
    );
    const msg = message({
      ...usage,
      metadata: {
        ...usage.metadata,
        ...malformed,
        task_type: 2,
        model_switched: false,
        routing_candidate_count: 0,
      },
    });
    await worker.queue(batch([msg]), env);
    expect(msg.ack).toHaveBeenCalledOnce();
    const body = fetch.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('Expected JSON writer body');
    const forwarded = JSON.parse(body);
    expect(forwarded.core).toEqual(toUsageRecordWireBody(usage).core);
    expect(forwarded.metadata).toMatchObject({
      ...RoutingUsageMetadataSchema.parse({}),
      task_type: 2,
      model_switched: false,
      routing_candidate_count: 0,
    });
  });

  it('forwards an actual client request id to the writer', async () => {
    const { fetch } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const clientRequestId = 'request/from-client';
    const msg = message({
      ...usage,
      metadata: { ...usage.metadata, client_request_id: clientRequestId },
    });
    await worker.queue(batch([msg]), env);
    const body = fetch.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('Expected JSON writer body');
    expect(JSON.parse(body).metadata.client_request_id).toBe(clientRequestId);
  });
  it('captures handler entry and slot wait for a later mixed-batch message', async () => {
    const { fetch, processingLogs } = setup();
    let monotonic = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const enkryptWriterUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
    fetch.mockImplementation(async url => {
      if (url === env.USAGE_WRITER_URL) return first.promise;
      if (url === enkryptWriterUrl) return second.promise;
      monotonic = 1400;
      return new Response(null, { status: 429 });
    });
    const messages = [
      message(),
      { ...message(enkryptMessage), id: 'queue-2' },
      { ...message(exaMessage), id: 'queue-3', attempts: 3 },
    ];
    messages.forEach(msg => {
      msg.timestamp = new Date(9_000);
    });
    let finished = false;
    const work = Promise.resolve(worker.queue(batch(messages), env)).then(
      () => {
        finished = true;
      },
      error => {
        finished = true;
        return error;
      }
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(finished).toBe(false);
    monotonic = 1350;
    wall.mockReturnValue(10_200);
    first.resolve(acknowledgement());
    second.resolve(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    expect(await work).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
    expect(messages[0].ack).toHaveBeenCalledOnce();
    expect(messages[1].ack).toHaveBeenCalledOnce();
    expect(messages[2].retry).toHaveBeenCalledOnce();
    expect(
      processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_id === exaRecord.id
      )
    ).toMatchObject({
      queue_message_id: 'queue-3',
      delivery_attempts: 3,
      handler_entry_queue_age_ms: 1000,
      slot_wait_ms: 1250,
      queue_wait_ms: 1200,
      writer_duration_ms: 50,
    });
  });

  it('adds phase fields only to sampled or slow outcomes', async () => {
    const { fetch, processingLogs } = setup();
    vi.spyOn(performance, 'now').mockReturnValue(100);
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    fetch.mockResolvedValue(
      Response.json({
        results: [0, 1].map(() => ({
          status: 'recorded',
          result: {
            usageId: usage.core.id,
            createdAt: usage.core.created_at,
            newMicrodollarsUsed: 1234,
          },
        })),
      })
    );
    const sampled = { ...message(), id: 'queue-92', timestamp: new Date(10_000) };
    const other = { ...message(), id: 'queue-1', timestamp: new Date(10_000) };
    await worker.queue(batch([sampled, other]), env);
    const logs = processingLogs().filter(log => log.event === 'usage_ingest_processing');
    expect(logs[0]).toMatchObject({ handler_entry_queue_age_ms: 0, slot_wait_ms: 0 });
    expect(logs[1]).not.toHaveProperty('handler_entry_queue_age_ms');
    expect(logs[1]).not.toHaveProperty('slot_wait_ms');
  });

  it('logs handler entry for every delivery while retaining every processing outcome', async () => {
    const { fetch, processingLogs } = setup();
    fetch.mockResolvedValue(acknowledgement());
    const first = { ...message(), id: 'queue-92', attempts: 1 };
    const second = { ...message(), id: 'queue-1', attempts: 1 };
    await worker.queue(batch([first, second]), env);
    const logs = processingLogs();
    expect(logs.filter(log => log.event === 'usage_ingest_handler_entry')).toEqual([
      expect.objectContaining({
        queue_message_id: 'queue-92',
        delivery_attempts: 1,
      }),
      expect.objectContaining({
        queue_message_id: 'queue-1',
        delivery_attempts: 1,
      }),
    ]);
    expect(
      logs.filter(log => log.event === 'usage_ingest_processing').map(log => log.queue_message_id)
    ).toEqual(['queue-92', 'queue-1']);
  });

  it('selects a slow queue wait even when its components are below the threshold', async () => {
    const { fetch, processingLogs } = setup();
    let monotonic = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const enkryptWriterUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
    const exaWriterUrl = 'http://127.0.0.1:8799/api/internal/exa-usage/record';
    fetch.mockImplementation(async url => {
      if (url === env.USAGE_WRITER_URL) return first.promise;
      if (url === enkryptWriterUrl) return second.promise;
      expect(url).toBe(exaWriterUrl);
      return Response.json({ status: 'recorded', usageId: exaRecord.id });
    });
    const messages = [
      message(),
      message(enkryptMessage),
      { ...message(exaMessage), id: 'queue-3' },
    ];
    messages.forEach(msg => {
      msg.timestamp = new Date(9_400);
    });
    const work = worker.queue(batch(messages), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    monotonic = 600;
    wall.mockReturnValue(10_600);
    first.resolve(acknowledgement());
    second.resolve(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    await work;
    expect(
      processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_id === exaRecord.id
      )
    ).toMatchObject({
      handler_entry_queue_age_ms: 600,
      slot_wait_ms: 500,
      queue_wait_ms: 1200,
      writer_duration_ms: 0,
    });
  });

  it('waits for a validated batch acknowledgement before ACK', async () => {
    const { fetch, logs, processingLogs } = setup();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const timestamp = Date.parse(usage.core.created_at);
    vi.spyOn(Date, 'now').mockReturnValue(timestamp + 2000);
    const pending = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(pending.promise);
    const secondEvent = {
      ...usage,
      core: { ...usage.core, id: '00000000-0000-4000-8000-000000000002' },
      metadata: { ...usage.metadata, id: '00000000-0000-4000-8000-000000000002' },
      bouncer_usage_event: { request_id: 'request-2', payload: { spend: 1234 } },
    };
    const messages = [message({ ...usage, extra: 'strip-me' }), message(secondEvent)];
    messages.forEach(msg => {
      msg.timestamp = new Date(timestamp + 1500);
    });
    const work = worker.queue(batch(messages), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(messages[1].ack).not.toHaveBeenCalled();
    expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toEqual([]);
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({
      records: [wireUsage, toUsageRecordWireBody(secondEvent)],
    });
    clock.mockReturnValue(375);
    vi.spyOn(Date, 'now').mockReturnValue(timestamp + 2275);
    pending.resolve(
      Response.json({
        results: [
          {
            status: 'recorded',
            result: {
              usageId: usage.core.id,
              createdAt: usage.core.created_at,
              newMicrodollarsUsed: 1234,
            },
          },
          {
            status: 'duplicate',
            result: {
              usageId: secondEvent.core.id,
              createdAt: secondEvent.core.created_at,
              newMicrodollarsUsed: null,
            },
          },
        ],
      })
    );
    await work;
    expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
    expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith();
    expect(messages.every(msg => msg.retry.mock.calls.length === 0)).toBe(true);
    expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toEqual([
      expect.objectContaining({
        level: 'info',
        outcome: 'recorded',
        queue_action: 'ack',
        usage_id: usage.core.id,
        queue_message_id: messages[0].id,
        delivery_attempts: 1,
        queue_wait_ms: 500,
        event_age_ms: 2275,
        writer_duration_ms: 275,
      }),
      expect.objectContaining({
        level: 'info',
        outcome: 'duplicate',
        queue_action: 'ack',
        usage_id: secondEvent.core.id,
        queue_message_id: messages[1].id,
        delivery_attempts: 1,
        queue_wait_ms: 500,
        event_age_ms: 2275,
        writer_duration_ms: 275,
      }),
    ]);
    expect(logs[0]).not.toHaveBeenCalled();
    expect(logs[2]).not.toHaveBeenCalled();
    expect(fetch.mock.calls[0][1]?.headers).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${WRITER_TEST_TOKEN}`,
      'x-usage-write-source': 'queue',
      'x-vercel-protection-bypass': env.USAGE_WRITER_PROTECTION_BYPASS,
    });
  });

  it.each(['invalid', 'missing_url', 'missing_sts'])(
    'retries %s without a writer call',
    async failure => {
      const { fetch, logs, processingLogs } = setup();
      const msg = message(failure === 'invalid' ? { core: { id: 'sensitive-invalid-id' } } : usage);
      await worker.queue(batch([msg]), {
        ...env,
        ...(failure === 'missing_url' ? { USAGE_WRITER_URL: undefined } : {}),
        ...(failure === 'missing_sts' ? { STS: undefined } : {}),
      });
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(fetch).not.toHaveBeenCalled();
      const outcomes = processingLogs().filter(log => log.event === 'usage_ingest_processing');
      expect(outcomes).toEqual([
        expect.objectContaining({
          level: 'warn',
          batch_id: expect.any(String),
          batch_size: 1,
          handler_entry_at_ms: expect.any(Number),
          queue_action: 'retry',
          reason:
            failure === 'invalid'
              ? 'invalid_event'
              : failure === 'missing_url'
                ? 'missing_config'
                : 'writer_token_unavailable',
        }),
      ]);
      expect(outcomes[0]).not.toHaveProperty('writer_duration_ms');
      if (failure === 'invalid') {
        expect(outcomes[0]).not.toHaveProperty('usage_id');
        expect(outcomes[0]).not.toHaveProperty('event_age_ms');
      }
      expect(JSON.stringify(logs.flatMap(log => log.mock.calls))).not.toContain(
        'sensitive-invalid-id'
      );
    }
  );

  it.each(['not_recorded', 'mismatched', 'malformed', 'unavailable', 'transport', 'timeout'])(
    'retries %s and logs only safe outcomes',
    async failure => {
      const { fetch, logs, processingLogs } = setup();
      vi.spyOn(performance, 'now')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(100)
        .mockReturnValueOnce(140);
      const isTimeout = failure === 'timeout';
      const fetchStarted = Promise.withResolvers<void>();
      if (failure === 'transport') {
        fetch.mockRejectedValue(new Error('sensitive-exception'));
      } else if (isTimeout) {
        fetch.mockImplementation((_url, options) => {
          const signal = options?.signal;
          fetchStarted.resolve();
          return new Promise((_resolve, reject) => {
            if (!signal) {
              reject(new Error('Expected abort signal'));
              return;
            }
            signal.addEventListener('abort', () => reject(new Error('sensitive-exception')), {
              once: true,
            });
          });
        });
      } else
        fetch.mockResolvedValue(
          failure === 'not_recorded'
            ? Response.json({ status: failure, result: null })
            : failure === 'mismatched'
              ? acknowledgement('recorded', 'wrong-id')
              : failure === 'malformed'
                ? Response.json({ secret: WRITER_TEST_TOKEN })
                : new Response('sensitive-response', { status: 500 })
        );
      const msg = message({
        ...usage,
        metadata: { ...usage.metadata, http_user_agent: 'sensitive-prompt' },
        bouncer_usage_event: {
          request_id: 'sensitive-request-id',
          payload: { secret: 'sensitive-bouncer-payload' },
        },
      });
      msg.id = 'queue-36';
      msg.attempts = 3;
      if (isTimeout) {
        await warmWriterToken();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      }
      try {
        const work = Promise.resolve(worker.queue(batch([msg]), env));
        if (isTimeout) {
          await fetchStarted.promise;
          await vi.advanceTimersByTimeAsync(USAGE_WRITER_TIMEOUT_MS);
        }
        await work;
      } finally {
        if (isTimeout) vi.useRealTimers();
      }
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toEqual([
        {
          level: 'warn',
          event: 'usage_ingest_processing',
          queue: 'usage',
          batch_id: expect.any(String),
          batch_size: 1,
          handler_entry_at_ms: expect.any(Number),
          outcome: 'unavailable',
          reason:
            failure === 'not_recorded'
              ? 'not_recorded'
              : failure === 'mismatched' || failure === 'malformed'
                ? 'invalid_response'
                : failure === 'unavailable'
                  ? 'http_error'
                  : failure === 'transport'
                    ? 'request_failed'
                    : 'timeout',
          queue_action: 'retry',
          usage_id: usage.core.id,
          queue_message_id: msg.id,
          delivery_attempts: 3,
          queue_wait_ms: expect.any(Number),
          handler_entry_queue_age_ms: expect.any(Number),
          slot_wait_ms: expect.any(Number),
          retry_class: 'conservative',
          retry_delay_seconds: 60,
          writer_duration_ms: 40,
          event_age_ms: expect.any(Number),
        },
      ]);
      expect(logs[0]).not.toHaveBeenCalled();
      expect(logs[1]).toHaveBeenCalledOnce();
      for (const [value] of logs[1].mock.calls)
        expect(JSON.parse(String(value)).event).toBe('usage_ingest_handler_entry');
      expect(logs[2].mock.invocationCallOrder.at(-1)).toBeLessThan(
        msg.retry.mock.invocationCallOrder[0]
      );
      const serialized = JSON.stringify(logs.flatMap(log => log.mock.calls));
      for (const sensitive of [
        WRITER_TEST_TOKEN,
        env.USAGE_WRITER_PROTECTION_BYPASS,
        env.USAGE_WRITER_URL,
        'sensitive-exception',
        'sensitive-response',
        'sensitive-prompt',
        'sensitive-request-id',
        'sensitive-bouncer-payload',
      ])
        expect(serialized).not.toContain(sensitive);
    }
  );

  it('does not short-circuit sibling messages for a class-only 429', async () => {
    const { fetch, processingLogs } = setup();
    const pending = Promise.withResolvers<Response>();
    const heldBody = {
      ...usage,
      core: { ...usage.core, id: '00000000-0000-4000-8000-000000000001' },
    };
    const classOnly = message(enkryptMessage);
    const held = { ...message(heldBody), id: 'queue-2' };
    const sibling = { ...message(exaMessage), id: 'queue-3' };
    const enkryptUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
    const exaUrl = 'http://127.0.0.1:8799/api/internal/exa-usage/record';
    fetch.mockImplementation(async (url, options) => {
      if (url === enkryptUrl) {
        return Response.json(
          { error: 'Usage writer overloaded', reason: 'queue_limit' },
          { status: 429, headers: { 'x-usage-class-limit': 'non_llm' } }
        );
      }
      if (url === exaUrl) return Response.json({ status: 'recorded', usageId: exaRecord.id });
      const body = JSON.parse(options?.body as string);
      expect(body.core.id).toBe(heldBody.core.id);
      return pending.promise;
    });
    const work = worker.queue(batch([classOnly, held, sibling]), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    pending.resolve(acknowledgement('recorded', heldBody.core.id));
    await work;
    expect(classOnly.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 1 });
    expect(classOnly.ack).not.toHaveBeenCalled();
    expect(held.ack).toHaveBeenCalledExactlyOnceWith();
    expect(sibling.ack).toHaveBeenCalledExactlyOnceWith();
    expect(sibling.retry).not.toHaveBeenCalled();
    const classOutcome = processingLogs().find(
      log => log.event === 'usage_ingest_processing' && log.queue_message_id === classOnly.id
    );
    expect(classOutcome).toMatchObject({
      reason: 'http_error',
      queue_action: 'retry',
      writer_status: 429,
    });
    expect(classOutcome).not.toHaveProperty('invocation_failure');
  });

  it.each([429, 503])(
    'short-circuits remaining endpoints after writer HTTP %s and settles in-flight writes',
    async status => {
      const { fetch, logs, processingLogs } = setup();
      const enkryptUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
      const inFlight = Promise.withResolvers<Response>();
      fetch.mockImplementation(async url => {
        if (url === env.USAGE_WRITER_URL) return inFlight.promise;
        if (url === enkryptUrl) return new Response('sensitive-response', { status });
        throw new Error('unexpected writer call');
      });
      const messages = [
        message(usage),
        { ...message(enkryptMessage), id: 'queue-2' },
        { ...message(exaMessage), id: 'queue-3' },
      ];
      const input = batch(messages);
      let finished = false;
      const work = Promise.resolve(worker.queue(input, env)).then(
        () => {
          finished = true;
          return undefined;
        },
        error => {
          finished = true;
          return error;
        }
      );
      await vi.waitFor(() =>
        expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
      );
      expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(finished).toBe(false);
      expect(messages[0].ack).not.toHaveBeenCalled();
      inFlight.resolve(acknowledgement('recorded', usage.core.id));
      const failure = await work;
      expect(failure).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
      expect(failure).not.toHaveProperty('cause');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(credentialTest.calls).toBe(2);
      expect(fetch.mock.calls.map(([, options]) => JSON.parse(options?.body as string))).toEqual([
        wireUsage,
        enkryptRecord,
      ]);
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[0].retry).not.toHaveBeenCalled();
      expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(messages[1].ack).not.toHaveBeenCalled();
      expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(messages[2].ack).not.toHaveBeenCalled();
      const outcome = processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_id === exaRecord.id
      );
      expect(outcome).toMatchObject({
        level: 'warn',
        outcome: 'unavailable',
        reason: 'batch_overloaded',
        queue_action: 'retry',
        retry_class: 'conservative',
        retry_delay_seconds: 60,
      });
      expect(outcome).not.toHaveProperty('writer_duration_ms');
      expect(outcome).not.toHaveProperty('writer_status');
      expect(outcome).not.toHaveProperty('invocation_failure');
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === enkryptRecord.id
        )
      ).toMatchObject({
        reason: 'http_error',
        writer_status: status,
        invocation_failure: 'writer_overloaded',
      });
      expect(input.ackAll).not.toHaveBeenCalled();
      expect(input.retryAll).not.toHaveBeenCalled();
      const serialized = JSON.stringify(logs.flatMap(log => log.mock.calls));
      for (const sensitive of [
        WRITER_TEST_TOKEN,
        env.USAGE_WRITER_PROTECTION_BYPASS,
        env.USAGE_WRITER_URL,
        'sensitive-response',
        usage.metadata.http_user_agent,
      ]) {
        expect(serialized).not.toContain(sensitive);
      }
    }
  );

  it.each([301, 400, 401, 403, 408, 500, 502, 504])(
    'retries HTTP %s without labelling it overload or failing the invocation',
    async status => {
      const { fetch, processingLogs } = setup();
      fetch.mockResolvedValue(new Response(null, { status }));
      const msg = message();
      await expect(worker.queue(batch([msg]), env)).resolves.toBeUndefined();
      expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(msg.ack).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
      const [outcome] = processingLogs().filter(log => log.event === 'usage_ingest_processing');
      expect(outcome).toMatchObject({ reason: 'http_error', queue_action: 'retry' });
      expect(outcome).not.toHaveProperty('invocation_failure');
      expect(outcome).not.toHaveProperty('writer_status');
    }
  );

  it('clamps processing event age to zero when the event clock is ahead', async () => {
    const { fetch, processingLogs } = setup();
    vi.spyOn(Date, 'now').mockReturnValue(0);
    fetch.mockResolvedValue(acknowledgement());
    await worker.queue(batch([message()]), env);
    expect(processingLogs().find(log => log.event === 'usage_ingest_processing').event_age_ms).toBe(
      0
    );
  });

  it('keeps ACKs on logging failure', async () => {
    const { fetch, logs } = setup();
    fetch.mockResolvedValue(
      Response.json({
        results: [
          {
            status: 'recorded',
            result: {
              usageId: usage.core.id,
              createdAt: usage.core.created_at,
              newMicrodollarsUsed: 1234,
            },
          },
          {
            status: 'recorded',
            result: {
              usageId: usage.core.id,
              createdAt: usage.core.created_at,
              newMicrodollarsUsed: 1234,
            },
          },
        ],
      })
    );
    logs[1].mockImplementation(value => {
      if (String(value).startsWith('{')) throw new Error('synthetic logging failure');
    });
    const messages = [message(), message()];
    await expect(worker.queue(batch(messages), env)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
    }
  });
});

describe('bounded parallel usage processing', () => {
  function events(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ...usage,
      core: {
        ...usage.core,
        id: `00000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
      },
    }));
  }
  it('caps outstanding writes at two with out-of-order completion', async () => {
    const { fetch, processingLogs } = setup();
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const responses = [0, 1, 2].map(() => Promise.withResolvers<Response>());
    let active = 0;
    let peak = 0;
    fetch.mockImplementation(() => {
      const index = fetch.mock.calls.length - 1;
      peak = Math.max(peak, ++active);
      return responses[index].promise.finally(() => active--);
    });
    const messages = [message(usage), message(enkryptMessage), message(exaMessage)];
    const input = batch(messages);
    let finished = false;
    const work = Promise.resolve(worker.queue(input, env)).then(() => {
      finished = true;
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(messages.every(msg => msg.ack.mock.calls.length === 0)).toBe(true);
    // Leave the first writer pending while the other slot drains the remaining endpoint.
    responses[1].resolve(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    await vi.waitFor(() => expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith());
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(messages[2].ack).not.toHaveBeenCalled();
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(finished).toBe(false);
    responses[2].resolve(Response.json({ status: 'recorded', usageId: exaRecord.id }));
    await vi.waitFor(() => expect(messages[2].ack).toHaveBeenCalledExactlyOnceWith());
    expect(finished).toBe(false);
    responses[0].resolve(acknowledgement('recorded', usage.core.id));
    await work;
    expect(peak).toBe(2);
    expect(active).toBe(0);
    expect(finished).toBe(true);
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
    }
    const entries = processingLogs().filter(log => log.event === 'usage_ingest_handler_entry');
    const outcomes = processingLogs().filter(log => log.event === 'usage_ingest_processing');
    expect(entries).toHaveLength(3);
    expect(outcomes).toHaveLength(3);
    expect(new Set(entries.map(log => log.batch_id)).size).toBe(1);
    expect(entries[0].batch_id).toEqual(expect.any(String));
    expect(entries.map(log => log.handler_entry_at_ms)).toEqual([10_000, 10_000, 10_000]);
    for (const log of [...entries, ...outcomes]) {
      expect(log).toMatchObject({
        queue: input.queue,
        batch_id: entries[0].batch_id,
        batch_size: 3,
        handler_entry_at_ms: 10_000,
      });
    }
    expect(input.ackAll).not.toHaveBeenCalled();
    expect(input.retryAll).not.toHaveBeenCalled();
  });

  it.each([429, 503])(
    'short-circuits a peer slot whose credential resolves after HTTP %s overload',
    async status => {
      const { fetch, processingLogs } = setup();
      const credentialGate = Promise.withResolvers<void>();
      credentialTest.onCall = async call => {
        if (call === 2) await credentialGate.promise;
      };
      fetch.mockImplementation(async url => {
        if (url === env.USAGE_WRITER_URL) return new Response(null, { status });
        throw new Error('unexpected writer call');
      });
      const messages = [
        { ...message(usage), id: 'queue-0' },
        { ...message(enkryptMessage), id: 'queue-1' },
        { ...message(exaMessage), id: 'queue-2' },
      ];
      let finished = false;
      const work = Promise.resolve(worker.queue(batch(messages), env)).then(
        () => {
          finished = true;
          return undefined;
        },
        error => {
          finished = true;
          return error;
        }
      );
      // The first slot signals overload and drains the queue while the second slot awaits its
      // credential. Only two credential reads happen: the peer in flight and the first slot.
      await vi.waitFor(() =>
        expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
      );
      expect(credentialTest.calls).toBe(2);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(messages[1].retry).not.toHaveBeenCalled();
      expect(finished).toBe(false);
      credentialGate.resolve();
      const failure = await work;
      expect(failure).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
      expect(failure).not.toHaveProperty('cause');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(credentialTest.calls).toBe(2);
      for (const each of messages) {
        expect(each.ack).not.toHaveBeenCalled();
        expect(each.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      }
      for (const [usageId, kind] of [
        [enkryptRecord.id, 'enkrypt'],
        [exaRecord.id, 'exa'],
      ] as const) {
        expect(
          processingLogs().find(
            log => log.event === 'usage_ingest_processing' && log.usage_id === usageId
          )
        ).toMatchObject({
          outcome: 'unavailable',
          reason: 'batch_overloaded',
          queue_action: 'retry',
          retry_class: 'conservative',
        });
        expect(kind).toBeDefined();
      }
    }
  );

  it.each([429, 503])(
    'waits for all dispositions before rejecting concurrent HTTP %s overload',
    async status => {
      const { fetch, processingLogs } = setup();
      const enkryptUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
      const pending = Promise.withResolvers<Response>();
      fetch.mockImplementation(async url => {
        if (url === env.USAGE_WRITER_URL) return pending.promise;
        if (url === enkryptUrl) return new Response(null, { status });
        throw new Error('unexpected writer call');
      });
      const messages = [
        { ...message(usage), id: 'queue-0' },
        { ...message(enkryptMessage), id: 'queue-1' },
        { ...message({ kind: 'other_usage' }), id: 'queue-2' },
        { ...message(null), id: 'queue-3' },
        { ...message(exaMessage), id: 'queue-4' },
      ];
      const input = batch(messages);
      let finished = false;
      const work = Promise.resolve(worker.queue(input, env)).then(
        () => {
          finished = true;
          return undefined;
        },
        error => {
          finished = true;
          return error;
        }
      );
      await vi.waitFor(() =>
        expect(messages[4].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
      );
      expect(finished).toBe(false);
      expect(messages[0].ack).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      pending.resolve(acknowledgement('recorded', usage.core.id));
      const failure = await work;
      expect(failure).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
      expect(failure).not.toHaveProperty('cause');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[0].retry).not.toHaveBeenCalled();
      for (const index of [1, 2, 3, 4]) {
        expect(messages[index].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
        expect(messages[index].ack).not.toHaveBeenCalled();
      }
      expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toHaveLength(
        5
      );
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.queue_message_id === 'queue-2'
        )
      ).toMatchObject({ reason: 'unsupported_kind', queue_action: 'retry' });
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.queue_message_id === 'queue-3'
        )
      ).toMatchObject({ reason: 'invalid_event', queue_action: 'retry' });
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.queue_message_id === 'queue-4'
        )
      ).toMatchObject({
        reason: 'batch_overloaded',
        queue_action: 'retry',
        retry_class: 'conservative',
      });
      expect(processingLogs().filter(log => log.invocation_failure)).toEqual([
        expect.objectContaining({ writer_status: status, invocation_failure: 'writer_overloaded' }),
      ]);
      expect(input.ackAll).not.toHaveBeenCalled();
      expect(input.retryAll).not.toHaveBeenCalled();
    }
  );

  it('waits for a pending peer after an unexpected throw, retries it once and continues later messages', async () => {
    const { fetch } = setup();
    const inputEvents = events(3);
    const pending = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(pending.promise);
    const messages = inputEvents.map(event => message(event));
    const failure = new Error('synthetic processing failure');
    Object.defineProperty(messages[1], 'timestamp', {
      get() {
        throw failure;
      },
    });
    let finished = false;
    const work = Promise.resolve(worker.queue(batch(messages), env)).catch(error => {
      finished = true;
      return error;
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith();
    expect(messages[1].ack).not.toHaveBeenCalled();
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(messages[2].ack).not.toHaveBeenCalled();
    expect(finished).toBe(false);
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({
      records: [toUsageRecordWireBody(inputEvents[0]), toUsageRecordWireBody(inputEvents[2])],
    });
    pending.resolve(
      Response.json({
        results: [
          {
            status: 'recorded',
            result: {
              usageId: inputEvents[0].core.id,
              createdAt: inputEvents[0].core.created_at,
              newMicrodollarsUsed: 1234,
            },
          },
          {
            status: 'duplicate',
            result: {
              usageId: inputEvents[2].core.id,
              createdAt: inputEvents[2].core.created_at,
              newMicrodollarsUsed: null,
            },
          },
        ],
      })
    );
    expect(await work).toBe(failure);
    for (const index of [0, 2]) {
      expect(messages[index].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[index].retry).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('preserves attempted dispositions when a queue method throws and completes later messages', async () => {
    const { fetch } = setup();
    fetch.mockResolvedValue(
      Response.json({
        results: [0, 1, 2].map(() => ({
          status: 'recorded',
          result: {
            usageId: usage.core.id,
            createdAt: usage.core.created_at,
            newMicrodollarsUsed: 1234,
          },
        })),
      })
    );
    const messages = [message(), message(), message()];
    messages[0].ack.mockImplementation(() => {
      throw new Error('ack failed');
    });
    await expect(worker.queue(batch(messages), env)).rejects.toThrow('ack failed');
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('completes an empty batch without writer calls', async () => {
    const { fetch } = setup();
    await worker.queue(batch([]), env);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('overload with simultaneous unexpected processing or disposition failure', () => {
  it.each(
    [429, 503].flatMap(status => ['processing', 'disposition'].map(origin => ({ status, origin })))
  )(
    'retains HTTP $status and the first $origin error after all items settle',
    async ({ status, origin }) => {
      const { fetch } = setup();
      const enkryptUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
      const first = Promise.withResolvers<Response>();
      fetch.mockImplementation(async url => {
        if (url === env.USAGE_WRITER_URL) return first.promise;
        if (url === enkryptUrl) return new Response(null, { status });
        throw new Error('unexpected writer call');
      });
      const messages = [
        { ...message(usage), id: 'queue-0' },
        { ...message(enkryptMessage), id: 'queue-1' },
        { ...message(exaMessage), id: 'queue-2' },
        { ...message({ kind: 'other_usage' }), id: 'queue-3' },
      ];
      const unexpected = new Error(`synthetic ${origin} failure`);
      if (origin === 'processing')
        Object.defineProperty(messages[3], 'timestamp', {
          get() {
            throw unexpected;
          },
        });
      else
        messages[3].retry.mockImplementation(() => {
          throw unexpected;
        });
      const input = batch(messages);
      let finished = false;
      const work = Promise.resolve(worker.queue(input, env)).then(
        () => {
          finished = true;
          return undefined;
        },
        error => {
          finished = true;
          return error;
        }
      );
      await vi.waitFor(() =>
        expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
      );
      expect(finished).toBe(false);
      expect(messages[0].ack).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      first.resolve(acknowledgement('recorded', usage.core.id));
      const failure = await work;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe('Usage writer overloaded (HTTP 429/503); unexpected errors: 1');
      expect(failure.cause).toBe(unexpected);
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[0].retry).not.toHaveBeenCalled();
      expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(messages[1].ack).not.toHaveBeenCalled();
      expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(messages[2].ack).not.toHaveBeenCalled();
      if (origin === 'processing') {
        expect(messages[3].retry).toHaveBeenCalledExactlyOnceWith();
      } else {
        expect(messages[3].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      }
      expect(messages[3].ack).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(input.ackAll).not.toHaveBeenCalled();
      expect(input.retryAll).not.toHaveBeenCalled();
    }
  );

  it('propagates the original unexpected error without overload', async () => {
    const { fetch } = setup();
    fetch.mockResolvedValue(
      Response.json({
        results: [0, 1].map(() => ({
          status: 'recorded',
          result: {
            usageId: usage.core.id,
            createdAt: usage.core.created_at,
            newMicrodollarsUsed: 1234,
          },
        })),
      })
    );
    const unexpected = new Error('synthetic processing failure');
    const messages = [message(), message(), message()];
    Object.defineProperty(messages[1], 'timestamp', {
      get() {
        throw unexpected;
      },
    });
    const input = batch(messages);
    const failure = await Promise.resolve(worker.queue(input, env)).catch(error => error);
    expect(failure).toBe(unexpected);
    expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith();
    expect(messages[1].ack).not.toHaveBeenCalled();
    for (const index of [0, 2]) {
      expect(messages[index].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[index].retry).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.ackAll).not.toHaveBeenCalled();
    expect(input.retryAll).not.toHaveBeenCalled();
  });
});

describe('native retry classification and launch budget', () => {
  it.each(['mismatched', 'timeout', 'malformed'] as const)(
    'settles grouped endpoints with classified retries and an ambiguous %s',
    async failure => {
      const { fetch, processingLogs } = setup();
      const firstEvent = {
        ...usage,
        core: { ...usage.core, id: '00000000-0000-4000-8000-000000000003' },
      };
      const secondEvent = {
        ...usage,
        core: { ...usage.core, id: '00000000-0000-4000-8000-000000000001' },
      };
      const enkryptUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
      const exaUrl = 'http://127.0.0.1:8799/api/internal/exa-usage/record';
      let llmCalls = 0;
      let exaCalls = 0;
      const exaStarted = Promise.withResolvers<void>();
      fetch.mockImplementation(async (url, options) => {
        if (url === env.USAGE_WRITER_URL) {
          llmCalls++;
          const body = JSON.parse(options?.body as string) as {
            records: { core: { id: string } }[];
          };
          return Response.json({
            results: body.records.map((record, index) => ({
              status: index === 0 ? 'duplicate' : 'recorded',
              result: {
                usageId: record.core.id,
                createdAt: usage.core.created_at,
                newMicrodollarsUsed: 1234,
              },
            })),
          });
        }
        if (url === enkryptUrl) {
          await exaStarted.promise;
          return Response.json(
            { error: 'Usage writer overloaded', reason: 'pool_busy' },
            { status: 429 }
          );
        }
        expect(url).toBe(exaUrl);
        exaCalls++;
        exaStarted.resolve();
        if (failure === 'timeout') {
          const signal = options?.signal;
          if (!signal) throw new Error('Expected abort signal');
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return failure === 'malformed'
          ? Response.json({ secret: 'sensitive-response' })
          : Response.json({ status: 'recorded', usageId: 'wrong-id' });
      });
      const isTimeout = failure === 'timeout';
      const messages = [
        { ...message(firstEvent), id: 'queue-0' },
        { ...message(enkryptMessage), id: 'queue-1', attempts: 3 },
        { ...message(exaMessage), id: 'queue-2' },
        { ...message(secondEvent), id: 'queue-3' },
      ];
      if (isTimeout) {
        await warmWriterToken();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      }
      let result: unknown;
      try {
        const work = Promise.resolve(worker.queue(batch(messages), env)).catch(error => error);
        if (isTimeout) {
          await exaStarted.promise;
          await vi.advanceTimersByTimeAsync(USAGE_WRITER_TIMEOUT_MS);
        }
        result = await work;
      } finally {
        if (isTimeout) vi.useRealTimers();
      }
      expect(result).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
      expect(llmCalls).toBe(1);
      expect(exaCalls).toBe(1);
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[3].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 4 });
      expect(messages[1].ack).not.toHaveBeenCalled();
      expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(messages[2].ack).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === enkryptRecord.id
        )
      ).toMatchObject({
        retry_class: 'admission',
        admission_reason: 'pool_busy',
        retry_delay_seconds: 4,
      });
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === exaRecord.id
        )
      ).toMatchObject({
        reason: failure === 'timeout' ? 'timeout' : 'invalid_response',
        retry_class: 'conservative',
      });
    }
  );

  it.each([659_999, 660_000, 660_001])(
    'requires at least180 seconds remaining at elapsed %s',
    async elapsed => {
      const { fetch, processingLogs } = setup();
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const exaUrl = 'http://127.0.0.1:8799/api/internal/exa-usage/record';
      fetch.mockImplementation(async url => {
        now = elapsed;
        if (url === exaUrl) return Response.json({ status: 'recorded', usageId: exaRecord.id });
        return acknowledgement();
      });
      const messages = [message(usage), message(exaMessage)];
      await worker.queue(batch(messages), env);
      const launched = elapsed <= 660_000;
      expect(fetch).toHaveBeenCalledTimes(launched ? 2 : 1);
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      if (launched) expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith();
      else {
        expect(messages[1].ack).not.toHaveBeenCalled();
        expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
        expect(
          processingLogs().find(
            log => log.event === 'usage_ingest_processing' && log.usage_id === exaRecord.id
          )
        ).toMatchObject({
          reason: 'invocation_budget',
          retry_class: 'conservative',
        });
        expect(
          processingLogs().find(
            log => log.event === 'usage_ingest_processing' && log.usage_id === exaRecord.id
          )
        ).not.toHaveProperty('writer_duration_ms');
      }
    }
  );

  it('stops launching a later chunk after the invocation budget without shortening HTTP timeout', async () => {
    const { fetch, processingLogs } = setup();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    fetch.mockImplementation(async (_url, options) => {
      const body = JSON.parse(options?.body as string) as {
        records?: { core: { id: string } }[];
      };
      now = 700_000;
      return Response.json({
        results: (body.records ?? []).map(record => ({
          status: 'recorded',
          result: {
            usageId: record.core.id,
            createdAt: usage.core.created_at,
            newMicrodollarsUsed: 1234,
          },
        })),
      });
    });
    const messages = Array.from({ length: 33 }, (_, index) => {
      const id = `00000000-0000-4000-8000-000000000${String(index).padStart(3, '0')}`;
      return {
        ...message({
          ...usage,
          core: { ...usage.core, id },
          metadata: { ...usage.metadata, id },
        }),
        id: `queue-${index}`,
      };
    });
    await worker.queue(batch(messages), env);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      timeout.mock.calls.filter(([, delay]) => delay === USAGE_WRITER_TIMEOUT_MS)
    ).toHaveLength(1);
    expect(now).toBe(700_000);
    for (const msg of messages.slice(0, 32)) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    }
    expect(messages[32].ack).not.toHaveBeenCalled();
    expect(messages[32].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(
      processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.queue_message_id === 'queue-32'
      )
    ).toMatchObject({ reason: 'invocation_budget', retry_class: 'conservative' });
  });

  it('keeps slow successes across endpoints with no retries or local extra calls', async () => {
    const { fetch } = setup();
    const pending = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
    fetch.mockImplementation(() => pending[fetch.mock.calls.length - 1].promise);
    const messages = [message(usage), message(enkryptMessage), message(exaMessage)];
    const work = worker.queue(batch(messages), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    pending[0].resolve(acknowledgement());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    pending[1].resolve(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    pending[2].resolve(Response.json({ status: 'recorded', usageId: exaRecord.id }));
    await work;
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
    }
  });
});

describe('tagged Enkrypt usage messages', () => {
  const enkryptWriterUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
  const enkryptAcknowledgement = (status = 'recorded', usageId = enkryptRecord.id) =>
    Response.json({ status, usageId });
  const outcomes = (logs: ReturnType<typeof setup>['processingLogs']) =>
    logs().filter(log => log.event === 'usage_ingest_processing');
  const syntheticRecords = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...enkryptRecord,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      microdollarUsageId: `00000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`,
    }));
  const batchBody = (records: unknown[]) => ({
    kind: 'enkrypt_usage_batch',
    v: 1,
    record: { records },
  });
  function expectNoRecordValues(logs: ReturnType<typeof setup>['logs']) {
    const logged = JSON.stringify(logs.flatMap(log => log.mock.calls));
    for (const value of [
      enkryptRecord.kiloUserId,
      enkryptRecord.sessionId,
      enkryptRecord.organizationId,
      enkryptRecord.occurredAt,
      WRITER_TEST_TOKEN,
    ])
      if (value) expect(logged).not.toContain(value);
  }

  it.each(['recorded', 'duplicate'])(
    'posts the record to the Enkrypt writer as a queue write and ACKs %s',
    async status => {
      const { fetch, logs, processingLogs } = setup();
      fetch.mockResolvedValue(enkryptAcknowledgement(status));
      const msg = message(enkryptMessage);
      await worker.queue(batch([msg]), env);
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledExactlyOnceWith(enkryptWriterUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${WRITER_TEST_TOKEN}`,
          'x-usage-write-source': 'queue',
          'x-vercel-protection-bypass': env.USAGE_WRITER_PROTECTION_BYPASS,
        },
        body: JSON.stringify(enkryptRecord),
        signal: expect.any(AbortSignal),
      });
      expect(
        processingLogs().find(log => log.event === 'usage_ingest_handler_entry')
      ).toMatchObject({ usage_id: enkryptRecord.id, usage_kind: 'enkrypt_usage' });
      expect(outcomes(processingLogs)).toEqual([
        expect.objectContaining({
          level: 'info',
          outcome: status,
          queue_action: 'ack',
          usage_id: enkryptRecord.id,
          usage_kind: 'enkrypt_usage',
          writer_duration_ms: expect.any(Number),
        }),
      ]);
      expect(outcomes(processingLogs)[0]).not.toHaveProperty('event_age_ms');
      expectNoRecordValues(logs);
    }
  );

  it('posts a batch message to the Enkrypt writer in one request and ACKs it', async () => {
    const { fetch, logs, processingLogs } = setup();
    const second = {
      ...enkryptRecord,
      id: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
      microdollarUsageId: '2a3b4c5d-6e7f-4081-92a3-b4c5d6e7f809',
    };
    const batchMessage = {
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, second] },
    };
    fetch.mockResolvedValue(
      Response.json({
        results: [
          { status: 'recorded', usageId: enkryptRecord.id },
          { status: 'duplicate', usageId: second.id },
        ],
      })
    );
    const msg = message(batchMessage);
    await worker.queue(batch([msg]), env);
    expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(enkryptWriterUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${WRITER_TEST_TOKEN}`,
        'x-usage-write-source': 'queue',
        'x-vercel-protection-bypass': env.USAGE_WRITER_PROTECTION_BYPASS,
      },
      body: JSON.stringify({ records: [enkryptRecord, second] }),
      signal: expect.any(AbortSignal),
    });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        level: 'info',
        outcome: 'recorded',
        queue_action: 'ack',
        usage_id: enkryptRecord.id,
        usage_kind: 'enkrypt_usage_batch',
      }),
    ]);
    expectNoRecordValues(logs);
  });

  it('falls back to single writes when a writer predating batches rejects the batch with 400', async () => {
    const { fetch } = setup();
    const second = {
      ...enkryptRecord,
      id: '5c6d7e8f-9012-4a3b-8c4d-5e6f7a8b9c0d',
      microdollarUsageId: '6d7e8f90-1234-4b5c-9d6e-7f8a9b0c1d2e',
    };
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      return Response.json({ status: 'recorded', usageId: body.id });
    });
    const msg = message({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, second] },
    });
    await worker.queue(batch([msg]), env);
    expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.slice(1).map(([, init]) => init?.body)).toEqual([
      JSON.stringify(enkryptRecord),
      JSON.stringify(second),
    ]);
  });

  it('replays batch fallback singles sequentially and prefers a later overload signal', async () => {
    const { fetch, processingLogs } = setup();
    const second = {
      ...enkryptRecord,
      id: '5c6d7e8f-9012-4a3b-8c4d-5e6f7a8b9c0d',
      microdollarUsageId: '6d7e8f90-1234-4b5c-9d6e-7f8a9b0c1d2e',
    };
    const third = {
      ...enkryptRecord,
      id: '7e8f9012-3456-4c5d-8e9f-0a1b2c3d4e5f',
      microdollarUsageId: '8f901234-5678-4d5e-9f0a-1b2c3d4e5f60',
    };
    let active = 0;
    let maxActive = 0;
    let singleCalls = 0;
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      singleCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active -= 1;
      if (singleCalls === 1) return new Response(null, { status: 500 });
      if (singleCalls === 2) return new Response(null, { status: 503 });
      return Response.json({ status: 'recorded', usageId: body.id });
    });
    const msg = message({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, second, third] },
    });

    await expect(worker.queue(batch([msg]), env)).rejects.toThrow(
      'Usage writer overloaded (HTTP 429/503)'
    );

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(singleCalls).toBe(2);
    expect(maxActive).toBe(1);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        outcome: 'unavailable',
        reason: 'http_error',
        queue_action: 'retry',
        writer_status: 503,
        invocation_failure: 'writer_overloaded',
        usage_kind: 'enkrypt_usage_batch',
      }),
    ]);
  });

  it('short-circuits fallback singles after a generic HTTP 429 overload', async () => {
    const { fetch, processingLogs } = setup();
    let singleCalls = 0;
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      singleCalls += 1;
      if (singleCalls === 1) return new Response(null, { status: 429 });
      throw new Error('unexpected fallback single');
    });
    const msg = message({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, syntheticRecords(1)[0]] },
    });

    await expect(worker.queue(batch([msg]), env)).rejects.toThrow(
      'Usage writer overloaded (HTTP 429/503)'
    );

    expect(singleCalls).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        outcome: 'unavailable',
        reason: 'http_error',
        writer_status: 429,
        invocation_failure: 'writer_overloaded',
      }),
    ]);
  });

  it('prefers a fallback single admission rejection over an earlier generic failure', async () => {
    const { fetch, processingLogs } = setup();
    const second = {
      ...enkryptRecord,
      id: '5c6d7e8f-9012-4a3b-8c4d-5e6f7a8b9c0d',
      microdollarUsageId: '6d7e8f90-1234-4b5c-9d6e-7f8a9b0c1d2e',
    };
    let singleCalls = 0;
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      singleCalls += 1;
      if (singleCalls === 1) return new Response(null, { status: 500 });
      return Response.json(
        { error: 'Usage writer overloaded', reason: 'queue_limit' },
        { status: 429, headers: { 'x-usage-class-limit': 'non_llm' } }
      );
    });
    const msg = message({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, second] },
    });

    await worker.queue(batch([msg]), env);

    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 1 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        outcome: 'unavailable',
        reason: 'http_error',
        queue_action: 'retry',
        retry_class: 'admission',
        admission_reason: 'queue_limit',
        writer_status: 429,
        usage_kind: 'enkrypt_usage_batch',
      }),
    ]);
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('invocation_failure');
  });

  it.each([659_999, 660_000, 660_001])(
    'checks the launch budget before each fallback single at %s ms',
    async elapsed => {
      const { fetch, processingLogs } = setup();
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      fetch.mockImplementation(async (_url, init) => {
        if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
        const body = JSON.parse(init.body) as { records?: unknown; id?: string };
        if (body.records !== undefined) {
          now = elapsed;
          return new Response(null, { status: 400 });
        }
        return enkryptAcknowledgement('recorded', body.id);
      });
      const msg = message(batchBody(syntheticRecords(1)));
      await worker.queue(batch([msg]), env);
      const launched = elapsed <= 660_000;
      expect(fetch).toHaveBeenCalledTimes(launched ? 2 : 1);
      expect(credentialTest.calls).toBe(launched ? 2 : 1);
      if (launched) {
        expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
        expect(msg.retry).not.toHaveBeenCalled();
      } else {
        expect(msg.ack).not.toHaveBeenCalled();
        expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
        expect(outcomes(processingLogs).at(-1)).toMatchObject({
          reason: 'invocation_budget',
          queue_action: 'retry',
        });
      }
    }
  );
  it('bounds a 32-record fallback budget and replays the batch idempotently on retry', async () => {
    const { fetch, processingLogs } = setup();
    const records = syntheticRecords(32);
    let now = 0;
    let advanceMs = 40_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const committed = new Set<string>();
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      now += advanceMs;
      const status = committed.has(body.id ?? '') ? 'duplicate' : 'recorded';
      committed.add(body.id ?? '');
      return enkryptAcknowledgement(status, body.id);
    });
    const first = message(batchBody(records));
    await worker.queue(batch([first]), env);
    expect(first.ack).not.toHaveBeenCalled();
    expect(first.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(fetch).toHaveBeenCalledTimes(18);
    expect(committed.size).toBe(17);
    expect(outcomes(processingLogs).at(-1)).toMatchObject({
      reason: 'invocation_budget',
      queue_action: 'retry',
    });

    now = 0;
    advanceMs = 0;
    const retried = message(batchBody(records));
    await worker.queue(batch([retried]), env);
    expect(retried.ack).toHaveBeenCalledExactlyOnceWith();
    expect(retried.retry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(18 + 33);
    expect(committed.size).toBe(32);
    const replayBodies = fetch.mock.calls
      .slice(18 + 1)
      .map(([, init]) => JSON.parse(init?.body as string));
    expect(replayBodies).toEqual(records);
  });
  it('refreshes the STS token before fallback singles after the 300s token TTL', async () => {
    const { fetch } = setup();
    let now = 1_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let mintCalls = 0;
    const tokenEnv = {
      ...env,
      STS: {
        mintTokens: async (request: MintRequest): Promise<MintResult> => {
          mintCalls += 1;
          return {
            status: 'ok',
            tokens: request.tokens.map(({ audience, scope }) => ({
              status: 'issued' as const,
              audience,
              scope,
              token: `synthetic.record.token.${mintCalls}`,
              jti: `synthetic-test-token-${mintCalls}`,
              expiresAt: Math.floor(now / 1000) + 300,
            })),
          };
        },
      },
    } as unknown as Env;
    const records = syntheticRecords(3);
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      now += 140_000;
      return enkryptAcknowledgement('recorded', body.id);
    });
    const msg = message(batchBody(records));
    await worker.queue(batch([msg]), tokenEnv);
    expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    expect(mintCalls).toBe(2);
    expect(
      fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))
    ).toEqual([
      'Bearer synthetic.record.token.1',
      'Bearer synthetic.record.token.1',
      'Bearer synthetic.record.token.1',
      'Bearer synthetic.record.token.2',
    ]);
  });
  it('stops fallback singles after a slow credential refresh spends the launch budget', async () => {
    const { fetch, processingLogs } = setup();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    credentialTest.onCall = async call => {
      if (call === 2) now = 700_000;
    };
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      return enkryptAcknowledgement('recorded', body.id);
    });
    const msg = message(batchBody(syntheticRecords(2)));
    await worker.queue(batch([msg]), env);
    expect(credentialTest.calls).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs).at(-1)).toMatchObject({ reason: 'invocation_budget' });
  });
  it('stops fallback singles when a refreshed credential becomes unavailable', async () => {
    const { fetch, processingLogs } = setup();
    let now = 1_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let mintCalls = 0;
    const tokenEnv = {
      ...env,
      STS: {
        mintTokens: async (request: MintRequest): Promise<MintResult> => {
          mintCalls += 1;
          if (mintCalls === 1) {
            return {
              status: 'ok',
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued' as const,
                audience,
                scope,
                token: 'synthetic.record.token.1',
                jti: 'synthetic-test-token-1',
                expiresAt: Math.floor(now / 1000) + 300,
              })),
            };
          }
          return {
            status: 'ok',
            tokens: request.tokens.map(({ audience, scope }) => ({
              status: 'denied' as const,
              audience,
              scope,
              reason: 'scope_not_allowed' as const,
            })),
          };
        },
      },
    } as unknown as Env;
    const records = syntheticRecords(2);
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      now += 280_000;
      return enkryptAcknowledgement('recorded', body.id);
    });
    const msg = message(batchBody(records));
    await worker.queue(batch([msg]), tokenEnv);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs).at(-1)).toMatchObject({
      reason: 'writer_token_unavailable',
      queue_action: 'retry',
    });
  });
  it('preserves an earlier fallback writer failure when the launch budget is spent', async () => {
    const { fetch, processingLogs } = setup();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    let singleCalls = 0;
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      singleCalls += 1;
      now += 700_000;
      if (singleCalls === 1) return new Response(null, { status: 503 });
      return enkryptAcknowledgement('recorded', body.id);
    });
    const msg = message(batchBody(syntheticRecords(2)));
    await expect(worker.queue(batch([msg]), env)).rejects.toThrow(
      'Usage writer overloaded (HTTP 429/503)'
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs).at(-1)).toMatchObject({
      reason: 'http_error',
      writer_status: 503,
      invocation_failure: 'writer_overloaded',
    });
  });
  it('stops fallback singles when a peer slot marks the batch overloaded', async () => {
    const { fetch, processingLogs } = setup();
    const records = syntheticRecords(2);
    const enkryptUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
    const exaUrl = 'http://127.0.0.1:8799/api/internal/exa-usage/record';
    const held = Promise.withResolvers<Response>();
    const peerHeld = Promise.withResolvers<Response>();
    const singleStarted = Promise.withResolvers<void>();
    fetch.mockImplementation(async (url, init) => {
      if (url === exaUrl) return peerHeld.promise;
      expect(url).toBe(enkryptUrl);
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      if (body.id === records[0].id) {
        singleStarted.resolve();
        return held.promise;
      }
      throw new Error('unexpected fallback single');
    });
    const batchMsg = message(batchBody(records));
    const peerMsg = message(exaMessage);
    const work = worker.queue(batch([batchMsg, peerMsg]), env);
    await singleStarted.promise;
    peerHeld.resolve(new Response(null, { status: 503 }));
    await vi.waitFor(() =>
      expect(peerMsg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
    );
    held.resolve(enkryptAcknowledgement('recorded', records[0].id));
    await expect(work).rejects.toThrow('Usage writer overloaded (HTTP 429/503)');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(batchMsg.ack).not.toHaveBeenCalled();
    expect(batchMsg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    const batchOutcome = processingLogs().find(
      log => log.event === 'usage_ingest_processing' && log.usage_id === records[0].id
    );
    expect(batchOutcome).toMatchObject({
      reason: 'batch_overloaded',
      queue_action: 'retry',
    });
  });
  it('conservatively retries a batch whose response does not echo every record id', async () => {
    const { fetch, processingLogs } = setup();
    fetch.mockResolvedValue(
      Response.json({ results: [{ status: 'recorded', usageId: enkryptRecord.id }] })
    );
    const msg = message({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: {
        records: [enkryptRecord, { ...enkryptRecord, id: '7b2d3f4a-5c6e-4f7a-9b8c-0d1e2f3a4b5c' }],
      },
    });
    await worker.queue(batch([msg]), env);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({ reason: 'invalid_response', queue_action: 'retry' }),
    ]);
  });

  it('retries an admission 429 with the admission delay and reports writer overload', async () => {
    const { fetch, logs, processingLogs } = setup();
    fetch.mockResolvedValue(
      Response.json({ error: 'Usage writer overloaded', reason: 'queue_limit' }, { status: 429 })
    );
    const msg = message(enkryptMessage);
    await expect(worker.queue(batch([msg]), env)).rejects.toThrow(
      'Usage writer overloaded (HTTP 429/503)'
    );
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 1 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        level: 'warn',
        outcome: 'unavailable',
        reason: 'http_error',
        queue_action: 'retry',
        retry_class: 'admission',
        admission_reason: 'queue_limit',
        writer_status: 429,
        invocation_failure: 'writer_overloaded',
        usage_id: enkryptRecord.id,
        usage_kind: 'enkrypt_usage',
      }),
    ]);
    expectNoRecordValues(logs);
  });

  it.each([
    [
      'another usage id',
      enkryptAcknowledgement('recorded', '7b2d3f4a-5c6e-4f7a-9b8c-0d1e2f3a4b5c'),
    ],
    ['no usage id', Response.json({ status: 'duplicate' })],
    ['an LLM-shaped acknowledgement', acknowledgement('recorded', enkryptRecord.id)],
  ])('conservatively retries a response with %s', async (_label, response) => {
    const { fetch, processingLogs } = setup();
    fetch.mockResolvedValue(response);
    const msg = message(enkryptMessage);
    await worker.queue(batch([msg]), env);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        reason: 'invalid_response',
        queue_action: 'retry',
        retry_class: 'conservative',
        usage_id: enkryptRecord.id,
        usage_kind: 'enkrypt_usage',
      }),
    ]);
  });

  it.each([
    [
      'an unknown kind',
      { kind: 'other_usage', v: 1, record: enkryptRecord },
      'unknown',
      'unsupported_kind',
    ],
    [
      'an Exa kind around an Enkrypt record',
      { kind: 'exa_usage', v: 1, record: enkryptRecord },
      'exa_usage',
      'invalid_event',
    ],
    ['an unknown version', { ...enkryptMessage, v: 2 }, 'enkrypt_usage', 'unsupported_kind'],
    [
      'a missing version',
      { kind: 'enkrypt_usage', record: enkryptRecord },
      'enkrypt_usage',
      'unsupported_kind',
    ],
    [
      'an invalid record',
      { ...enkryptMessage, record: { ...enkryptRecord, organizationId: 'not-a-guid' } },
      'enkrypt_usage',
      'invalid_event',
    ],
    ['an extra envelope key', { ...enkryptMessage, extra: true }, 'enkrypt_usage', 'invalid_event'],
    ['a null kind', { kind: null, record: enkryptRecord }, 'unknown', 'unsupported_kind'],
  ])('conservatively retries %s without a writer call', async (_label, body, usageKind, reason) => {
    const { fetch, logs, processingLogs } = setup();
    const msg = message(body);
    await worker.queue(batch([msg]), env);
    expect(fetch).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        level: 'warn',
        outcome: 'unavailable',
        reason,
        queue_action: 'retry',
        retry_class: 'conservative',
        usage_kind: usageKind,
      }),
    ]);
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('usage_id');
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('writer_duration_ms');
    expect(JSON.stringify(logs.flatMap(log => log.mock.calls))).not.toContain('other_usage');
    expectNoRecordValues(logs);
  });

  it.each([
    ['missing', undefined],
    ['not the documented writer path', 'https://writer.test/api/internal/other'],
    ['the documented path with a query', 'https://writer.test/api/internal/usage/record?x=1'],
  ])('retries without network I/O when the writer URL is %s', async (_label, url) => {
    const { fetch, processingLogs } = setup();
    const msg = message(enkryptMessage);
    await worker.queue(batch([msg]), {
      ...env,
      USAGE_WRITER_URL: url,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({ reason: 'missing_config', usage_kind: 'enkrypt_usage' }),
    ]);
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('writer_duration_ms');
  });

  it('routes a mixed batch by kind and leaves the LLM write and logs untouched', async () => {
    const { fetch, processingLogs } = setup();
    fetch.mockImplementation(async url =>
      url === enkryptWriterUrl ? enkryptAcknowledgement() : acknowledgement()
    );
    const llm = message(usage);
    const enkrypt = { ...message(enkryptMessage), id: 'queue-2' };
    await worker.queue(batch([llm, enkrypt]), env);
    expect(llm.ack).toHaveBeenCalledOnce();
    expect(enkrypt.ack).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init?.body as string)])).toEqual([
      [env.USAGE_WRITER_URL, wireUsage],
      [enkryptWriterUrl, enkryptRecord],
    ]);
    const [llmOutcome, enkryptOutcome] = outcomes(processingLogs);
    expect(Object.keys(llmOutcome)).toEqual([
      'level',
      'event',
      'queue',
      'batch_id',
      'batch_size',
      'handler_entry_at_ms',
      'outcome',
      'queue_action',
      'queue_message_id',
      'delivery_attempts',
      'queue_wait_ms',
      'handler_entry_queue_age_ms',
      'slot_wait_ms',
      'usage_id',
      'event_age_ms',
      'writer_duration_ms',
    ]);
    expect(enkryptOutcome).toMatchObject({
      usage_id: enkryptRecord.id,
      usage_kind: 'enkrypt_usage',
    });
    const llmEntry = processingLogs().find(
      log => log.event === 'usage_ingest_handler_entry' && log.usage_id === usage.core.id
    );
    expect(llmEntry).toHaveProperty('event_created_at_ms');
    expect(llmEntry).not.toHaveProperty('usage_kind');
  });
});

describe('tagged Exa usage messages', () => {
  const exaWriterUrl = 'http://127.0.0.1:8799/api/internal/exa-usage/record';
  const enkryptWriterUrl = 'http://127.0.0.1:8799/api/internal/enkrypt-usage/record';
  const exaAcknowledgement = (status = 'recorded', usageId = exaRecord.id) =>
    Response.json({ status, usageId });
  const outcomes = (logs: ReturnType<typeof setup>['processingLogs']) =>
    logs().filter(log => log.event === 'usage_ingest_processing');
  function expectNoRecordValues(logs: ReturnType<typeof setup>['logs']) {
    const logged = JSON.stringify(logs.flatMap(log => log.mock.calls));
    for (const value of [
      exaRecord.userId,
      exaRecord.organizationId,
      exaRecord.occurredAt,
      exaRecord.featureId,
      exaRecord.type,
      WRITER_TEST_TOKEN,
    ])
      if (value) expect(logged).not.toContain(value);
  }

  it.each(['recorded', 'duplicate'])(
    'posts the record to the Exa writer as a queue write and ACKs %s',
    async status => {
      const { fetch, logs, processingLogs } = setup();
      fetch.mockResolvedValue(exaAcknowledgement(status));
      const msg = message(exaMessage);
      await worker.queue(batch([msg]), env);
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledExactlyOnceWith(exaWriterUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${WRITER_TEST_TOKEN}`,
          'x-usage-write-source': 'queue',
          'x-vercel-protection-bypass': env.USAGE_WRITER_PROTECTION_BYPASS,
        },
        body: JSON.stringify(exaRecord),
        signal: expect.any(AbortSignal),
      });
      expect(
        processingLogs().find(log => log.event === 'usage_ingest_handler_entry')
      ).toMatchObject({ usage_id: exaRecord.id, usage_kind: 'exa_usage' });
      expect(outcomes(processingLogs)).toEqual([
        expect.objectContaining({
          level: 'info',
          outcome: status,
          queue_action: 'ack',
          usage_id: exaRecord.id,
          usage_kind: 'exa_usage',
          writer_duration_ms: expect.any(Number),
        }),
      ]);
      expect(outcomes(processingLogs)[0]).not.toHaveProperty('event_age_ms');
      expectNoRecordValues(logs);
    }
  );

  it('batches multiple Exa usage messages in one queue delivery into one writer request', async () => {
    const { fetch } = setup();
    const second = {
      ...exaRecord,
      id: '00000000-0000-4000-8000-000000000002',
    };
    fetch.mockResolvedValue(
      Response.json({
        results: [
          { status: 'recorded', usageId: exaRecord.id },
          { status: 'duplicate', usageId: second.id },
        ],
      })
    );
    const first = message(exaMessage);
    const secondMessage = {
      ...message({ kind: 'exa_usage', v: 1, record: second }),
      id: 'queue-2',
    };
    await worker.queue(batch([first, secondMessage]), env);
    expect(first.ack).toHaveBeenCalledExactlyOnceWith();
    expect(secondMessage.ack).toHaveBeenCalledExactlyOnceWith();
    expect(first.retry).not.toHaveBeenCalled();
    expect(secondMessage.retry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(exaWriterUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${WRITER_TEST_TOKEN}`,
        'x-usage-write-source': 'queue',
        'x-vercel-protection-bypass': env.USAGE_WRITER_PROTECTION_BYPASS,
      },
      body: JSON.stringify({ records: [exaRecord, second] }),
      signal: expect.any(AbortSignal),
    });
  });

  it('ACKs a rejected outcome without a retry delay or a second delivery', async () => {
    const { fetch, logs, processingLogs } = setup();
    fetch.mockResolvedValue(exaAcknowledgement('rejected'));
    const msg = message(exaMessage);
    await worker.queue(batch([msg]), env);
    expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      exaWriterUrl,
      expect.objectContaining({ method: 'POST' })
    );
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        level: 'info',
        outcome: 'rejected',
        queue_action: 'ack',
        usage_id: exaRecord.id,
        usage_kind: 'exa_usage',
      }),
    ]);
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('retry_delay_seconds');
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('retry_class');
    expectNoRecordValues(logs);
  });

  it('retries an admission 429 with the admission delay and reports writer overload', async () => {
    const { fetch, logs, processingLogs } = setup();
    fetch.mockResolvedValue(
      Response.json({ error: 'Usage writer overloaded', reason: 'queue_limit' }, { status: 429 })
    );
    const msg = message(exaMessage);
    await expect(worker.queue(batch([msg]), env)).rejects.toThrow(
      'Usage writer overloaded (HTTP 429/503)'
    );
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 1 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        level: 'warn',
        outcome: 'unavailable',
        reason: 'http_error',
        queue_action: 'retry',
        retry_class: 'admission',
        admission_reason: 'queue_limit',
        writer_status: 429,
        invocation_failure: 'writer_overloaded',
        usage_id: exaRecord.id,
        usage_kind: 'exa_usage',
      }),
    ]);
    expectNoRecordValues(logs);
  });

  it.each([
    ['another usage id', exaAcknowledgement('recorded', '7b2d3f4a-5c6e-4f7a-9b8c-0d1e2f3a4b5c')],
    ['no usage id', Response.json({ status: 'duplicate' })],
    ['an LLM-shaped acknowledgement', acknowledgement('recorded', exaRecord.id)],
  ])('conservatively retries a response with %s', async (_label, response) => {
    const { fetch, processingLogs } = setup();
    fetch.mockResolvedValue(response);
    const msg = message(exaMessage);
    await worker.queue(batch([msg]), env);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        reason: 'invalid_response',
        queue_action: 'retry',
        retry_class: 'conservative',
        usage_id: exaRecord.id,
        usage_kind: 'exa_usage',
      }),
    ]);
  });

  it.each([
    ['an unknown version', { ...exaMessage, v: 2 }, 'unsupported_kind'],
    ['a missing version', { kind: 'exa_usage', record: exaRecord }, 'unsupported_kind'],
    [
      'a non-RFC UUID organization',
      {
        ...exaMessage,
        record: { ...exaRecord, organizationId: '4f4f4f4f-4f4f-4f4f-4f4f-4f4f4f4f4f4f' },
      },
      'invalid_event',
    ],
    ['an extra envelope key', { ...exaMessage, extra: true }, 'invalid_event'],
    ['an Enkrypt record', { ...exaMessage, record: enkryptRecord }, 'invalid_event'],
  ])('conservatively retries %s without a writer call', async (_label, body, reason) => {
    const { fetch, logs, processingLogs } = setup();
    const msg = message(body);
    await worker.queue(batch([msg]), env);
    expect(fetch).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        level: 'warn',
        outcome: 'unavailable',
        reason,
        queue_action: 'retry',
        retry_class: 'conservative',
        usage_kind: 'exa_usage',
      }),
    ]);
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('usage_id');
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('writer_duration_ms');
    expectNoRecordValues(logs);
  });

  it.each([
    ['missing', undefined],
    ['not the documented writer path', 'https://writer.test/api/internal/other'],
    ['the documented path with a query', 'https://writer.test/api/internal/usage/record?x=1'],
  ])('retries without network I/O when the writer URL is %s', async (_label, url) => {
    const { fetch, processingLogs } = setup();
    const msg = message(exaMessage);
    await worker.queue(batch([msg]), {
      ...env,
      USAGE_WRITER_URL: url,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({ reason: 'missing_config', usage_kind: 'exa_usage' }),
    ]);
    expect(outcomes(processingLogs)[0]).not.toHaveProperty('writer_duration_ms');
  });

  it('routes a mixed LLM, Enkrypt and Exa batch by kind', async () => {
    const { fetch, processingLogs } = setup();
    fetch.mockImplementation(async url => {
      if (url === exaWriterUrl) return exaAcknowledgement();
      if (url === enkryptWriterUrl)
        return Response.json({ status: 'recorded', usageId: enkryptRecord.id });
      return acknowledgement();
    });
    const llm = message(usage);
    const enkrypt = { ...message(enkryptMessage), id: 'queue-2' };
    const exa = { ...message(exaMessage), id: 'queue-3' };
    await worker.queue(batch([llm, enkrypt, exa]), env);
    expect(llm.ack).toHaveBeenCalledOnce();
    expect(enkrypt.ack).toHaveBeenCalledOnce();
    expect(exa.ack).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init?.body as string)])).toEqual([
      [env.USAGE_WRITER_URL, wireUsage],
      [enkryptWriterUrl, enkryptRecord],
      [exaWriterUrl, exaRecord],
    ]);
    const [llmOutcome, enkryptOutcome, exaOutcome] = outcomes(processingLogs);
    expect(llmOutcome).not.toHaveProperty('usage_kind');
    expect(enkryptOutcome).toMatchObject({
      usage_id: enkryptRecord.id,
      usage_kind: 'enkrypt_usage',
    });
    expect(exaOutcome).toMatchObject({ usage_id: exaRecord.id, usage_kind: 'exa_usage' });
  });
});

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const TRACESTATE = 'kilo=test';
const SECOND_TRACE_ID = '5bf92f3577b34da6a3ce929d0e0e4736';
const SECOND_TRACEPARENT = `00-${SECOND_TRACE_ID}-${PARENT_ID}-01`;

describe('trace context propagation', () => {
  it('forwards a valid queued trace context to the writer and logs trace_id', async () => {
    const { fetch, processingLogs } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const msg = message({
      ...usage,
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });

    await worker.queue(batch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
      authorization: `Bearer ${WRITER_TEST_TOKEN}`,
    });
    const body = JSON.parse(init?.body as string);
    expect(body).not.toHaveProperty('trace_context');
    expect(body).toEqual(wireUsage);
    const logs = processingLogs();
    expect(
      logs.find(log => log.event === 'usage_ingest_handler_entry' && log.usage_id === usage.core.id)
    ).toMatchObject({ trace_id: TRACE_ID });
    expect(
      logs.find(log => log.event === 'usage_ingest_processing' && log.usage_id === usage.core.id)
    ).toMatchObject({ trace_id: TRACE_ID });
  });

  it('drops the whole context for a malformed queued traceparent', async () => {
    const { fetch, processingLogs } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const msg = message({
      ...usage,
      trace_context: {
        traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`,
        tracestate: TRACESTATE,
      },
    });

    await worker.queue(batch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).not.toHaveProperty('traceparent');
    expect(init?.headers).not.toHaveProperty('tracestate');
    expect(JSON.parse(init?.body as string)).toEqual(wireUsage);
    for (const log of processingLogs()) expect(log).not.toHaveProperty('trace_id');
  });

  it('forwards only a valid traceparent when queued tracestate is malformed', async () => {
    const { fetch, processingLogs } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const msg = message({
      ...usage,
      trace_context: { traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) },
    });

    await worker.queue(batch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject({ traceparent: TRACEPARENT });
    expect(init?.headers).not.toHaveProperty('tracestate');
    expect(processingLogs().find(log => log.event === 'usage_ingest_processing')).toMatchObject({
      trace_id: TRACE_ID,
    });
  });

  it('uses the first valid trace context on a multi-record batch', async () => {
    const { fetch } = setup();
    fetch.mockResolvedValue(
      Response.json({
        results: [
          {
            status: 'recorded',
            result: {
              usageId: usage.core.id,
              createdAt: usage.core.created_at,
              newMicrodollarsUsed: 1234,
            },
          },
          {
            status: 'recorded',
            result: {
              usageId: '00000000-0000-4000-8000-000000000002',
              createdAt: usage.core.created_at,
              newMicrodollarsUsed: 1234,
            },
          },
        ],
      })
    );
    const second = {
      ...usage,
      core: { ...usage.core, id: '00000000-0000-4000-8000-000000000002' },
      metadata: { ...usage.metadata, id: '00000000-0000-4000-8000-000000000002' },
      trace_context: { traceparent: SECOND_TRACEPARENT },
    };
    const first = message(usage);
    const secondMessage = { ...message(second), id: 'queue-2' };

    await worker.queue(batch([first, secondMessage]), env);

    expect(first.ack).toHaveBeenCalledOnce();
    expect(secondMessage.ack).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      traceparent: SECOND_TRACEPARENT,
    });
  });

  it('keeps each record trace context when a batch falls back to single writes', async () => {
    const { fetch } = setup();
    fetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      if ('records' in body) return new Response('batch unsupported', { status: 400 });
      return acknowledgement('recorded', body.core.id);
    });
    const second = {
      ...usage,
      core: { ...usage.core, id: '00000000-0000-4000-8000-000000000002' },
      metadata: { ...usage.metadata, id: '00000000-0000-4000-8000-000000000002' },
      trace_context: { traceparent: SECOND_TRACEPARENT },
    };
    const first = message({ ...usage, trace_context: { traceparent: TRACEPARENT } });
    const secondMessage = { ...message(second), id: 'queue-2' };

    await worker.queue(batch([first, secondMessage]), env);

    expect(first.ack).toHaveBeenCalledOnce();
    expect(secondMessage.ack).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ traceparent: TRACEPARENT });
    expect(fetch.mock.calls[1][1]?.headers).not.toHaveProperty('tracestate');
    expect(fetch.mock.calls[2][1]?.headers).toMatchObject({ traceparent: SECOND_TRACEPARENT });
  });

  it('uses the first valid trace context when multiple batch records carry valid traces', async () => {
    const { fetch } = setup();
    const thirdId = '00000000-0000-4000-8000-000000000003';
    fetch.mockImplementation(async () =>
      Response.json({
        results: [usage.core.id, '00000000-0000-4000-8000-000000000002', thirdId].map(usageId => ({
          status: 'recorded',
          result: {
            usageId,
            createdAt: usage.core.created_at,
            newMicrodollarsUsed: 1234,
          },
        })),
      })
    );
    const second = {
      ...usage,
      core: { ...usage.core, id: '00000000-0000-4000-8000-000000000002' },
      metadata: { ...usage.metadata, id: '00000000-0000-4000-8000-000000000002' },
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    };
    const third = {
      ...usage,
      core: { ...usage.core, id: thirdId },
      metadata: { ...usage.metadata, id: thirdId },
      trace_context: { traceparent: SECOND_TRACEPARENT, tracestate: 'kilo=second' },
    };
    const malformed = message({
      ...usage,
      trace_context: {
        traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`,
        tracestate: TRACESTATE,
      },
    });
    const secondMessage = { ...message(second), id: 'queue-2' };
    const thirdMessage = { ...message(third), id: 'queue-3' };

    await worker.queue(batch([malformed, secondMessage, thirdMessage]), env);

    expect(malformed.ack).toHaveBeenCalledOnce();
    expect(secondMessage.ack).toHaveBeenCalledOnce();
    expect(thirdMessage.ack).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
    expect(init?.headers).not.toHaveProperty('traceparent', SECOND_TRACEPARENT);
  });
});

describe('tagged trace context propagation', () => {
  const writerUrl = (path: string) => new URL(path, env.USAGE_WRITER_URL).toString();
  const enkryptWriterUrl = writerUrl('/api/internal/enkrypt-usage/record');
  const exaWriterUrl = writerUrl('/api/internal/exa-usage/record');

  it('forwards a valid trace on Enkrypt and Exa writes without leaking trace_context', async () => {
    for (const [kind, url, record, body, response] of [
      [
        'enkrypt_usage',
        enkryptWriterUrl,
        enkryptRecord,
        {
          ...enkryptMessage,
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        },
        () => Response.json({ status: 'recorded', usageId: enkryptRecord.id }),
      ],
      [
        'exa_usage',
        exaWriterUrl,
        exaRecord,
        {
          ...exaMessage,
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        },
        () => Response.json({ status: 'recorded', usageId: exaRecord.id }),
      ],
    ] as const) {
      const { fetch, processingLogs } = setup();
      fetch.mockImplementation(async () => response());
      const msg = message(body);
      await worker.queue(batch([msg]), env);

      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      const [calledUrl, init] = fetch.mock.calls[0];
      expect(calledUrl).toBe(url);
      expect(init?.headers).toMatchObject({
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      });
      expect(JSON.parse(init?.body as string)).toEqual(record);
      expect(JSON.parse(init?.body as string)).not.toHaveProperty('trace_context');
      const entry = processingLogs().find(
        log => log.event === 'usage_ingest_handler_entry' && log.usage_kind === kind
      );
      expect(entry).toMatchObject({ usage_id: record.id, trace_id: TRACE_ID });
      const processed = processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_kind === kind
      );
      expect(processed).toMatchObject({ usage_id: record.id, trace_id: TRACE_ID });
    }
  });

  it('carries ingress trace context through the queue to the Enkrypt batch writer', async () => {
    const { fetch, processingLogs } = setup();
    const second = {
      ...enkryptRecord,
      id: '00000000-0000-4000-8000-000000000002',
      microdollarUsageId: '00000000-0000-4000-8000-000000000102',
    };
    fetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string) as { records: { id: string }[] };
      return Response.json({
        results: body.records.map(record => ({ status: 'recorded', usageId: record.id })),
      });
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const ingressEnv = {
      ...env,
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: taggedUsagePublishSecret,
      USAGE_INGEST_ENKRYPT_QUEUE: { send },
    } as unknown as Env;
    const response = await handleFetch(
      new Request('https://test.invalid/enkrypt-usage', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${taggedUsagePublishSecret}`,
          traceparent: TRACEPARENT,
          tracestate: TRACESTATE,
        },
        body: JSON.stringify({ records: [enkryptRecord, second] }),
      }),
      ingressEnv
    );
    expect(response.status).toBe(202);
    const envelope = send.mock.calls[0][0];
    expect(envelope).toEqual({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, second] },
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    const msg = message(envelope);
    await worker.queue(batch([msg]), env);

    expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject({ traceparent: TRACEPARENT, tracestate: TRACESTATE });
    const writerBody = JSON.parse(init?.body as string);
    expect(writerBody).toEqual({ records: [enkryptRecord, second] });
    expect(writerBody).not.toHaveProperty('trace_context');
    for (const event of [
      'usage_ingest_enqueue_start',
      'usage_ingest_enqueue',
      'usage_ingest_handler_entry',
      'usage_ingest_processing',
    ]) {
      expect(processingLogs().find(log => log.event === event)).toMatchObject({
        trace_id: TRACE_ID,
      });
    }
  });

  it('forwards trace context on Enkrypt batch writes and single fallbacks', async () => {
    const { fetch, processingLogs } = setup();
    const records = [
      enkryptRecord,
      {
        ...enkryptRecord,
        id: '00000000-0000-4000-8000-000000000002',
        microdollarUsageId: '00000000-0000-4000-8000-000000000102',
      },
    ];
    fetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      return Response.json({ status: 'recorded', usageId: body.id });
    });
    const msg = message({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records },
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    await worker.queue(batch([msg]), env);

    expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [, init] of fetch.mock.calls) {
      expect(init?.headers).toMatchObject({
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      });
      expect(JSON.parse(init?.body as string)).not.toHaveProperty('trace_context');
    }
    const entry = processingLogs().find(log => log.event === 'usage_ingest_handler_entry');
    expect(entry).toMatchObject({ usage_kind: 'enkrypt_usage_batch', trace_id: TRACE_ID });
    const processed = processingLogs().find(log => log.event === 'usage_ingest_processing');
    expect(processed).toMatchObject({
      usage_kind: 'enkrypt_usage_batch',
      trace_id: TRACE_ID,
    });
  });

  it.each([
    [
      'a malformed traceparent drops the whole context without failing the tagged message',
      { traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`, tracestate: TRACESTATE },
      {},
      false,
    ],
    [
      'a malformed tracestate keeps the valid traceparent',
      { traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) },
      { traceparent: TRACEPARENT },
      true,
    ],
  ])('%s', async (_label, traceContext, expectedHeaders, hasTraceId) => {
    const { fetch, processingLogs } = setup();
    fetch.mockResolvedValue(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    const msg = message({ ...enkryptMessage, trace_context: traceContext });
    await worker.queue(batch([msg]), env);

    expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    expect(msg.retry).not.toHaveBeenCalled();
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject(expectedHeaders);
    if (hasTraceId) expect(init?.headers).not.toHaveProperty('tracestate');
    else expect(init?.headers).not.toHaveProperty('traceparent');
    for (const log of processingLogs()) {
      if (hasTraceId) expect(log).toMatchObject({ trace_id: TRACE_ID });
      else expect(log).not.toHaveProperty('trace_id');
    }
  });

  it('still rejects other unknown envelope keys on a traced tagged message', async () => {
    const { fetch, processingLogs } = setup();
    const msg = message({
      ...enkryptMessage,
      trace_context: { traceparent: TRACEPARENT },
      extra: true,
    });
    await worker.queue(batch([msg]), env);
    expect(fetch).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(processingLogs().find(log => log.event === 'usage_ingest_processing')).toMatchObject({
      reason: 'invalid_event',
      usage_kind: 'enkrypt_usage',
    });
  });
});

describe('writer destination pin', () => {
  it.each([
    ['a foreign origin', 'https://writer.test/api/internal/usage/record'],
    ['the staging origin in production', 'https://staging-app.kilo.ai/api/internal/usage/record'],
    ['an origin with userinfo', 'https://user:pass@app.kilo.ai/api/internal/usage/record'],
    ['the documented path with a suffix', 'https://app.kilo.ai/api/internal/usage/record/extra'],
    ['a loopback writer in production', 'http://127.0.0.1:8799/api/internal/usage/record'],
  ])('refuses %s without minting or writing', async (_label, url) => {
    const { fetch, processingLogs } = setup();
    const mintTokens = vi.fn();
    const msg = message();
    await worker.queue(batch([msg]), {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS_ENVIRONMENT: 'production',
      USAGE_WRITER_URL: url,
      STS: { mintTokens },
    } as unknown as Env);
    expect(mintTokens).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledOnce();
    expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toEqual([
      expect.objectContaining({ reason: 'missing_config', queue_action: 'retry' }),
    ]);
  });
});

describe('queued LLM usage parsing fast path', () => {
  it('accepts canonical wire usage without invoking the request schema parser', () => {
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    expect(parseQueuedUsage(wireUsage)).toEqual({ kind: 'llm', usage: wireUsage });
    expect(safeParse).not.toHaveBeenCalled();
  });

  it.each([
    [
      'non-canonical timestamp',
      { ...wireUsage, core: { ...wireUsage.core, created_at: '2026-08-05T10:11:12Z' } },
    ],
    [
      'non-null bouncer usage event',
      {
        ...wireUsage,
        bouncer_usage_event: { request_id: 'request-1', payload: { spend: 1234 } },
      },
    ],
  ])('falls back to the request schema for %s', (_label, payload) => {
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    const result = parseQueuedUsage(payload);
    expect(safeParse).toHaveBeenCalledOnce();
    expect(safeParse).toHaveBeenCalledWith(payload);
    expect(result).toMatchObject({ kind: 'llm' });
    if (result.kind !== 'llm') return;
    expect(result.usage.core.id).toBe(wireUsage.core.id);
    expect(result.usage.core.created_at).toBe(payload.core.created_at);
    expect(result.usage.metadata.id).toBe(wireUsage.metadata.id);
  });

  it.each([
    ['null', null],
    ['a primitive', 'invalid'],
    ['an array', []],
    ['a malformed record', { ...wireUsage, core: { ...wireUsage.core, cost: 1.5 } }],
  ])('returns invalid_event through the fallback for %s', (_label, payload) => {
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    expect(parseQueuedUsage(payload)).toEqual({
      kind: 'invalid',
      usageKind: 'llm',
      reason: 'invalid_event',
    });
    expect(safeParse).toHaveBeenCalledOnce();
    expect(safeParse).toHaveBeenCalledWith(payload);
  });

  it('does not invoke the LLM parser for tagged messages', () => {
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    expect(parseQueuedUsage(enkryptMessage)).toEqual({
      kind: 'enkrypt_usage',
      record: enkryptRecord,
    });
    expect(parseQueuedUsage(exaMessage)).toEqual({ kind: 'exa_usage', record: exaRecord });
    expect(parseQueuedUsage({ kind: 'enkrypt_usage', v: 1 })).toEqual({
      kind: 'invalid',
      usageKind: 'enkrypt_usage',
      reason: 'invalid_event',
    });
    expect(safeParse).not.toHaveBeenCalled();
  });
});

describe('tagged queue kind dispatch', () => {
  it.each(TAGGED_USAGE_QUEUE_KINDS)(
    'validates %s payloads instead of falling through to another kind schema',
    kind => {
      expect(parseQueuedUsage({ kind, v: 1 })).toEqual({
        kind: 'invalid',
        usageKind: kind,
        reason: 'invalid_event',
      });
    }
  );

  it('dispatches enkrypt usage with the canonical queue kind constant', async () => {
    const probeKind = 'enkrypt_usage_canonical_probe';
    vi.resetModules();
    vi.doMock('@kilocode/usage-contracts', async importOriginal => {
      const actual = await importOriginal<typeof UsageContracts>();
      const kinds = [
        probeKind,
        actual.ENKRYPT_USAGE_BATCH_QUEUE_KIND,
        actual.EXA_USAGE_QUEUE_KIND,
      ] as const;
      return {
        ...actual,
        ENKRYPT_USAGE_QUEUE_KIND: probeKind,
        TAGGED_USAGE_QUEUE_KINDS: kinds,
        isTaggedUsageQueueKind: (value: unknown) => kinds.some(kind => kind === value),
        EnkryptUsageQueueMessageSchema: actual.taggedQueueMessageSchema(
          probeKind as never,
          actual.EnkryptUsageWriteSchema
        ),
      };
    });
    try {
      const { parseQueuedUsage: parseWithProbeKind } = await import('./queued-usage');
      expect(parseWithProbeKind({ kind: probeKind, v: 1, record: enkryptRecord })).toEqual({
        kind: probeKind,
        record: enkryptRecord,
      });
    } finally {
      vi.doUnmock('@kilocode/usage-contracts');
      vi.resetModules();
    }
  });
});
