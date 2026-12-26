import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsageRecordRequestSchema, toUsageRecordWireBody } from '@kilocode/usage-contracts';
import { readBoundedJsonBody } from './publish-body';
import { handleFetch, MAX_USAGE_BYTES, type Env } from './publish-usage';
import { usage, wireUsage } from './usage.test-fixture';

afterEach(() => vi.restoreAllMocks());

describe('production ingress timing', () => {
  it.each([
    { duration: 10, fail: false },
    { duration: 999.5, fail: false },
    { duration: 1000, fail: false },
    { duration: 10, fail: true },
  ])('reports every send with full boundaries: $duration $fail', async ({ duration, fail }) => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(10)
      .mockReturnValue(10 + duration);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = fail
      ? vi.fn().mockRejectedValue(new Error('secret'))
      : vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const response = await handleFetch(
      new Request('https://test.invalid/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(usage),
      }),
      env
    );
    expect(response.status).toBe(fail ? 503 : 202);
    expect(send).toHaveBeenCalledTimes(1);
    const calls = [...info.mock.calls, ...warn.mock.calls];
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[0][0]))).toEqual({
      level: 'info',
      event: 'usage_ingest_enqueue_start',
      usage_id: usage.core.id,
      publisher_entry_at_ms: expect.any(Number),
      before_send_at_ms: expect.any(Number),
    });
    expect(JSON.parse(String(calls[1][0]))).toEqual({
      level: fail ? 'warn' : 'info',
      event: 'usage_ingest_enqueue',
      usage_id: usage.core.id,
      outcome: fail ? 'unavailable' : 'accepted',
      ...(fail
        ? {}
        : {
            publisher_entry_at_ms: expect.any(Number),
            before_send_at_ms: expect.any(Number),
          }),
      after_send_at_ms: expect.any(Number),
      send_duration_ms: Math.round(duration),
    });
  });

  it.each([
    { name: 'missing authorization', status: 401, authorization: undefined, body: '{}' },
    { name: 'invalid JSON', status: 400, authorization: 'Bearer secret', body: '{' },
    {
      name: 'oversized body',
      status: 413,
      authorization: 'Bearer secret',
      body: 'x'.repeat(MAX_USAGE_BYTES + 1),
    },
  ])(
    'rejects $name before emitting enqueue diagnostics',
    async ({ status, authorization, body }) => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const send = vi.fn().mockResolvedValue(undefined);
      const env = {
        STS_ENVIRONMENT: 'development',
        USAGE_INGEST_PUBLISH_SECRET: 'secret',
        USAGE_INGEST_QUEUE: { send },
      } as unknown as Env;
      const response = await handleFetch(
        new Request('https://test.invalid/usage', {
          method: 'POST',
          headers: authorization ? { authorization } : undefined,
          body,
        }),
        env
      );
      expect(response.status).toBe(status);
      expect(send).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
      if (status === 400) {
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          JSON.stringify({
            level: 'warn',
            event: 'usage_ingest_rejected',
            category: 'malformed_json',
          })
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
    }
  );

  it('skips payload serialization and UTF-8 encoding on the small non-Bouncer fast path', async () => {
    // Pre-encode the body so the assertion observes the handler, not the runtime's body reader.
    const body = new TextEncoder().encode(JSON.stringify(usage));
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const request = new Request('https://test.invalid/usage', {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body,
    });
    const stringify = vi.spyOn(JSON, 'stringify');
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    const response = await handleFetch(request, env);
    expect(response.status).toBe(202);
    expect(safeParse).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(wireUsage, { contentType: 'json' });
    expect(
      stringify.mock.calls.some(
        ([value]) => value !== null && typeof value === 'object' && 'core' in value
      )
    ).toBe(false);
    expect(
      encode.mock.calls.some(([text]) => typeof text === 'string' && text.includes(usage.core.id))
    ).toBe(false);
  });

  it('still serializes small payloads that carry a Bouncer event', async () => {
    const body = JSON.stringify({
      ...usage,
      bouncer_usage_event: { request_id: 'synthetic', payload: { nested: 0 } },
    });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const stringify = vi.spyOn(JSON, 'stringify');
    const response = await handleFetch(
      new Request('https://test.invalid/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body,
      }),
      env
    );
    expect(response.status).toBe(202);
    expect(
      stringify.mock.calls.some(
        ([value]) =>
          value !== null &&
          typeof value === 'object' &&
          'bouncer_usage_event' in value &&
          'core' in value
      )
    ).toBe(true);
  });

  it.each([false, true])('isolates a throwing log sink when failure is %s', async fail => {
    vi.spyOn(console, fail ? 'warn' : 'info').mockImplementation(() => {
      throw new Error('sink');
    });
    const send = fail
      ? vi.fn().mockRejectedValue(new Error('queue'))
      : vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    const response = await handleFetch(
      new Request('https://test.invalid/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(usage),
      }),
      env
    );
    expect(response.status).toBe(fail ? 503 : 202);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const TRACESTATE = 'kilo=test';

describe('trace context propagation', () => {
  function requestWithHeaders(headers: Record<string, string>) {
    return new Request('https://test.invalid/usage', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', ...headers },
      body: JSON.stringify(usage),
    });
  }

  function parseLogs(info: { mock: { calls: unknown[][] } }) {
    return info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
  }

  it('attaches a valid trace context to the queued message and logs trace_id', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;

    const response = await handleFetch(
      requestWithHeaders({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
      env
    );

    expect(response.status).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      core: { id: usage.core.id },
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    const logs = parseLogs(info);
    expect(logs.find(log => log.event === 'usage_ingest_enqueue_start')).toMatchObject({
      trace_id: TRACE_ID,
    });
    expect(logs.find(log => log.event === 'usage_ingest_enqueue')).toMatchObject({
      trace_id: TRACE_ID,
    });
  });

  it.each([
    {
      name: 'rejects asynchronously',
      createSend: () => vi.fn().mockRejectedValue(new Error('queue')),
    },
    {
      name: 'throws synchronously',
      createSend: () =>
        vi.fn(() => {
          throw new Error('queue');
        }),
    },
  ])('logs trace_id when the queue send $name', async ({ createSend }) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = createSend();
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;

    const response = await handleFetch(
      requestWithHeaders({ traceparent: TRACEPARENT, tracestate: TRACESTATE }),
      env
    );

    expect(response.status).toBe(503);
    expect(send).toHaveBeenCalledTimes(1);
    const infoLogs = parseLogs(info);
    const warnLogs = parseLogs(warn);
    expect(infoLogs.find(log => log.event === 'usage_ingest_enqueue_start')).toMatchObject({
      trace_id: TRACE_ID,
    });
    expect(warnLogs.find(log => log.event === 'usage_ingest_enqueue')).toMatchObject({
      outcome: 'unavailable',
      trace_id: TRACE_ID,
    });
  });

  it('drops the whole context for a malformed traceparent', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;

    const response = await handleFetch(
      requestWithHeaders({
        traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`,
        tracestate: TRACESTATE,
      }),
      env
    );

    expect(response.status).toBe(202);
    expect(send.mock.calls[0][0]).not.toHaveProperty('trace_context');
    for (const log of parseLogs(info)) expect(log).not.toHaveProperty('trace_id');
  });

  it('drops only a malformed tracestate while keeping a valid traceparent', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;

    const response = await handleFetch(
      requestWithHeaders({ traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) }),
      env
    );

    expect(response.status).toBe(202);
    expect(send.mock.calls[0][0]).toMatchObject({
      trace_context: { traceparent: TRACEPARENT },
    });
    expect(send.mock.calls[0][0].trace_context).not.toHaveProperty('tracestate');
    expect(parseLogs(info).find(log => log.event === 'usage_ingest_enqueue_start')).toMatchObject({
      trace_id: TRACE_ID,
    });
  });

  it('adds no trace fields for an untraced request', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;

    const response = await handleFetch(requestWithHeaders({}), env);

    expect(response.status).toBe(202);
    expect(send.mock.calls[0][0]).not.toHaveProperty('trace_context');
    for (const log of parseLogs(info)) expect(log).not.toHaveProperty('trace_id');
  });
});

describe('specialized usage validation and wire construction', () => {
  function setup() {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: 'secret',
      USAGE_INGEST_QUEUE: { send },
    } as unknown as Env;
    return { info, warn, send, env };
  }

  function request(body: BodyInit, headers: Record<string, string> = {}) {
    return new Request('https://test.invalid/usage', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', ...headers },
      body,
    });
  }

  it('matches the schema wire body for routing metadata, legacy keys, and explicit null Bouncer', async () => {
    const { send, env } = setup();
    const raw = {
      ...usage,
      extra: 'drop',
      core: { ...usage.core, cache_discount: 12, abuse_classification: 200, extra: 'drop' },
      metadata: {
        ...usage.metadata,
        fresh_pick_mode: 2,
        routing_mode_setting: 99,
        routing_candidates: [
          {
            model: 'vendor/model',
            variant: 'effort:high',
            accuracy: 0.5,
            avgCostUsd: 0.01,
            estimatedRequestCostUsd: 0.02,
            private: 'drop',
          },
          { model: 'vendor/other', accuracy: 0, avgCostUsd: 0 },
        ],
        routing_candidate_count: 12,
        task_type: 2,
        subtask_type: 'future',
        picked_model: 'vendor/pick',
        message_id: 'legacy-message',
        extra: 'drop',
      },
      bouncer_usage_event: null,
    };
    const expected = {
      ...toUsageRecordWireBody(UsageRecordRequestSchema.parse(raw)),
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    };
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    const response = await handleFetch(
      request(JSON.stringify(raw), { traceparent: TRACEPARENT, tracestate: TRACESTATE }),
      env
    );
    expect(response.status).toBe(202);
    expect(safeParse).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(expected, { contentType: 'json' });
    expect(send.mock.calls[0][0]).toHaveProperty('bouncer_usage_event', null);
  });

  it('uses the fast path for explicit null Bouncer fields without serialization or schema fallback', async () => {
    const payload = { ...usage, bouncer_usage_event: null };
    const expected = toUsageRecordWireBody(UsageRecordRequestSchema.parse(payload));
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const { send, env } = setup();
    const stringify = vi.spyOn(JSON, 'stringify');
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    const response = await handleFetch(request(body), env);
    expect(response.status).toBe(202);
    expect(safeParse).not.toHaveBeenCalled();
    expect(
      stringify.mock.calls.some(
        ([value]) => value !== null && typeof value === 'object' && 'core' in value
      )
    ).toBe(false);
    expect(
      encode.mock.calls.some(([text]) => typeof text === 'string' && text.includes(usage.core.id))
    ).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith(expected, { contentType: 'json' });
  });

  it('fast-paths nullable metadata status with a Bouncer event without schema fallback', async () => {
    const raw = {
      ...usage,
      metadata: { ...usage.metadata, status_code: null },
      bouncer_usage_event: {
        request_id: 'synthetic-rejection-fixture',
        payload: { 'synthetic-marker': 'synthetic-marker' },
      },
    };
    const expected = toUsageRecordWireBody(UsageRecordRequestSchema.parse(raw));
    const { send, env } = setup();
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    const response = await handleFetch(request(JSON.stringify(raw)), env);
    expect(response.status).toBe(202);
    expect(safeParse).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(expected, { contentType: 'json' });
  });

  it('keeps absent and object Bouncer fields distinct and matches schema projection', async () => {
    const { send, env } = setup();
    expect((await handleFetch(request(JSON.stringify(usage)), env)).status).toBe(202);
    expect(send.mock.calls[0][0]).not.toHaveProperty('bouncer_usage_event');
    send.mockClear();

    const withBouncer = {
      ...usage,
      bouncer_usage_event: {
        request_id: 'synthetic-request',
        payload: { spend: 1234 },
        extra: 'drop',
      },
    };
    const expected = toUsageRecordWireBody(UsageRecordRequestSchema.parse(withBouncer));
    expect((await handleFetch(request(JSON.stringify(withBouncer)), env)).status).toBe(202);
    expect(send).toHaveBeenCalledExactlyOnceWith(expected, { contentType: 'json' });
  });

  it('falls back to the schema for an own __proto__ key in Bouncer data', async () => {
    const { send, env } = setup();
    const body = JSON.stringify({
      ...usage,
      bouncer_usage_event: { request_id: 'synthetic-request', payload: { spend: 1 } },
    }).replace('"payload":{"spend":1}', '"payload":{"__proto__":{"synthetic":true}}');
    const direct = UsageRecordRequestSchema.safeParse(JSON.parse(body));
    const response = await handleFetch(request(body), env);
    expect(response.status).toBe(direct.success ? 202 : 400);
    if (direct.success) {
      expect(send).toHaveBeenCalledExactlyOnceWith(toUsageRecordWireBody(direct.data), {
        contentType: 'json',
      });
    } else {
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('accepts leap-day timestamps and column-shaped organization ids without schema fallback', async () => {
    const raw = {
      ...usage,
      core: {
        ...usage.core,
        created_at: '2024-02-29T23:59:59.123Z',
        organization_id: '00000000-0000-4000-8000-000000000001',
      },
    };
    const expected = toUsageRecordWireBody(UsageRecordRequestSchema.parse(raw));
    const safeParse = vi.spyOn(UsageRecordRequestSchema, 'safeParse');
    const { send, env } = setup();
    expect((await handleFetch(request(JSON.stringify(raw)), env)).status).toBe(202);
    expect(safeParse).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(expected, { contentType: 'json' });
  });

  it.each([
    {
      name: 'a non-leap-year February date',
      patch: { core: { ...usage.core, created_at: '2026-02-29T00:00:00Z' } },
    },
    {
      name: 'an organization id that is not a GUID',
      patch: { core: { ...usage.core, organization_id: 'org-456' } },
    },
    {
      name: 'a UUID version outside the supported range',
      patch: {
        core: {
          ...usage.core,
          id: ['00000000', '0000', '9000', '8000', '000000000001'].join('-'),
        },
      },
    },
    {
      name: 'a non-string additive metadata field',
      patch: { metadata: { ...usage.metadata, client_request_id: 123 } },
    },
    {
      name: 'an unsafe integer status code',
      patch: {
        metadata: { ...usage.metadata, status_code: Number.MAX_SAFE_INTEGER + 2 },
      },
    },
  ])('rejects $name through schema diagnostics', async ({ patch }) => {
    const { warn, send, env } = setup();
    const response = await handleFetch(request(JSON.stringify({ ...usage, ...patch })), env);
    expect(response.status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const events = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'warn',
      event: 'usage_ingest_rejected',
      category: 'schema_failure',
    });
  });
});

describe('readBoundedJsonBody', () => {
  function request(body?: BodyInit) {
    return new Request('https://test.invalid/usage', { method: 'POST', body });
  }

  it('returns the parsed value and raw UTF-8 byte length', async () => {
    const bytes = new TextEncoder().encode('{"x":"é"}');
    const result = await readBoundedJsonBody(request(bytes), MAX_USAGE_BYTES, vi.fn());
    expect(result).toEqual({ ok: true, value: { x: 'é' }, byteLength: bytes.byteLength });
    expect(bytes.byteLength).toBeGreaterThan('{"x":"é"}'.length);
  });

  it.each([
    ['missing body', undefined, 'missing_body', 'TypeError'],
    ['invalid UTF-8', new Uint8Array([0xff]), 'invalid_utf8', 'TypeError'],
    ['malformed JSON', '{"x":', 'malformed_json', 'SyntaxError'],
  ])(
    'rejects %s with 400 and classifies the failure stage',
    async (_label, body, category, name) => {
      const logRejected = vi.fn();
      const result = await readBoundedJsonBody(request(body), MAX_USAGE_BYTES, logRejected);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.response.status).toBe(400);
      await expect(result.response.json()).resolves.toEqual({ error: 'Invalid JSON' });
      expect(logRejected.mock.calls).toEqual(
        category === 'missing_body' ? [[category]] : [[category, { error_name: name }]]
      );
    }
  );

  it('returns 413 without logging when the body exceeds the byte limit', async () => {
    const logRejected = vi.fn();
    const result = await readBoundedJsonBody(
      request('x'.repeat(MAX_USAGE_BYTES + 1)),
      MAX_USAGE_BYTES,
      logRejected
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(413);
    await expect(result.response.json()).resolves.toEqual({ error: 'Usage payload too large' });
    expect(logRejected).not.toHaveBeenCalled();
  });
});
