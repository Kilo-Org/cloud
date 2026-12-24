import { RoutingUsageMetadataSchema } from '@kilocode/usage-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './index';
import type { Env } from './publish-usage';
import { toUsageRecordWireBody } from '@kilocode/usage-contracts';
import { usage, wireUsage } from './usage.test-fixture';
import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import { WRITER_TEST_TOKEN, writerTokenBinding } from './writer-credential.test-fixture';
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

function requestUrl(url: RequestInfo | URL): string {
  if (typeof url === 'string') return url;
  if (url instanceof URL) return url.toString();
  return url.url;
}

function message(body: unknown = usage) {
  return { id: 'queue-1', timestamp: new Date(), attempts: 1, body, ack: vi.fn(), retry: vi.fn() };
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
function usageEvent(index: number) {
  return {
    ...usage,
    core: {
      ...usage.core,
      id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    },
  };
}
function llmBatchAcknowledgement(
  events: Array<{ core: { id: string; created_at: string } }>,
  statuses: Array<'recorded' | 'duplicate' | 'not_recorded'> = events.map(() => 'recorded' as const)
) {
  return Response.json({
    results: events.map((event, index) =>
      statuses[index] === 'not_recorded'
        ? { status: 'not_recorded', result: null }
        : {
            status: statuses[index],
            result: {
              usageId: event.core.id,
              createdAt: event.core.created_at,
              newMicrodollarsUsed: 1234,
            },
          }
    ),
  });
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
    fetch.mockImplementation(async url => {
      if (url === env.USAGE_WRITER_URL) return first.promise;
      if (requestUrl(url).endsWith('/api/internal/enkrypt-usage/record')) return second.promise;
      monotonic = 1400;
      return new Response(null, { status: 429 });
    });
    const messages = [
      message(usage),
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
    fetch.mockResolvedValue(llmBatchAcknowledgement([usage, usage]));
    const sampled = { ...message(), id: 'queue-92', timestamp: new Date(10_000) };
    const other = { ...message(), id: 'queue-1', timestamp: new Date(10_000) };
    await worker.queue(batch([sampled, other]), env);
    const logs = processingLogs().filter(log => log.event === 'usage_ingest_processing');
    expect(logs[0]).toMatchObject({ handler_entry_queue_age_ms: 0, slot_wait_ms: 0 });
    expect(logs[1]).not.toHaveProperty('handler_entry_queue_age_ms');
    expect(logs[1]).not.toHaveProperty('slot_wait_ms');
  });

  it('selects a slow queue wait even when its components are below the threshold', async () => {
    const { fetch, processingLogs } = setup();
    let monotonic = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    fetch.mockImplementation(async url => {
      if (url === env.USAGE_WRITER_URL) return first.promise;
      if (requestUrl(url).endsWith('/api/internal/enkrypt-usage/record')) return second.promise;
      return Response.json({ status: 'recorded', usageId: exaRecord.id });
    });
    const messages = [message(usage), message(enkryptMessage), message(exaMessage)];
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

  it('posts one LLM batch and waits for its validated acknowledgement before ACKing each message', async () => {
    const { fetch, logs, processingLogs } = setup();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const timestamp = Date.parse(usage.core.created_at);
    vi.spyOn(Date, 'now').mockReturnValue(timestamp + 2000);
    const pending = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(pending.promise);
    const secondEvent = {
      ...usage,
      core: { ...usage.core, id: '00000000-0000-4000-8000-000000000002' },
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
    expect(fetch.mock.calls[0][1]?.headers).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${WRITER_TEST_TOKEN}`,
      'x-usage-write-source': 'queue',
      'x-vercel-protection-bypass': env.USAGE_WRITER_PROTECTION_BYPASS,
    });
    clock.mockReturnValue(375);
    vi.spyOn(Date, 'now').mockReturnValue(timestamp + 2275);
    pending.resolve(llmBatchAcknowledgement([usage, secondEvent], ['recorded', 'duplicate']));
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
        writer_duration_ms: 275,
      }),
      expect.objectContaining({
        level: 'info',
        outcome: 'duplicate',
        queue_action: 'ack',
        usage_id: secondEvent.core.id,
        queue_message_id: messages[1].id,
        writer_duration_ms: 275,
      }),
    ]);
    expect(logs[0]).not.toHaveBeenCalled();
    expect(logs[2]).not.toHaveBeenCalled();
    const outcomeLogOrders = logs[1].mock.calls.flatMap(([value], index) =>
      String(value).startsWith('{') && JSON.parse(String(value)).event === 'usage_ingest_processing'
        ? [logs[1].mock.invocationCallOrder[index]]
        : []
    );
    expect(outcomeLogOrders).toHaveLength(2);
    messages.forEach((msg, index) =>
      expect(outcomeLogOrders[index]).toBeLessThan(msg.ack.mock.invocationCallOrder[0])
    );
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
        .mockReturnValueOnce(100)
        .mockReturnValueOnce(140);
      if (failure === 'transport' || failure === 'timeout') {
        if (failure === 'timeout')
          vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
        fetch.mockRejectedValue(new Error('sensitive-exception'));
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
      msg.attempts = 3;
      await worker.queue(batch([msg]), env);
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
          reason: expect.any(String),
          queue_action: 'retry',
          usage_id: usage.core.id,
          queue_message_id: msg.id,
          delivery_attempts: 3,
          queue_wait_ms: expect.any(Number),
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
    const classOnly = message(enkryptMessage);
    const held = { ...message(usage), id: 'queue-2' };
    const sibling = { ...message(exaMessage), id: 'queue-3' };
    fetch.mockImplementation(async url => {
      if (requestUrl(url).endsWith('/api/internal/enkrypt-usage/record')) {
        return Response.json(
          { error: 'Usage writer overloaded', reason: 'queue_limit' },
          { status: 429, headers: { 'x-usage-class-limit': 'non_llm' } }
        );
      }
      if (url === env.USAGE_WRITER_URL) return pending.promise;
      return Response.json({ status: 'recorded', usageId: exaRecord.id });
    });
    const work = worker.queue(batch([classOnly, held, sibling]), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    pending.resolve(acknowledgement());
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
    'short-circuits remaining chunks after writer HTTP %s and settles in-flight writes',
    async status => {
      const { fetch, logs, processingLogs } = setup();
      const events = Array.from({ length: 33 }, (_, index) => usageEvent(index));
      const firstChunk = events.slice(0, 16);
      const secondChunk = events.slice(16, 32);
      const inFlight = Promise.withResolvers<Response>();
      const secondStarted = Promise.withResolvers<void>();
      fetch.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options?.body as string) as {
          records: Array<{ core: { id: string } }>;
        };
        const firstId = body.records[0].core.id;
        if (firstId === firstChunk[0].core.id) {
          await secondStarted.promise;
          return new Response('sensitive-response', { status });
        }
        if (firstId === secondChunk[0].core.id) {
          secondStarted.resolve();
          return inFlight.promise;
        }
        throw new Error('unexpected writer call');
      });
      const messages = events.map(event => message(event));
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
        expect(messages[32].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
      );
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(finished).toBe(false);
      expect(messages[16].ack).not.toHaveBeenCalled();
      inFlight.resolve(llmBatchAcknowledgement(secondChunk));
      const failure = await work;
      expect(failure).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
      expect(failure).not.toHaveProperty('cause');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(credentialTest.calls).toBe(2);
      const bodies = fetch.mock.calls.map(
        ([, options]) => JSON.parse(options?.body as string) as { records: unknown[] }
      );
      expect(bodies[0].records).toEqual(firstChunk.map(toUsageRecordWireBody));
      expect(bodies[1].records).toEqual(secondChunk.map(toUsageRecordWireBody));
      for (const index of [...firstChunk.keys()]) {
        expect(messages[index].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
        expect(messages[index].ack).not.toHaveBeenCalled();
      }
      for (const index of secondChunk.keys()) {
        expect(messages[index + 16].ack).toHaveBeenCalledExactlyOnceWith();
        expect(messages[index + 16].retry).not.toHaveBeenCalled();
      }
      expect(messages[32].ack).not.toHaveBeenCalled();
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === events[32].core.id
        )
      ).toMatchObject({
        level: 'warn',
        outcome: 'unavailable',
        reason: 'batch_overloaded',
        queue_action: 'retry',
        retry_class: 'conservative',
        retry_delay_seconds: 60,
      });
      const batchOverloaded = processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_id === events[32].core.id
      );
      expect(batchOverloaded).not.toHaveProperty('writer_duration_ms');
      expect(batchOverloaded).not.toHaveProperty('writer_status');
      expect(batchOverloaded).not.toHaveProperty('invocation_failure');
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === events[0].core.id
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
    fetch.mockImplementation(async url =>
      url === env.USAGE_WRITER_URL
        ? acknowledgement()
        : Response.json({ status: 'recorded', usageId: exaRecord.id })
    );
    logs[1].mockImplementation(value => {
      if (String(value).startsWith('{')) throw new Error('synthetic logging failure');
    });
    const messages = [message(usage), { ...message(exaMessage), id: 'queue-2' }];
    await expect(worker.queue(batch(messages), env)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
    }
  });
});

describe('bounded parallel usage processing', () => {
  it('caps outstanding writes at two with out-of-order completion', async () => {
    const { fetch, processingLogs } = setup();
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const responses = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
    let active = 0;
    let peak = 0;
    fetch.mockImplementation(() => {
      const index = fetch.mock.calls.length - 1;
      peak = Math.max(peak, ++active);
      return responses[index].promise.finally(() => active--);
    });
    const messages = [
      message(usage),
      { ...message(enkryptMessage), id: 'queue-2' },
      { ...message(exaMessage), id: 'queue-3' },
    ];
    const input = batch(messages);
    let finished = false;
    const work = Promise.resolve(worker.queue(input, env)).then(() => {
      finished = true;
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(peak).toBe(2);
    responses[1].resolve(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    await vi.waitFor(() => expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(finished).toBe(false);
    now.mockReturnValue(11_000);
    responses[2].resolve(Response.json({ status: 'recorded', usageId: exaRecord.id }));
    await vi.waitFor(() => expect(messages[2].ack).toHaveBeenCalledExactlyOnceWith());
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(finished).toBe(false);
    responses[0].resolve(acknowledgement());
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
      fetch.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options?.body as string);
        if (body.core?.id === usage.core.id) return new Response(null, { status });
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
      for (const [id, usageId] of [
        ['queue-1', enkryptRecord.id],
        ['queue-2', exaRecord.id],
      ] as const) {
        expect(
          processingLogs().find(
            log => log.event === 'usage_ingest_processing' && log.queue_message_id === id
          )
        ).toMatchObject({ reason: 'batch_overloaded', queue_action: 'retry' });
        expect(usageId).toBeTruthy();
      }
    }
  );

  it.each([429, 503])(
    'waits for all dispositions before rejecting concurrent HTTP %s overload',
    async status => {
      const { fetch, processingLogs } = setup();
      const pending = Promise.withResolvers<Response>();
      fetch.mockImplementation(async (url, options) => {
        if (url === env.USAGE_WRITER_URL) {
          const body = JSON.parse(options?.body as string);
          if (body.core.id === usage.core.id) return pending.promise;
        }
        if (requestUrl(url).endsWith('/api/internal/enkrypt-usage/record')) {
          return new Response(null, { status });
        }
        throw new Error('unexpected writer call');
      });
      const messages = [
        { ...message(usage), id: 'queue-0' },
        { ...message(enkryptMessage), id: 'queue-1' },
        { ...message({ kind: 'other_usage' }), id: 'queue-invalid-kind' },
        { ...message(null), id: 'queue-invalid-null' },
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
      pending.resolve(acknowledgement());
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
          log =>
            log.event === 'usage_ingest_processing' && log.queue_message_id === 'queue-invalid-kind'
        )
      ).toMatchObject({ reason: 'unsupported_kind', queue_action: 'retry' });
      expect(
        processingLogs().find(
          log =>
            log.event === 'usage_ingest_processing' && log.queue_message_id === 'queue-invalid-null'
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
    const inputEvents = [usageEvent(0), usageEvent(1), usageEvent(2)];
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
    pending.resolve(
      llmBatchAcknowledgement([inputEvents[0], inputEvents[2]], ['recorded', 'duplicate'])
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
    const events = [usageEvent(0), usageEvent(1), usageEvent(2)];
    fetch.mockImplementation(async () => llmBatchAcknowledgement(events));
    const messages = events.map(event => message(event));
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
      const first = Promise.withResolvers<Response>();
      fetch.mockImplementation(async url => {
        if (url === env.USAGE_WRITER_URL) return first.promise;
        if (requestUrl(url).endsWith('/api/internal/enkrypt-usage/record'))
          return new Response(null, { status });
        throw new Error('unexpected writer call');
      });
      const messages = [
        { ...message(usage), id: 'queue-0' },
        { ...message(enkryptMessage), id: 'queue-1' },
        {
          ...message(exaMessage),
          id: 'queue-2',
        },
        {
          ...message({
            ...exaMessage,
            record: { ...exaRecord, id: '00000000-0000-4000-8000-000000000003' },
          }),
          id: 'queue-3',
        },
      ];
      const unexpected = new Error(`synthetic ${origin} failure`);
      if (origin === 'processing')
        Object.defineProperty(messages[2], 'timestamp', {
          get() {
            throw unexpected;
          },
        });
      else
        messages[1].retry.mockImplementation(() => {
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
        expect(messages[3].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
      );
      expect(finished).toBe(false);
      expect(messages[0].ack).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      first.resolve(acknowledgement());
      const failure = await work;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe('Usage writer overloaded (HTTP 429/503); unexpected errors: 1');
      expect(failure.cause).toBe(unexpected);
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[0].retry).not.toHaveBeenCalled();
      expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(messages[1].ack).not.toHaveBeenCalled();
      if (origin === 'processing') {
        expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith();
        expect(messages[2].ack).not.toHaveBeenCalled();
        expect(messages[3].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      } else {
        expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
        expect(messages[2].ack).not.toHaveBeenCalled();
      }
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(input.ackAll).not.toHaveBeenCalled();
      expect(input.retryAll).not.toHaveBeenCalled();
    }
  );

  it('propagates the original unexpected error without overload', async () => {
    const { fetch } = setup();
    const events = [usageEvent(0), usageEvent(1), usageEvent(2)];
    fetch.mockImplementation(async () => llmBatchAcknowledgement([events[0], events[2]]));
    const unexpected = new Error('synthetic processing failure');
    const messages = events.map(event => message(event));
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
  it('settles per-item batch results and retries only not_recorded records', async () => {
    const { fetch, processingLogs } = setup();
    const events = Array.from({ length: 6 }, (_, index) => usageEvent(index));
    fetch.mockResolvedValue(
      llmBatchAcknowledgement(events, [
        'duplicate',
        'not_recorded',
        'recorded',
        'recorded',
        'recorded',
        'duplicate',
      ])
    );
    const messages = events.map((event, index) => ({
      ...message(event),
      id: `queue-${index}`,
      attempts: index === 1 ? 3 : index + 1,
    }));
    await worker.queue(batch(messages), env);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({
      records: events.map(toUsageRecordWireBody),
    });
    expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(messages[1].ack).not.toHaveBeenCalled();
    for (const index of [0, 2, 3, 4, 5]) {
      expect(messages[index].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[index].retry).not.toHaveBeenCalled();
    }
    expect(
      processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_id === events[1].core.id
      )
    ).toMatchObject({
      outcome: 'unavailable',
      reason: 'not_recorded',
      retry_class: 'conservative',
      queue_action: 'retry',
    });
  });

  it.each([659_999, 660_000, 660_001])(
    'requires at least180 seconds remaining at elapsed %s',
    async elapsed => {
      const { fetch, processingLogs } = setup();
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const events = Array.from({ length: 33 }, (_, index) => usageEvent(index));
      const byId = new Map(events.map(event => [event.core.id, event]));
      const bothStarted = Promise.withResolvers<void>();
      let callCount = 0;
      fetch.mockImplementation(async (_url, options) => {
        const call = ++callCount;
        if (call <= 2) {
          if (call === 2) bothStarted.resolve();
          await bothStarted.promise;
        }
        now = elapsed;
        const body = JSON.parse(options?.body as string) as
          | { records: Array<{ core: { id: string } }> }
          | { core: { id: string } };
        if ('records' in body)
          return llmBatchAcknowledgement(
            body.records.map(record => byId.get(record.core.id) ?? usage)
          );
        return acknowledgement('recorded', body.core.id);
      });
      const messages = events.map((event, index) => ({
        ...message(event),
        id: `queue-${index}`,
      }));
      await worker.queue(batch(messages), env);
      const launched = elapsed <= 660_000;
      expect(fetch).toHaveBeenCalledTimes(launched ? 3 : 2);
      for (const msg of messages.slice(0, 32)) expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      if (launched) expect(messages[32].ack).toHaveBeenCalledExactlyOnceWith();
      else {
        expect(messages[32].ack).not.toHaveBeenCalled();
        expect(messages[32].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
        expect(processingLogs().at(-1)).toMatchObject({
          reason: 'invocation_budget',
          retry_class: 'conservative',
        });
        expect(processingLogs().at(-1)).not.toHaveProperty('writer_duration_ms');
        expect(processingLogs().at(-1)).not.toHaveProperty('invocation_failure');
      }
    }
  );

  it('stops launching after the invocation budget without shortening any HTTP timeout', async () => {
    const { fetch } = setup();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const events = Array.from({ length: 33 }, (_, index) => usageEvent(index));
    const bothStarted = Promise.withResolvers<void>();
    let callCount = 0;
    fetch.mockImplementation(async (_url, options) => {
      const call = ++callCount;
      if (call <= 2) {
        if (call === 2) bothStarted.resolve();
        await bothStarted.promise;
      }
      const body = JSON.parse(options?.body as string) as {
        records: Array<{ core: { id: string } }>;
      };
      const records = body.records.map((record, index) => ({
        core: {
          id: record.core.id,
          created_at: events[index]?.core.created_at ?? usage.core.created_at,
        },
      }));
      now += 400_000;
      return llmBatchAcknowledgement(records);
    });
    const messages = events.map((event, index) => ({
      ...message(event),
      id: `queue-${index}`,
    }));
    await worker.queue(batch(messages), env);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(timeout.mock.calls).toEqual([[160_000], [160_000]]);
    expect(now).toBe(800_000);
    for (const msg of messages.slice(0, 32)) expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    expect(messages[32].ack).not.toHaveBeenCalled();
    expect(messages[32].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
  });

  it('caps LLM batches at sixteen records per request across two slots', async () => {
    const { fetch } = setup();
    const events = Array.from({ length: 33 }, (_, index) => usageEvent(index));
    const pending = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
    fetch.mockImplementation(() => {
      const index = fetch.mock.calls.length - 1;
      return pending[index].promise;
    });
    const messages = events.map((event, index) => ({
      ...message(event),
      id: `queue-${index}`,
    }));
    const work = worker.queue(batch(messages), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const bodies = fetch.mock.calls.map(
      ([, options]) =>
        JSON.parse(options?.body as string) as { records: Array<{ core: { id: string } }> }
    );
    expect(bodies[0].records.map(record => record.core.id)).toEqual(
      events.slice(0, 16).map(event => event.core.id)
    );
    expect(bodies[1].records.map(record => record.core.id)).toEqual(
      events.slice(16, 32).map(event => event.core.id)
    );
    pending[0].resolve(llmBatchAcknowledgement(events.slice(0, 16)));
    pending[1].resolve(llmBatchAcknowledgement(events.slice(16, 32)));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    const third = JSON.parse(fetch.mock.calls[2][1]?.body as string) as {
      core: { id: string };
    };
    expect(third.core.id).toBe(events[32].core.id);
    pending[2].resolve(acknowledgement('recorded', events[32].core.id));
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

  it('stops replaying a rejected batch once the launch budget expires', async () => {
    const { fetch, processingLogs } = setup();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const second = {
      ...enkryptRecord,
      id: '00000000-0000-4000-8000-000000000043',
      microdollarUsageId: '00000000-0000-4000-8000-000000000044',
    };
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) return new Response(null, { status: 400 });
      now = 660_001;
      return Response.json({ status: 'recorded', usageId: body.id });
    });
    const msg = message({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, second] },
    });

    await worker.queue(batch([msg]), env);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    expect(outcomes(processingLogs)).toEqual([
      expect.objectContaining({
        outcome: 'unavailable',
        reason: 'invocation_budget',
        queue_action: 'retry',
      }),
    ]);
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
    const processing = outcomes(processingLogs);
    const llmOutcome = processing.find(log => log.usage_id === usage.core.id);
    const enkryptOutcome = processing.find(log => log.usage_id === enkryptRecord.id);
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
    const processing = outcomes(processingLogs);
    const llmOutcome = processing.find(log => log.usage_id === usage.core.id);
    const enkryptOutcome = processing.find(log => log.usage_id === enkryptRecord.id);
    const exaOutcome = processing.find(log => log.usage_id === exaRecord.id);
    expect(llmOutcome).not.toHaveProperty('usage_kind');
    expect(enkryptOutcome).toMatchObject({
      usage_id: enkryptRecord.id,
      usage_kind: 'enkrypt_usage',
    });
    expect(exaOutcome).toMatchObject({ usage_id: exaRecord.id, usage_kind: 'exa_usage' });
  });

  it('groups queue-delivered LLM, Enkrypt and Exa messages into one request per endpoint', async () => {
    const { fetch, processingLogs } = setup();
    const secondLlm = usageEvent(1);
    const secondEnkrypt = {
      ...enkryptRecord,
      id: '00000000-0000-4000-8000-000000000004',
      microdollarUsageId: '00000000-0000-4000-8000-000000000005',
    };
    const secondExa = {
      ...exaRecord,
      id: '00000000-0000-4000-8000-000000000006',
    };
    fetch.mockImplementation(async url => {
      if (url === env.USAGE_WRITER_URL) return llmBatchAcknowledgement([usage, secondLlm]);
      if (requestUrl(url).endsWith('/api/internal/enkrypt-usage/record'))
        return Response.json({
          results: [
            { status: 'recorded', usageId: enkryptRecord.id },
            { status: 'duplicate', usageId: secondEnkrypt.id },
          ],
        });
      return Response.json({
        results: [
          { status: 'recorded', usageId: exaRecord.id },
          { status: 'rejected', usageId: secondExa.id },
        ],
      });
    });
    const messages = [
      message(usage),
      message(secondLlm),
      message(enkryptMessage),
      message({ kind: 'enkrypt_usage', v: 1, record: secondEnkrypt }),
      message(exaMessage),
      message({ kind: 'exa_usage', v: 1, record: secondExa }),
    ];
    await worker.queue(batch(messages), env);

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init?.body as string)])).toEqual([
      [env.USAGE_WRITER_URL, { records: [wireUsage, toUsageRecordWireBody(secondLlm)] }],
      [
        new URL('/api/internal/enkrypt-usage/record', env.USAGE_WRITER_URL).toString(),
        { records: [enkryptRecord, secondEnkrypt] },
      ],
      [
        new URL('/api/internal/exa-usage/record', env.USAGE_WRITER_URL).toString(),
        { records: [exaRecord, secondExa] },
      ],
    ]);
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
    }
    expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toHaveLength(6);
    expect(
      processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_id === secondExa.id
      )
    ).toMatchObject({ outcome: 'rejected', queue_action: 'ack' });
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
