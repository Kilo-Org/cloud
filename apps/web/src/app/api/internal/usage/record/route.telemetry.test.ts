import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  TraceFlags,
  context,
  propagation,
  trace,
  type Context,
  type ContextManager,
  type Span,
  type SpanContext,
  type TextMapPropagator,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import { NextRequest } from 'next/server';
import { UsageRecordRequestSchema } from '@kilocode/usage-contracts';
import {
  saveUsageRelatedDataBatchLocally,
  saveUsageRelatedDataLocally,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/ai-gateway/processUsage', () => ({
  saveUsageRelatedDataLocally: jest.fn(),
  saveUsageRelatedDataBatchLocally: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  pool: { totalCount: 1, idleCount: 1, waitingCount: 0, options: { max: 10 } },
}));
const writerPool = jest.requireMock<{
  pool: { totalCount: number; idleCount: number; waitingCount: number };
}>('@kilocode/web-shared/lib/drizzle').pool;

const id = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const createdAt = '2026-08-05T10:11:12.945Z';
// The remaining contract fields are nullable; exercise real schema validation without DB fixtures.
const payload = UsageRecordRequestSchema.parse({
  core: {
    ...Object.fromEntries(
      Object.keys(UsageRecordRequestSchema.shape.core.shape).map(key => [key, null])
    ),
    id,
    kilo_user_id: 'oauth/synthetic',
    created_at: createdAt,
    cost: 1234,
    input_tokens: 10,
    output_tokens: 20,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    has_error: false,
  },
  metadata: {
    ...Object.fromEntries(
      Object.keys(UsageRecordRequestSchema.shape.metadata.shape).map(key => [key, null])
    ),
    id,
    created_at: createdAt,
    is_user_byok: false,
    http_x_forwarded_for: 'sensitive-address',
  },
  prior_microdollar_usage: 42,
  posthog_distinct_id: 'sensitive-posthog-id',
  bouncer_usage_event: {
    request_id: 'sensitive-request-id',
    payload: { secret: 'sensitive-bouncer' },
  },
});
const recorded = {
  usageId: id,
  createdAt: '2026-08-05 10:11:12.945+00',
  newMicrodollarsUsed: 1334,
  wasRedelivery: false,
  isFirstUsage: false,
};
const persist = jest.mocked(saveUsageRelatedDataLocally);
const persistBatch = jest.mocked(saveUsageRelatedDataBatchLocally);

function request(
  source?: string,
  secret = 'synthetic-route-secret',
  body: unknown = payload,
  extraHeaders: Record<string, string> = {}
) {
  return new NextRequest('http://localhost/api/internal/usage/record', {
    method: 'POST',
    headers: {
      'x-internal-api-key': secret,
      ...(source === undefined ? {} : { 'x-usage-write-source': source }),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'synthetic-route-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

beforeEach(() => {
  persist.mockReset().mockResolvedValue(recorded);
  persistBatch.mockReset().mockResolvedValue([recorded]);
  Object.assign(writerPool, { totalCount: 1, idleCount: 1, waitingCount: 0 });
  jest.spyOn(Math, 'random').mockReturnValue(1);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('usage writer telemetry caller context', () => {
  it.each([
    ['queue', 'queue'],
    ['region_handoff', 'region_handoff'],
    [undefined, 'unknown'],
    ['https://sensitive-invalid-source.example/path?token=secret', 'unknown'],
  ] as const)('maps authenticated source %s to a bounded context', async (source, expected) => {
    // Exercise actual route telemetry so the redaction assertion inspects an emitted event.
    jest.mocked(Math.random).mockReturnValue(0);
    const response = await POST(request(source));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'recorded',
      result: { usageId: id, createdAt, newMicrodollarsUsed: 1334 },
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(
      payload.core,
      payload.metadata,
      payload.prior_microdollar_usage,
      payload.posthog_distinct_id,
      payload.bouncer_usage_event,
      { entrypoint: 'writer_endpoint', writer_caller: expected },
      ...(source === 'queue' ? [{ onCommit: expect.any(Function) }] : [])
    );
    const logs = [console.log, console.info, console.warn, console.error].flatMap(
      log => jest.mocked(log).mock.calls
    );
    const timings = logs
      .map(([line]) => JSON.parse(line))
      .filter(line => line.type === 'usage_record_timing');
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({
      type: 'usage_record_timing',
      usage_id: id,
      outcome: 'recorded',
    });
    expect(JSON.stringify(logs)).not.toContain('sensitive');
  });

  it('rejects an unauthenticated caller before body parsing or persistence', async () => {
    const req = request('queue', 'wrong-secret');
    const json = jest.spyOn(req, 'json');
    expect((await POST(req)).status).toBe(401);
    expect(json).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('preserves validation failure independently of caller classification', async () => {
    expect((await POST(request('queue', 'synthetic-route-secret', {}))).status).toBe(400);
    expect(persist).not.toHaveBeenCalled();
  });

  it.each([true, null])('preserves duplicate/null response semantics (%s)', async duplicate => {
    persist.mockResolvedValue(
      duplicate === null ? null : { ...recorded, wasRedelivery: duplicate }
    );
    const response = await POST(request('region_handoff'));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      duplicate === null
        ? { status: 'not_recorded', result: null }
        : {
            status: 'duplicate',
            result: { usageId: id, createdAt, newMicrodollarsUsed: 1334 },
          }
    );
  });

  it('keeps the original persistence exception', async () => {
    const error = new Error('synthetic persistence failure');
    persist.mockRejectedValue(error);
    await expect(POST(request('queue'))).rejects.toBe(error);
  });

  it.each([
    [
      'SecretUnavailableError',
      Object.assign(new Error('synthetic secret outage'), { name: 'SecretUnavailableError' }),
    ],
    [
      'a query error wrapping SecretUnavailableError',
      new Error('synthetic query failure', {
        cause: Object.assign(new Error('synthetic secret outage'), {
          name: 'SecretUnavailableError',
        }),
      }),
    ],
    [
      'a PostgreSQL connection failure',
      Object.assign(new Error('synthetic connection failure'), { code: '08006' }),
    ],
    [
      'a Node connection refusal',
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    ],
  ])('returns retryable 503 instead of 200 not_recorded for %s', async (_label, error) => {
    persist.mockRejectedValue(error);
    const response = await POST(request('queue'));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe('30');
    await expect(response.json()).resolves.toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('emits unavailable timing on dependency failure diagnostics', async () => {
    jest.mocked(Math.random).mockReturnValue(0);
    persist.mockRejectedValue(
      Object.assign(new Error('synthetic connection failure'), { code: '08006' })
    );
    const response = await POST(request('queue'));
    expect(response.status).toBe(503);
    const timings = [console.log, console.info, console.warn, console.error]
      .flatMap(log => jest.mocked(log).mock.calls)
      .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null))
      .filter(line => line?.type === 'usage_record_timing');
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({
      type: 'usage_record_timing',
      usage_id: id,
      outcome: 'unavailable',
    });
  });

  it('samples pool waiting during a slow write, not only at its endpoints', async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(Math.random).mockReturnValue(0);
      const pending =
        Promise.withResolvers<Awaited<ReturnType<typeof saveUsageRelatedDataLocally>>>();
      persist.mockImplementationOnce(() => pending.promise);
      const work = POST(request('queue'));
      await jest.advanceTimersByTimeAsync(300);
      Object.assign(writerPool, { totalCount: 10, idleCount: 10, waitingCount: 4 });
      await jest.advanceTimersByTimeAsync(300);
      Object.assign(writerPool, { totalCount: 10, idleCount: 10, waitingCount: 0 });
      pending.resolve(recorded);
      expect((await work).status).toBe(200);
      const timings = [console.log, console.info, console.warn, console.error]
        .flatMap(log => jest.mocked(log).mock.calls)
        .map(([line]) => (typeof line === 'string' ? JSON.parse(line) : null))
        .filter(line => line?.type === 'usage_record_timing');
      expect(timings).toHaveLength(1);
      expect(timings[0].pool_waiting_peak).toBe(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a committed write successful when timing diagnostics fail', async () => {
    jest.mocked(Math.random).mockReturnValue(0);
    jest.mocked(console.log).mockImplementation(() => {
      throw new Error('synthetic timing failure');
    });
    const response = await POST(request('region_handoff'));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: 'recorded' });
    expect(jest.mocked(console.warn)).toHaveBeenCalledWith('usage record timing emission failed', {
      usageId: id,
      outcome: 'recorded',
      errorName: 'Error',
    });
  });
});

type CapturedSpan = {
  name: string;
  attributes: Record<string, unknown>;
  status: { code: SpanStatusCode; message?: string } | undefined;
  ended: number;
  exceptions: unknown[];
  parentTraceId: string | undefined;
  spanContext: SpanContext;
};

function installOpenTelemetryCapture() {
  const spans: CapturedSpan[] = [];
  const extractedCarriers: Record<string, string>[] = [];
  let sequence = 0;

  const tracer: Tracer = {
    startSpan(name: string, _options?: unknown, parentContext = context.active()): Span {
      const parent = trace.getSpanContext(parentContext);
      sequence += 1;
      const spanContext: SpanContext = {
        traceId: parent?.traceId ?? sequence.toString(16).padStart(32, '0'),
        spanId: sequence.toString(16).padStart(16, '0'),
        traceFlags: parent?.traceFlags ?? TraceFlags.NONE,
      };
      const captured: CapturedSpan = {
        name,
        attributes: {},
        status: undefined,
        ended: 0,
        exceptions: [],
        parentTraceId: parent?.traceId,
        spanContext,
      };
      spans.push(captured);
      const span: Span = {
        spanContext: () => spanContext,
        setAttribute(key: string, value: unknown) {
          captured.attributes[key] = value;
          return span;
        },
        setAttributes(attributes: Record<string, unknown>) {
          Object.assign(captured.attributes, attributes);
          return span;
        },
        addEvent() {
          return span;
        },
        addLink() {
          return span;
        },
        addLinks() {
          return span;
        },
        setStatus(status: { code: SpanStatusCode; message?: string }) {
          captured.status = status;
          return span;
        },
        updateName() {
          return span;
        },
        end() {
          captured.ended += 1;
        },
        isRecording: () => true,
        recordException(exception: unknown) {
          captured.exceptions.push(exception);
        },
      } as unknown as Span;
      return span;
    },
    startActiveSpan(name: string, ...args: unknown[]) {
      let parentContext = context.active();
      let fn: (span: Span) => unknown;
      if (typeof args[0] === 'function') {
        fn = args[0] as (span: Span) => unknown;
      } else {
        const maybeContext = args[1];
        if (maybeContext && typeof maybeContext === 'object' && 'getValue' in maybeContext) {
          parentContext = maybeContext as Context;
          fn = args[2] as (span: Span) => unknown;
        } else {
          fn = args[1] as (span: Span) => unknown;
        }
      }
      const span = tracer.startSpan(name, undefined, parentContext);
      return context.with(trace.setSpan(parentContext, span), () => fn(span));
    },
  } as unknown as Tracer;

  const propagator: TextMapPropagator = {
    fields: () => ['traceparent', 'tracestate'],
    inject: () => {},
    extract(parentContext, carrier) {
      const values: Record<string, string> = {};
      for (const key of ['traceparent', 'tracestate']) {
        const value = (carrier as Record<string, unknown>)[key];
        if (typeof value === 'string') values[key] = value;
      }
      extractedCarriers.push(values);
      const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(
        values.traceparent ?? ''
      );
      if (!match) return parentContext;
      return trace.setSpanContext(parentContext, {
        traceId: match[2],
        spanId: match[3],
        traceFlags: TraceFlags.SAMPLED,
        isRemote: true,
      });
    },
  };

  const provider = { getTracer: () => tracer } as unknown as TracerProvider;
  const storage = new AsyncLocalStorage<Context>();
  const contextManager: ContextManager = {
    active: () => storage.getStore() ?? ROOT_CONTEXT,
    with(ctx, fn, thisArg, ...args) {
      return storage.run(ctx, () => fn.apply(thisArg, args));
    },
    bind: (_ctx, target) => target,
    enable() {
      return contextManager;
    },
    disable() {
      return contextManager;
    },
  };
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(propagator);
  context.setGlobalContextManager(contextManager);

  return {
    spans,
    extractedCarriers,
    restore() {
      context.disable();
      trace.disable();
      propagation.disable();
    },
  };
}

function structuredLogs(): Record<string, unknown>[] {
  return [console.log, console.info, console.warn, console.error]
    .flatMap(log => jest.mocked(log).mock.calls)
    .map(([first, second]) => {
      if (typeof first === 'string') {
        if (first.startsWith('{')) return JSON.parse(first) as Record<string, unknown>;
        if (second && typeof second === 'object' && !Array.isArray(second)) {
          return { message: first, ...(second as Record<string, unknown>) };
        }
      }
      return null;
    })
    .filter(
      (line): line is Record<string, unknown> =>
        line !== null && line.event !== 'usage_writer_admission'
    );
}

describe('usage writer trace context', () => {
  const inboundTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const inboundTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';

  it('propagates validated trace context into the span, persistence context, and logs', async () => {
    const otel = installOpenTelemetryCapture();
    try {
      jest.mocked(Math.random).mockReturnValue(0);
      let activeTraceId: string | undefined;
      persist.mockImplementationOnce(async () => {
        activeTraceId = trace.getSpanContext(context.active())?.traceId;
        return recorded;
      });
      const response = await POST(
        request('queue', 'synthetic-route-secret', payload, {
          traceparent: inboundTraceparent,
          tracestate: 'congo=t61rcWkgMzE',
          'x-raw-untrusted': 'sensitive-raw-header',
        })
      );
      expect(response.status).toBe(200);
      expect(otel.extractedCarriers).toEqual([
        { traceparent: inboundTraceparent, tracestate: 'congo=t61rcWkgMzE' },
      ]);
      expect(activeTraceId).toBe(inboundTraceId);
      expect(persist.mock.calls[0][5]).toEqual({
        entrypoint: 'writer_endpoint',
        writer_caller: 'queue',
        trace_id: inboundTraceId,
      });
      const logs = structuredLogs();
      expect(logs.filter(line => line.type === 'usage_record_timing')).toHaveLength(1);
      expect(logs.every(line => line.trace_id === inboundTraceId)).toBe(true);
      expect(JSON.stringify(logs)).not.toContain('congo=');
      expect(JSON.stringify(logs)).not.toContain('sensitive-raw-header');
      expect(otel.spans).toHaveLength(1);
      const span = otel.spans[0];
      expect(span).toMatchObject({
        name: 'usage.record',
        ended: 1,
        parentTraceId: inboundTraceId,
        attributes: {
          'usage.writer_caller': 'queue',
          'usage.batch': false,
          'usage.outcome': 'recorded',
          'http.response.status_code': 200,
        },
      });
      expect(span.status?.code).not.toBe(SpanStatusCode.ERROR);
      expect(span.exceptions).toEqual([]);
      expect(JSON.stringify(span.attributes)).not.toContain('congo=');
      expect(JSON.stringify(span.attributes)).not.toContain('sensitive');
    } finally {
      otel.restore();
    }
  });

  it.each([
    ['oversized', `v=${'a'.repeat(512)}`],
    ['non-printable ASCII', 'congo=bad\u0001value'],
  ])(
    'drops a malformed tracestate (%s) while preserving a valid traceparent',
    async (_label, tracestate) => {
      const otel = installOpenTelemetryCapture();
      try {
        jest.mocked(Math.random).mockReturnValue(0);
        const response = await POST(
          request('queue', 'synthetic-route-secret', payload, {
            traceparent: inboundTraceparent,
            tracestate,
          })
        );
        expect(response.status).toBe(200);
        expect(otel.extractedCarriers).toEqual([{ traceparent: inboundTraceparent }]);
        expect(otel.spans[0]).toMatchObject({
          parentTraceId: inboundTraceId,
          ended: 1,
        });
        const logs = structuredLogs();
        expect(logs.every(line => line.trace_id === inboundTraceId)).toBe(true);
        expect(JSON.stringify(logs)).not.toContain(tracestate);
        expect(JSON.stringify(otel.spans[0].attributes)).not.toContain('congo=');
      } finally {
        otel.restore();
      }
    }
  );

  it.each([
    ['missing', undefined],
    ['non-matching', 'not-a-traceparent'],
    ['version ff', 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'],
    ['all-zero trace id', '00-00000000000000000000000000000000-00f067aa0ba902b7-01'],
    ['all-zero span id', '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'],
  ])(
    'drops a malformed traceparent (%s) without extracting or emitting trace_id',
    async (_label, traceparent) => {
      const otel = installOpenTelemetryCapture();
      try {
        jest.mocked(Math.random).mockReturnValue(0);
        const response = await POST(
          request(
            'queue',
            'synthetic-route-secret',
            payload,
            traceparent === undefined ? {} : { traceparent, tracestate: 'congo=t61rcWkgMzE' }
          )
        );
        expect(response.status).toBe(200);
        expect(otel.extractedCarriers).toEqual([]);
        expect(persist.mock.calls[0][5]).not.toHaveProperty('trace_id');
        const logs = structuredLogs();
        expect(logs).toHaveLength(1);
        expect(logs[0]).not.toHaveProperty('trace_id');
        expect(otel.spans[0]).toMatchObject({
          parentTraceId: undefined,
          ended: 1,
        });
        expect(otel.spans[0].attributes).not.toHaveProperty('trace_id');
      } finally {
        otel.restore();
      }
    }
  );

  it('carries trace_id and bounded attributes through batch writes', async () => {
    const otel = installOpenTelemetryCapture();
    try {
      jest.mocked(Math.random).mockReturnValue(0);
      const body = { records: [payload] };
      const response = await POST(
        request('region_handoff', 'synthetic-route-secret', body, {
          traceparent: inboundTraceparent,
        })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        results: [
          {
            status: 'recorded',
            result: {
              usageId: id,
              createdAt,
              newMicrodollarsUsed: 1334,
            },
          },
        ],
      });
      expect(persistBatch.mock.calls[0][1]).toEqual({
        entrypoint: 'writer_endpoint',
        writer_caller: 'region_handoff',
        trace_id: inboundTraceId,
      });
      expect(otel.spans[0]).toMatchObject({
        name: 'usage.record',
        ended: 1,
        attributes: {
          'usage.writer_caller': 'region_handoff',
          'usage.batch': true,
          'usage.outcome': 'recorded',
          'http.response.status_code': 200,
        },
      });
    } finally {
      otel.restore();
    }
  });

  it('logs trace_id when the request body cannot be read as JSON', async () => {
    const otel = installOpenTelemetryCapture();
    try {
      const req = new NextRequest('https://example.test/api/internal/usage/record', {
        method: 'POST',
        headers: {
          'x-internal-api-key': 'synthetic-route-secret',
          traceparent: inboundTraceparent,
        },
        body: '{not-json',
      });
      expect((await POST(req)).status).toBe(400);
      const logs = structuredLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ trace_id: inboundTraceId });
      expect(logs[0].error_name).toEqual(expect.any(String));
      expect(otel.spans[0]).toMatchObject({
        ended: 1,
        attributes: { 'http.response.status_code': 400 },
      });
    } finally {
      otel.restore();
    }
  });

  it.each([{}, { records: [{}] }])('logs trace_id on validation failures for %j', async body => {
    const otel = installOpenTelemetryCapture();
    try {
      expect(
        (
          await POST(
            request('queue', 'synthetic-route-secret', body, {
              traceparent: inboundTraceparent,
            })
          )
        ).status
      ).toBe(400);
      const logs = structuredLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ trace_id: inboundTraceId });
      expect(logs[0]).toHaveProperty('issues');
      expect(otel.spans[0]).toMatchObject({
        ended: 1,
        attributes: { 'http.response.status_code': 400 },
      });
    } finally {
      otel.restore();
    }
  });

  it('marks 503 dependency failures as span errors without recording raw errors', async () => {
    const otel = installOpenTelemetryCapture();
    try {
      jest.mocked(Math.random).mockReturnValue(0);
      persist.mockRejectedValue(
        Object.assign(new Error('sensitive database failure'), { code: '08006' })
      );
      const response = await POST(
        request('queue', 'synthetic-route-secret', payload, { traceparent: inboundTraceparent })
      );
      expect(response.status).toBe(503);
      const logs = structuredLogs();
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.every(line => line.trace_id === inboundTraceId)).toBe(true);
      expect(JSON.stringify(logs)).not.toContain('sensitive database failure');
      const span = otel.spans[0];
      expect(span.ended).toBe(1);
      expect(span.status?.code).toBe(SpanStatusCode.ERROR);
      expect(span.exceptions).toEqual([]);
      expect(span.attributes).toMatchObject({
        'usage.writer_caller': 'queue',
        'usage.batch': false,
        'usage.outcome': 'unavailable',
        'http.response.status_code': 503,
        'error.type': 'Error',
      });
      expect(JSON.stringify(span.attributes)).not.toContain('sensitive database failure');
    } finally {
      otel.restore();
    }
  });

  it('ends the span with bounded error attribution and preserves unexpected thrown errors', async () => {
    const otel = installOpenTelemetryCapture();
    try {
      const failure = new Error('sensitive unexpected failure');
      persist.mockRejectedValue(failure);
      await expect(
        POST(
          request('queue', 'synthetic-route-secret', payload, {
            traceparent: inboundTraceparent,
          })
        )
      ).rejects.toBe(failure);
      const span = otel.spans[0];
      expect(span.ended).toBe(1);
      expect(span.status?.code).toBe(SpanStatusCode.ERROR);
      expect(span.exceptions).toEqual([]);
      expect(span.attributes).toMatchObject({
        'usage.writer_caller': 'queue',
        'usage.batch': false,
        'usage.outcome': 'error',
        'error.type': 'Error',
      });
      expect(JSON.stringify(span.attributes)).not.toContain('sensitive unexpected failure');
    } finally {
      otel.restore();
    }
  });

  it('includes trace_id in the timing emission failure warning', async () => {
    const otel = installOpenTelemetryCapture();
    try {
      jest.mocked(Math.random).mockReturnValue(0);
      jest.mocked(console.log).mockImplementation(() => {
        throw new Error('synthetic timing failure');
      });
      const response = await POST(
        request('region_handoff', 'synthetic-route-secret', payload, {
          traceparent: inboundTraceparent,
        })
      );
      expect(response.status).toBe(200);
      expect(jest.mocked(console.warn)).toHaveBeenCalledWith(
        'usage record timing emission failed',
        {
          usageId: id,
          outcome: 'recorded',
          errorName: 'Error',
          trace_id: inboundTraceId,
        }
      );
      expect(otel.spans[0].ended).toBe(1);
    } finally {
      otel.restore();
    }
  });
});
