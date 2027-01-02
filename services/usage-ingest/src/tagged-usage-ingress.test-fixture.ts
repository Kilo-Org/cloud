import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleFetch, type Env } from './publish-usage';
import { usage } from './usage.test-fixture';

export const taggedUsagePublishSecret = 'synthetic-publish-secret';

const anyNumber: unknown = expect.any(Number);
const anyArray: unknown = expect.any(Array);

type MockFunction = ReturnType<typeof vi.fn>;
type LogRecord = Record<string, unknown>;

export type TaggedUsageIngressSpec = {
  path: string;
  kind: string;
  record: { id: string };
  message: unknown;
  maxBytes: number;
  oversizedBody: () => unknown;
  leakValue: string;
  rejectedBodies: readonly (readonly [label: string, body: unknown])[];
  sensitiveValues: readonly (string | null | undefined)[];
};

export type TaggedUsageIngressHarness = {
  readonly path: string;
  readonly kind: string;
  readonly record: { id: string };
  readonly message: unknown;
  readonly maxBytes: number;
  logs: () => LogRecord[];
  env: (overrides?: Partial<Env>) => Env;
  post: (
    path: string,
    body: BodyInit | null,
    authorization?: string,
    method?: string,
    headers?: Record<string, string>
  ) => Request;
  trackedBody: (text: string) => { body: ReadableStream<Uint8Array>; pull: MockFunction };
  expectNoRecordValues: () => void;
  get send(): MockFunction;
  set send(value: MockFunction);
};

export function createTaggedUsageIngressHarness(
  spec: TaggedUsageIngressSpec
): TaggedUsageIngressHarness {
  let send: MockFunction = vi.fn();
  let sharedSend: MockFunction = vi.fn();
  let readLogs = (): LogRecord[] => [];

  beforeEach(() => {
    send = vi.fn().mockResolvedValue(undefined);
    sharedSend = vi.fn().mockResolvedValue(undefined);
    const sinks = [vi.spyOn(console, 'info'), vi.spyOn(console, 'warn')];
    sinks.forEach(sink => sink.mockImplementation(() => {}));
    readLogs = () =>
      sinks.flatMap(sink => sink.mock.calls.map(([line]) => JSON.parse(String(line)) as LogRecord));
  });
  afterEach(() => {
    // Tagged usage uses the dedicated queue only, never the shared queue, even after a failure.
    expect(sharedSend).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  const logs = () => readLogs();
  const env = (overrides: Partial<Env> = {}): Env =>
    ({
      STS_ENVIRONMENT: 'development',
      USAGE_INGEST_PUBLISH_SECRET: taggedUsagePublishSecret,
      USAGE_INGEST_QUEUE: { send: sharedSend },
      USAGE_INGEST_ENKRYPT_QUEUE: { send },
      ...overrides,
    }) as unknown as Env;

  const post = (
    path: string,
    body: BodyInit | null,
    authorization?: string,
    method = 'POST',
    traceHeaders: Record<string, string> = {}
  ) =>
    new Request(`https://test.invalid${path}`, {
      method,
      headers: {
        ...(authorization ? { authorization } : {}),
        ...traceHeaders,
      },
      body,
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    });

  const trackedBody = (text: string) => {
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    });
    return { body: new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }), pull };
  };

  const expectNoRecordValues = () => {
    const logged = JSON.stringify(logs());
    for (const value of [taggedUsagePublishSecret, ...spec.sensitiveValues])
      if (value) expect(logged).not.toContain(value);
  };

  return {
    path: spec.path,
    kind: spec.kind,
    record: spec.record,
    message: spec.message,
    maxBytes: spec.maxBytes,
    logs,
    env,
    post,
    trackedBody,
    expectNoRecordValues,
    get send() {
      return send;
    },
    set send(value: MockFunction) {
      send = value;
    },
  };
}

export function describeTaggedUsageIngress(
  spec: TaggedUsageIngressSpec
): TaggedUsageIngressHarness {
  const harness = createTaggedUsageIngressHarness(spec);
  const { path, kind, record, message, maxBytes, post, env } = harness;
  const rejectedCases: [string, unknown][] = [
    ['an LLM usage body', usage],
    ...spec.rejectedBodies.map(([label, body]): [string, unknown] => [label, body]),
  ];

  describe(`${path} ingress`, () => {
    it('enqueues exactly one tagged envelope on the dedicated queue and returns 202', async () => {
      const response = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`),
        env()
      );
      expect(response.status).toBe(202);
      expect(await response.text()).toBe('');
      expect(harness.send).toHaveBeenCalledExactlyOnceWith(message, { contentType: 'json' });
      expect(harness.logs()).toEqual([
        {
          level: 'info',
          event: 'usage_ingest_enqueue_start',
          usage_id: record.id,
          usage_kind: kind,
          publisher_entry_at_ms: anyNumber,
          before_send_at_ms: anyNumber,
        },
        {
          level: 'info',
          event: 'usage_ingest_enqueue',
          usage_id: record.id,
          usage_kind: kind,
          outcome: 'accepted',
          publisher_entry_at_ms: anyNumber,
          before_send_at_ms: anyNumber,
          after_send_at_ms: anyNumber,
          send_duration_ms: anyNumber,
        },
      ]);
      harness.expectNoRecordValues();
    });

    it.each([
      ['missing', undefined],
      ['a wrong secret', 'Bearer wrong'],
      ['the bare secret', taggedUsagePublishSecret],
    ])(
      'returns 401 for %s authorization without reading the body',
      async (_label, authorization) => {
        const tracked = harness.trackedBody(JSON.stringify(record));
        const response = await handleFetch(post(path, tracked.body, authorization), env());
        expect(response.status).toBe(401);
        expect(tracked.pull).not.toHaveBeenCalled();
        expect(harness.send).not.toHaveBeenCalled();
        expect(harness.logs()).toEqual([]);
      }
    );

    it('returns 503 without reading the body when the publish secret is not configured', async () => {
      const tracked = harness.trackedBody(JSON.stringify(record));
      const response = await handleFetch(
        post(path, tracked.body, `Bearer ${taggedUsagePublishSecret}`),
        env({ USAGE_INGEST_PUBLISH_SECRET: undefined })
      );
      expect(response.status).toBe(503);
      expect(tracked.pull).not.toHaveBeenCalled();
      expect(harness.send).not.toHaveBeenCalled();
    });

    it.each(rejectedCases)(
      'returns 400 for %s and logs only issue codes and paths',
      async (_label, body) => {
        const response = await handleFetch(
          post(path, JSON.stringify(body), `Bearer ${taggedUsagePublishSecret}`),
          env()
        );
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: 'Invalid usage payload' });
        expect(harness.send).not.toHaveBeenCalled();
        expect(harness.logs()).toEqual([
          {
            level: 'warn',
            event: 'usage_ingest_rejected',
            usage_kind: kind,
            category: 'schema_failure',
            issues: anyArray,
            omitted_issue_count: anyNumber,
          },
        ]);
        harness.expectNoRecordValues();
      }
    );

    it.each([
      ['malformed JSON', `{"x":"${spec.leakValue}`, 'malformed_json', 'SyntaxError'],
      ['invalid UTF-8', new Uint8Array([0xff]), 'invalid_utf8', 'TypeError'],
      ['a missing body', null, 'missing_body', undefined],
    ])(
      'rejects %s with 400 and logs only the failed stage',
      async (_label, body, category, name) => {
        const response = await handleFetch(
          post(path, body, `Bearer ${taggedUsagePublishSecret}`),
          env()
        );
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON' });
        expect(harness.send).not.toHaveBeenCalled();
        expect(harness.logs()).toEqual([
          {
            level: 'warn',
            event: 'usage_ingest_rejected',
            usage_kind: kind,
            category,
            ...(name === undefined ? {} : { error_name: name }),
          },
        ]);
        harness.expectNoRecordValues();
      }
    );

    it('rejects an oversized body with 413 before parsing it', async () => {
      const oversized = JSON.stringify(spec.oversizedBody());
      const response = await handleFetch(
        post(path, oversized, `Bearer ${taggedUsagePublishSecret}`),
        env()
      );
      expect(maxBytes).toBe(spec.maxBytes);
      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual({ error: 'Usage payload too large' });
      expect(harness.send).not.toHaveBeenCalled();
    });

    it.each([
      ['rejects', () => vi.fn().mockRejectedValue(new Error(taggedUsagePublishSecret))],
      [
        'throws',
        () =>
          vi.fn(() => {
            throw new Error(taggedUsagePublishSecret);
          }),
      ],
    ])('returns 503 when the queue send %s', async (_label, failingSend) => {
      harness.send = failingSend();
      const response = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`),
        env()
      );
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: 'Queue unavailable' });
      expect(harness.send).toHaveBeenCalledOnce();
      expect(harness.logs().at(-1)).toEqual({
        level: 'warn',
        event: 'usage_ingest_enqueue',
        usage_id: record.id,
        usage_kind: kind,
        outcome: 'unavailable',
        error_name: 'Error',
        after_send_at_ms: anyNumber,
        send_duration_ms: anyNumber,
      });
      harness.expectNoRecordValues();
    });

    const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
    const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
    const TRACESTATE = 'kilo=test';

    it('attaches trace_context for a valid trace without changing the strict envelope fields', async () => {
      const response = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`, 'POST', {
          traceparent: TRACEPARENT,
          tracestate: TRACESTATE,
        }),
        env()
      );
      expect(response.status).toBe(202);
      expect(harness.send).toHaveBeenCalledExactlyOnceWith(
        {
          ...(message as Record<string, unknown>),
          trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
        },
        { contentType: 'json' }
      );
      expect(harness.logs()).toEqual([
        expect.objectContaining({
          event: 'usage_ingest_enqueue_start',
          trace_id: TRACE_ID,
        }),
        expect.objectContaining({
          event: 'usage_ingest_enqueue',
          outcome: 'accepted',
          trace_id: TRACE_ID,
        }),
      ]);
    });

    it('keeps the valid traceparent for logs and the envelope when tracestate is malformed', async () => {
      const response = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`, 'POST', {
          traceparent: TRACEPARENT,
          tracestate: 'k'.repeat(513),
        }),
        env()
      );
      expect(response.status).toBe(202);
      expect(harness.send).toHaveBeenCalledExactlyOnceWith(
        {
          ...(message as Record<string, unknown>),
          trace_context: { traceparent: TRACEPARENT },
        },
        { contentType: 'json' }
      );
      expect(harness.logs()[0]).toMatchObject({ trace_id: TRACE_ID });
      expect(harness.logs()[1]).toMatchObject({ trace_id: TRACE_ID });
      expect(JSON.stringify(harness.logs())).not.toContain(TRACEPARENT);
    });

    it('drops the whole trace context for a malformed traceparent', async () => {
      const response = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`, 'POST', {
          traceparent: `ff-${TRACE_ID}-00f067aa0ba902b7-01`,
          tracestate: TRACESTATE,
        }),
        env()
      );
      expect(response.status).toBe(202);
      expect(harness.send).toHaveBeenCalledExactlyOnceWith(message, { contentType: 'json' });
      expect(harness.send.mock.calls[0][0]).not.toHaveProperty('trace_context');
      for (const log of harness.logs()) expect(log).not.toHaveProperty('trace_id');
    });

    it('adds no trace fields for an untraced tagged request', async () => {
      const response = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`),
        env()
      );
      expect(response.status).toBe(202);
      expect(harness.send).toHaveBeenCalledExactlyOnceWith(message, { contentType: 'json' });
      expect(harness.send.mock.calls[0][0]).not.toHaveProperty('trace_context');
      for (const log of harness.logs()) expect(log).not.toHaveProperty('trace_id');
    });

    it('logs trace_id on rejection and unavailable enqueue logs when traced', async () => {
      const headers = { traceparent: TRACEPARENT, tracestate: TRACESTATE };
      const rejected = await handleFetch(
        post(path, JSON.stringify({ x: 1 }), `Bearer ${taggedUsagePublishSecret}`, 'POST', headers),
        env()
      );
      expect(rejected.status).toBe(400);
      expect(harness.logs()[0]).toMatchObject({
        event: 'usage_ingest_rejected',
        trace_id: TRACE_ID,
      });
      harness.send = vi.fn().mockRejectedValue(new Error('send failed'));
      const unavailable = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`, 'POST', headers),
        env()
      );
      expect(unavailable.status).toBe(503);
      expect(harness.logs().at(-1)).toMatchObject({
        event: 'usage_ingest_enqueue',
        outcome: 'unavailable',
        trace_id: TRACE_ID,
      });
      expect(JSON.stringify(harness.logs())).not.toContain(TRACEPARENT);
      expect(JSON.stringify(harness.logs())).not.toContain(TRACESTATE);
    });

    it('returns 503 without a shared-queue fallback when the dedicated binding is missing', async () => {
      const response = await handleFetch(
        post(path, JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`),
        env({ USAGE_INGEST_ENKRYPT_QUEUE: undefined })
      );
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: 'Queue unavailable' });
      expect(harness.send).not.toHaveBeenCalled();
      expect(harness.logs().at(-1)).toMatchObject({
        event: 'usage_ingest_enqueue',
        usage_kind: kind,
        outcome: 'unavailable',
        error_name: 'TypeError',
      });
      harness.expectNoRecordValues();
    });

    it('allows only POST', async () => {
      const response = await handleFetch(
        post(path, null, `Bearer ${taggedUsagePublishSecret}`, 'GET'),
        env()
      );
      expect(response.status).toBe(405);
      expect(response.headers.get('Allow')).toBe('POST');
    });
  });

  return harness;
}
