import { RoutingUsageMetadataSchema } from '@kilocode/usage-contracts';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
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
    fetch
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockImplementationOnce(async () => {
        monotonic = 1400;
        return new Response(null, { status: 429 });
      });
    const later = { ...usage, core: { ...usage.core, id: '4f2504e0-4f89-11d3-9a0c-0305e82c3302' } };
    const messages = [
      message(),
      { ...message(), id: 'queue-2' },
      { ...message(later), id: 'queue-3', attempts: 3 },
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
    second.resolve(acknowledgement());
    expect(await work).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
    expect(messages[0].ack).toHaveBeenCalledOnce();
    expect(messages[1].ack).toHaveBeenCalledOnce();
    expect(messages[2].retry).toHaveBeenCalledOnce();
    expect(
      processingLogs().find(
        log => log.event === 'usage_ingest_processing' && log.usage_id === later.core.id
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
    fetch.mockResolvedValue(acknowledgement());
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
    fetch
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(acknowledgement());
    const messages = [message(), message(), message()];
    messages.forEach(msg => {
      msg.timestamp = new Date(9_400);
    });
    const work = worker.queue(batch(messages), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    monotonic = 600;
    wall.mockReturnValue(10_600);
    first.resolve(acknowledgement());
    second.resolve(acknowledgement());
    await work;
    expect(
      processingLogs().filter(log => log.event === 'usage_ingest_processing')[2]
    ).toMatchObject({
      handler_entry_queue_age_ms: 600,
      slot_wait_ms: 500,
      queue_wait_ms: 1200,
      writer_duration_ms: 0,
    });
  });

  it('waits for each validated acknowledgement before ACK', async () => {
    const { fetch, logs, processingLogs } = setup();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const timestamp = Date.parse(usage.core.created_at);
    vi.spyOn(Date, 'now').mockReturnValue(timestamp + 2000);
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const secondEvent = {
      ...usage,
      core: { ...usage.core, id: '4f2504e0-4f89-11d3-9a0c-0305e82c3302' },
      bouncer_usage_event: { request_id: 'request-2', payload: { spend: 1234 } },
    };
    const messages = [message({ ...usage, extra: 'strip-me' }), message(secondEvent)];
    messages.forEach(msg => {
      msg.timestamp = new Date(timestamp + 1500);
    });
    const work = worker.queue(batch(messages), env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(messages[1].ack).not.toHaveBeenCalled();
    expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toEqual([]);
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual(wireUsage);
    expect(JSON.parse(fetch.mock.calls[1][1]?.body as string)).toEqual(
      toUsageRecordWireBody(secondEvent)
    );
    clock.mockReturnValue(375);
    vi.spyOn(Date, 'now').mockReturnValue(timestamp + 2275);
    first.resolve(acknowledgement());
    await vi.waitFor(() => expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith());
    expect(messages[1].ack).not.toHaveBeenCalled();
    clock.mockReturnValue(500);
    vi.spyOn(Date, 'now').mockReturnValue(timestamp + 2400);
    second.resolve(acknowledgement('duplicate', secondEvent.core.id));
    await work;
    expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith();
    expect(messages.every(msg => msg.retry.mock.calls.length === 0)).toBe(true);
    expect(processingLogs().filter(log => log.event === 'usage_ingest_processing')).toEqual([
      {
        level: 'info',
        event: 'usage_ingest_processing',
        queue: 'usage',
        batch_id: expect.any(String),
        batch_size: 2,
        handler_entry_at_ms: timestamp + 2000,
        outcome: 'recorded',
        queue_action: 'ack',
        usage_id: usage.core.id,
        queue_message_id: messages[0].id,
        delivery_attempts: 1,
        queue_wait_ms: 500,
        event_age_ms: 2275,
        writer_duration_ms: 275,
      },
      {
        level: 'info',
        event: 'usage_ingest_processing',
        queue: 'usage',
        batch_id: expect.any(String),
        batch_size: 2,
        handler_entry_at_ms: timestamp + 2000,
        outcome: 'duplicate',
        queue_action: 'ack',
        usage_id: secondEvent.core.id,
        queue_message_id: messages[1].id,
        delivery_attempts: 1,
        queue_wait_ms: 500,
        event_age_ms: 2400,
        writer_duration_ms: 400,
      },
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
    const heldBody = {
      ...usage,
      core: { ...usage.core, id: '4f2504e0-4f89-41d3-9a0c-0305e82c3301' },
    };
    const siblingBody = {
      ...usage,
      core: { ...usage.core, id: '4f2504e0-4f89-41d3-9a0c-0305e82c3302' },
    };
    const classOnly = message(enkryptMessage);
    const held = { ...message(heldBody), id: 'queue-2' };
    const sibling = { ...message(siblingBody), id: 'queue-3' };
    fetch.mockImplementation(async (url, options) => {
      if (url !== env.USAGE_WRITER_URL) {
        return Response.json(
          { error: 'Usage writer overloaded', reason: 'queue_limit' },
          { status: 429, headers: { 'x-usage-class-limit': 'non_llm' } }
        );
      }
      const body = JSON.parse(options?.body as string);
      if (body.core.id === heldBody.core.id) return pending.promise;
      return acknowledgement('recorded', body.core.id);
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
    'short-circuits remaining items after writer HTTP %s and settles in-flight writes',
    async status => {
      const { fetch, logs, processingLogs } = setup();
      const events = Array.from({ length: 4 }, (_, index) => ({
        ...usage,
        core: { ...usage.core, id: `4f2504e0-4f89-41d3-9a0c-0305e82c330${index}` },
      }));
      const inFlight = Promise.withResolvers<Response>();
      fetch.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options?.body as string);
        if (body.core.id === events[0].core.id) {
          return new Response('sensitive-response', { status });
        }
        if (body.core.id === events[1].core.id) return inFlight.promise;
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
        expect(messages[3].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 })
      );
      expect(messages[2].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(finished).toBe(false);
      expect(messages[1].ack).not.toHaveBeenCalled();
      inFlight.resolve(acknowledgement('recorded', events[1].core.id));
      const failure = await work;
      expect(failure).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
      expect(failure).not.toHaveProperty('cause');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(credentialTest.calls).toBe(2);
      expect(fetch.mock.calls.map(([, options]) => JSON.parse(options?.body as string))).toEqual(
        events.slice(0, 2).map(toUsageRecordWireBody)
      );
      expect(messages[0].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      expect(messages[0].ack).not.toHaveBeenCalled();
      expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[1].retry).not.toHaveBeenCalled();
      for (const index of [2, 3]) {
        expect(messages[index].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
        expect(messages[index].ack).not.toHaveBeenCalled();
        const outcome = processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === events[index].core.id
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
      }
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
    fetch.mockImplementation(async () => acknowledgement());
    logs[1].mockImplementation(value => {
      if (String(value).startsWith('{')) throw new Error('synthetic logging failure');
    });
    const messages = [message(), message()];
    await expect(worker.queue(batch(messages), env)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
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
      core: { ...usage.core, id: `4f2504e0-4f89-41d3-9a0c-0305e82c330${index}` },
    }));
  }
  it('caps outstanding writes at two with out-of-order completion', async () => {
    const { fetch, processingLogs } = setup();
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const inputEvents = events(5);
    const responses = inputEvents.map(() => Promise.withResolvers<Response>());
    let active = 0;
    let peak = 0;
    fetch.mockImplementation(() => {
      const index = fetch.mock.calls.length - 1;
      peak = Math.max(peak, ++active);
      return responses[index].promise.finally(() => active--);
    });
    const messages = inputEvents.map(event => message(event));
    const input = batch(messages);
    let finished = false;
    const work = Promise.resolve(worker.queue(input, env)).then(() => {
      finished = true;
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(messages.every(msg => msg.ack.mock.calls.length === 0)).toBe(true);
    // Leave the first writer pending while the other slot drains later messages.
    for (const index of [1, 2, 3, 4]) {
      now.mockReturnValue(10_000 + index * 1000);
      responses[index].resolve(
        acknowledgement(index === 1 ? 'duplicate' : 'recorded', inputEvents[index].core.id)
      );
      await vi.waitFor(() => expect(messages[index].ack).toHaveBeenCalledExactlyOnceWith());
      expect(fetch).toHaveBeenCalledTimes(Math.min(index + 2, 5));
      expect(messages[0].ack).not.toHaveBeenCalled();
      expect(finished).toBe(false);
    }
    responses[0].resolve(acknowledgement('recorded', inputEvents[0].core.id));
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
    expect(entries).toHaveLength(5);
    expect(outcomes).toHaveLength(5);
    expect(new Set(entries.map(log => log.batch_id)).size).toBe(1);
    expect(entries[0].batch_id).toEqual(expect.any(String));
    expect(entries.map(log => log.handler_entry_at_ms)).toEqual(Array(5).fill(10_000));
    expect(entries.map(log => log.message_start_at_ms)).toEqual([
      10_000, 10_000, 11_000, 12_000, 13_000,
    ]);
    for (const log of [...entries, ...outcomes]) {
      expect(log).toMatchObject({
        queue: input.queue,
        batch_id: entries[0].batch_id,
        batch_size: 5,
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
      const inputEvents = events(3);
      const credentialGate = Promise.withResolvers<void>();
      credentialTest.onCall = async call => {
        if (call === 2) await credentialGate.promise;
      };
      fetch.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options?.body as string);
        if (body.core.id === inputEvents[0].core.id) return new Response(null, { status });
        throw new Error('unexpected writer call');
      });
      const messages = inputEvents.map((event, index) => ({
        ...message(event),
        id: `queue-${index}`,
      }));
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
      for (const index of [1, 2]) {
        expect(
          processingLogs().find(
            log =>
              log.event === 'usage_ingest_processing' && log.usage_id === inputEvents[index].core.id
          )
        ).toMatchObject({
          outcome: 'unavailable',
          reason: 'batch_overloaded',
          queue_action: 'retry',
          retry_class: 'conservative',
        });
      }
    }
  );

  it.each([429, 503])(
    'waits for all dispositions before rejecting concurrent HTTP %s overload',
    async status => {
      const { fetch, processingLogs } = setup();
      const inputEvents = events(5);
      const pending = Promise.withResolvers<Response>();
      fetch.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options?.body as string);
        if (body.core.id === inputEvents[0].core.id) return pending.promise;
        if (body.core.id === inputEvents[1].core.id) return new Response(null, { status });
        throw new Error('unexpected writer call');
      });
      const messages = inputEvents.map((event, index) => ({
        ...message(index === 2 ? { kind: 'other_usage' } : index === 3 ? null : event),
        id: `queue-${index}`,
      }));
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
      pending.resolve(acknowledgement('recorded', inputEvents[0].core.id));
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
    fetch
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(acknowledgement('duplicate', inputEvents[2].core.id));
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
    await vi.waitFor(() => expect(messages[2].ack).toHaveBeenCalledExactlyOnceWith());
    expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith();
    expect(messages[1].ack).not.toHaveBeenCalled();
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(finished).toBe(false);
    pending.resolve(acknowledgement('recorded', inputEvents[0].core.id));
    expect(await work).toBe(failure);
    for (const index of [0, 2]) {
      expect(messages[index].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[index].retry).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves attempted dispositions when a queue method throws and completes later messages', async () => {
    const { fetch } = setup();
    fetch.mockImplementation(async () => acknowledgement());
    const messages = [message(), message(), message()];
    messages[0].ack.mockImplementation(() => {
      throw new Error('ack failed');
    });
    await expect(worker.queue(batch(messages), env)).rejects.toThrow('ack failed');
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
      expect(msg.retry).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledTimes(3);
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
      const inputEvents = Array.from({ length: 4 }, (_, index) => ({
        ...usage,
        core: { ...usage.core, id: `4f2504e0-4f89-41d3-9a0c-0305e82c330${index}` },
      }));
      const first = Promise.withResolvers<Response>();
      fetch.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options?.body as string);
        if (body.core.id === inputEvents[0].core.id) return first.promise;
        if (body.core.id === inputEvents[1].core.id) return new Response(null, { status });
        throw new Error('unexpected writer call');
      });
      const messages = inputEvents.map((event, index) => ({
        ...message(event),
        id: `queue-${index}`,
      }));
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
      first.resolve(acknowledgement('recorded', inputEvents[0].core.id));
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
    fetch.mockImplementation(async () => acknowledgement());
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
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(input.ackAll).not.toHaveBeenCalled();
    expect(input.retryAll).not.toHaveBeenCalled();
  });
});

describe('native retry classification and launch budget', () => {
  it.each(['mismatched', 'timeout', 'malformed'] as const)(
    'settles six items with two slots, classified retries and an ambiguous %s',
    async failure => {
      const { fetch, processingLogs } = setup();
      const inputEvents = Array.from({ length: 6 }, (_, index) => ({
        ...usage,
        core: { ...usage.core, id: `4f2504e0-4f89-41d3-9a0c-0305e82c330${index}` },
      }));
      const held = Promise.withResolvers<Response>();
      fetch.mockImplementation(async (_url, options) => {
        const event = JSON.parse(options?.body as string);
        const index = inputEvents.findIndex(input => input.core.id === event.core.id);
        if (index === 0) return held.promise;
        if (index === 1) return acknowledgement('duplicate', event.core.id);
        if (index === 2) return new Response(null, { status: 400 });
        if (index === 3) return new Response(null, { status: 401 });
        if (index === 4) {
          if (failure === 'timeout') {
            if (options?.signal instanceof AbortSignal) {
              // A pre-aborted fixture retains the real client's timeout classification.
              throw new Error('synthetic transport failure');
            }
          }
          return failure === 'malformed'
            ? Response.json({ secret: 'sensitive-response' })
            : acknowledgement('recorded', 'wrong-id');
        }
        return Response.json(
          { error: 'Usage writer overloaded', reason: 'pool_busy' },
          { status: 429 }
        );
      });
      if (failure === 'timeout') {
        const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
        let signals = 0;
        vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
          ++signals === 5 ? AbortSignal.abort() : nativeTimeout(ms)
        );
      }
      const messages = inputEvents.map((event, index) => ({
        ...message(event),
        id: `queue-${index}`,
        attempts: index === 5 ? 3 : index + 1,
      }));
      let finished = false;
      const work = Promise.resolve(worker.queue(batch(messages), env)).catch(error => {
        finished = true;
        return error;
      });
      await vi.waitFor(() => expect(messages[5].retry).toHaveBeenCalledTimes(1));
      expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith();
      expect(finished).toBe(false);
      expect(messages[0].ack).not.toHaveBeenCalled();
      held.resolve(acknowledgement('recorded', inputEvents[0].core.id));
      expect(await work).toMatchObject({ message: 'Usage writer overloaded (HTTP 429/503)' });
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      expect(messages[5].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 4 });
      for (const index of [2, 3, 4])
        expect(messages[index].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
      for (const index of [0, 1]) expect(messages[index].retry).not.toHaveBeenCalled();
      for (const index of [2, 3, 4, 5]) expect(messages[index].ack).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(6);
      expect(fetch.mock.calls.map(([, options]) => JSON.parse(options?.body as string))).toEqual(
        inputEvents.map(toUsageRecordWireBody)
      );
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === inputEvents[5].core.id
        )
      ).toMatchObject({
        retry_class: 'admission',
        admission_reason: 'pool_busy',
        retry_delay_seconds: 4,
      });
      expect(
        processingLogs().find(
          log => log.event === 'usage_ingest_processing' && log.usage_id === inputEvents[4].core.id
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
      fetch.mockImplementation(async () => {
        now = elapsed;
        return acknowledgement();
      });
      const messages = [message(), message()];
      await worker.queue(batch(messages), env);
      const launched = elapsed <= 660_000;
      expect(fetch).toHaveBeenCalledTimes(launched ? 2 : 1);
      expect(messages[0].ack).toHaveBeenCalledExactlyOnceWith();
      if (launched) expect(messages[1].ack).toHaveBeenCalledExactlyOnceWith();
      else {
        expect(messages[1].ack).not.toHaveBeenCalled();
        expect(messages[1].retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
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
    fetch.mockImplementation(async () => {
      now += 160_000;
      return acknowledgement();
    });
    const messages = Array.from({ length: 9 }, () => message());
    await worker.queue(batch(messages), env);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(timeout.mock.calls).toEqual(Array.from({ length: 5 }, () => [160_000]));
    expect(now).toBe(800_000);
    for (const msg of messages.slice(0, 5)) expect(msg.ack).toHaveBeenCalledExactlyOnceWith();
    for (const msg of messages.slice(5)) {
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    }
  });

  it('keeps six slow successes in three parallel waves with no retries or local extra calls', async () => {
    const { fetch } = setup();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const pending = Array.from({ length: 6 }, () => Promise.withResolvers<Response>());
    pending.forEach(item => fetch.mockReturnValueOnce(item.promise));
    const messages = Array.from({ length: 6 }, () => message());
    const work = worker.queue(batch(messages), env);
    for (let wave = 0; wave < 3; wave++) {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes((wave + 1) * 2));
      now = (wave + 1) * 160_000;
      pending[wave * 2].resolve(acknowledgement());
      pending[wave * 2 + 1].resolve(acknowledgement());
    }
    await work;
    expect(now).toBe(480_000);
    expect(fetch).toHaveBeenCalledTimes(6);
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

    expect(fetch).toHaveBeenCalledTimes(4);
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
    const peerRecord = {
      ...enkryptRecord,
      id: '00000000-0000-4000-8000-000000000099',
      microdollarUsageId: '00000000-0000-4000-8000-000000000199',
    };
    const held = Promise.withResolvers<Response>();
    const peerHeld = Promise.withResolvers<Response>();
    const singleStarted = Promise.withResolvers<void>();
    fetch.mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
      const body = JSON.parse(init.body) as { records?: unknown; id?: string };
      if (body.records !== undefined) {
        const firstId = (body.records as { id: string }[])[0].id;
        if (firstId === records[0].id) return new Response(null, { status: 400 });
        return new Response(null, { status: 503 });
      }
      if (body.id === peerRecord.id) return peerHeld.promise;
      singleStarted.resolve();
      return held.promise;
    });
    const batchMsg = message(batchBody(records));
    const peerMsg = message({ kind: 'enkrypt_usage', v: 1, record: peerRecord });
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
    const [llmOutcome, enkryptOutcome, exaOutcome] = outcomes(processingLogs);
    expect(llmOutcome).not.toHaveProperty('usage_kind');
    expect(enkryptOutcome).toMatchObject({
      usage_id: enkryptRecord.id,
      usage_kind: 'enkrypt_usage',
    });
    expect(exaOutcome).toMatchObject({ usage_id: exaRecord.id, usage_kind: 'exa_usage' });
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
