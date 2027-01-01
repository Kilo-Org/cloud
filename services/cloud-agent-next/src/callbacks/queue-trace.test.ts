import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SECURITY_CALLBACK_BINDING_TARGET,
  type SecurityCallbackAttempt,
} from '@kilocode/worker-utils/security-callback-binding';
import { signQueueMessage } from '../do-capability.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';
import { CALLBACK_PROVENANCE_QUEUE, type CallbackJob } from './types.js';
import { createCallbackQueueConsumer } from './queue-consumer.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;
const TRACESTATE = 'kilo=test';
const SECOND_TRACE_ID = '5bf92f3577b34da6a3ce929d0e0e4736';
const SECOND_TRACEPARENT = `00-${SECOND_TRACE_ID}-${SPAN_ID}-01`;
const SECURITY_PROOF = '00000000-0000-4000-8000-000000000001';
const SECURITY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

type Outcome = {
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
};

function makeJob(id: string, target?: CallbackJob['target']): CallbackJob {
  return {
    target: target ?? { url: `https://callback.test/${id}` },
    payload: {
      sessionId: `session-${id}`,
      cloudAgentSessionId: `cloud-${id}`,
      messageId: `msg_${id}`,
      status: 'completed',
    },
  };
}

function makeMessage(body: unknown, attempts = 1): { body: unknown; attempts: number } & Outcome {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

function makeBatch(messages: Array<{ body: unknown; attempts: number } & Outcome>) {
  return { messages } as unknown as MessageBatch<unknown>;
}

function captureLogs(): Record<string, unknown>[] {
  const entries: Record<string, unknown>[] = [];
  vi.spyOn(logger, 'withFields').mockImplementation(fields => {
    entries.push(fields as Record<string, unknown>);
    return {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    } as unknown as ReturnType<typeof logger.withFields>;
  });
  return entries;
}

const ctx = {} as Parameters<typeof createCallbackQueueConsumer>[1];

const devEnv = {
  ENVIRONMENT: 'development',
  KILOCODE_BACKEND_BASE_URL: 'https://callback.test',
} as unknown as Env;

function consumer(env: Env = devEnv) {
  return createCallbackQueueConsumer(env, ctx);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('callback queue trace propagation', () => {
  it('propagates a valid carrier over HTTP without changing the payload and emits one span', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const job = {
      ...makeJob('http'),
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    };
    const message = makeMessage(job);

    await consumer()(makeBatch([message]));

    expect(message.ack).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://callback.test/http');
    const headers = init.headers as Record<string, string>;
    expect(headers.traceparent).toBe(TRACEPARENT);
    expect(headers.tracestate).toBe(TRACESTATE);
    expect(JSON.parse(init.body as string)).toEqual(job.payload);
    expect(entries.filter(entry => entry.event === 'callback_delivery_span')).toEqual([
      expect.objectContaining({
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        operation: 'callback.http',
        outcome: 'success',
      }),
    ]);
  });

  it('replaces conflicting target trace headers case-insensitively and keeps other headers', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    captureLogs();
    const job = {
      ...makeJob('conflict', {
        url: 'https://callback.test/conflict',
        headers: {
          TraceParent: `00-${SECOND_TRACE_ID}-${SPAN_ID}-01`,
          TRACESTATE: 'forged=state',
          'X-Callback-Note': 'keep-me',
        },
      }),
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    };
    const message = makeMessage(job);

    await consumer()(makeBatch([message]));

    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    const traceHeaderNames = Object.keys(headers).filter(name =>
      ['traceparent', 'tracestate'].includes(name.toLowerCase())
    );
    expect(traceHeaderNames.sort()).toEqual(['traceparent', 'tracestate']);
    expect(headers.traceparent).toBe(TRACEPARENT);
    expect(headers.tracestate).toBe(TRACESTATE);
    expect(headers['X-Callback-Note']).toBe('keep-me');
  });

  it('drops an invalid traceparent with its tracestate while still delivering', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const job = {
      ...makeJob('bad-parent'),
      trace_context: { traceparent: `ff-${TRACE_ID}-${SPAN_ID}-01`, tracestate: TRACESTATE },
    };
    const message = makeMessage(job);

    await consumer()(makeBatch([message]));

    expect(message.ack).toHaveBeenCalledOnce();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.traceparent).toBeUndefined();
    expect(headers.tracestate).toBeUndefined();
    expect(JSON.parse(init.body as string)).toEqual(job.payload);
    expect(entries.some(entry => entry.event === 'callback_delivery_span')).toBe(false);
  });

  it('preserves a valid traceparent when only tracestate is invalid', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const job = {
      ...makeJob('bad-state'),
      trace_context: { traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) },
    };
    const message = makeMessage(job);

    await consumer()(makeBatch([message]));

    expect(message.ack).toHaveBeenCalledOnce();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.traceparent).toBe(TRACEPARENT);
    expect(headers.tracestate).toBeUndefined();
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'callback_delivery_span',
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        outcome: 'success',
      })
    );
  });

  it('keeps legacy jobs without a carrier untouched and emits no span', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const job = makeJob('legacy', {
      url: 'https://callback.test/legacy',
      headers: { traceparent: 'legacy-parent', tracestate: 'legacy=state' },
    });
    const message = makeMessage(job);

    await consumer()(makeBatch([message]));

    expect(message.ack).toHaveBeenCalledOnce();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.traceparent).toBe('legacy-parent');
    expect(headers.tracestate).toBe('legacy=state');
    expect(entries.some(entry => entry.event === 'callback_delivery_span')).toBe(false);
  });

  it('verifies provenance over the original body before extracting the trace carrier', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    captureLogs();
    const keyed = {
      ...devEnv,
      CLOUD_AGENT_DO_CAPABILITY_KEY: 'k'.repeat(32),
    } as Env;
    const job = { ...makeJob('signed'), trace_context: { traceparent: TRACEPARENT } };
    const provenance = signQueueMessage(keyed, CALLBACK_PROVENANCE_QUEUE, job);
    expect(provenance).toBeDefined();
    const signed = makeMessage({ ...job, provenance });
    const tampered = makeMessage({
      ...job,
      trace_context: { traceparent: SECOND_TRACEPARENT },
      provenance,
    });

    await consumer(keyed)(makeBatch([signed, tampered]));

    expect(signed.ack).toHaveBeenCalledOnce();
    expect(tampered.ack).not.toHaveBeenCalled();
    expect(tampered.retry).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).traceparent).toBe(TRACEPARENT);
  });

  it('propagates a valid carrier over the security service binding and correlates the span', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const attempt: SecurityCallbackAttempt = {
      kind: 'analysis',
      resourceId: SECURITY_ID,
      attemptProof: SECURITY_PROOF,
    };
    const job = {
      ...makeJob('security', { url: SECURITY_CALLBACK_BINDING_TARGET, securityCallback: attempt }),
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    };
    const bindingFetch = vi.fn(async (_request: Request) => new Response(null, { status: 202 }));
    const message = makeMessage(job);

    await consumer({ SECURITY_AUTO_ANALYSIS: { fetch: bindingFetch } } as unknown as Env)(
      makeBatch([message])
    );

    expect(message.ack).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    const request = bindingFetch.mock.calls[0]![0] as Request;
    expect(request.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(request.headers.get('tracestate')).toBe(TRACESTATE);
    expect(request.headers.get('content-type')).toBe('application/json');
    await expect(request.json()).resolves.toEqual({
      target: attempt,
      payload: job.payload,
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'callback_delivery_span',
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        operation: 'callback.security_binding',
        outcome: 'success',
      })
    );
    expect(JSON.stringify(entries)).not.toContain(SECURITY_PROOF);
  });

  it('keeps the trace carrier on retry attempts and records the outcome', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const job = { ...makeJob('retry'), trace_context: { traceparent: TRACEPARENT } };
    const message = makeMessage(job, 1);

    await consumer()(makeBatch([message]));

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).traceparent).toBe(TRACEPARENT);
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'callback_delivery_span',
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        operation: 'callback.http',
        outcome: 'retry',
        status: 503,
      })
    );
  });

  it('keeps concurrently processed messages isolated by their own trace context', async () => {
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    const fetch = vi.fn(async (url: string) => {
      const gate = url.endsWith('/first') ? gates[0] : gates[1];
      await gate.promise;
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const first = makeMessage({
      ...makeJob('first'),
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    const second = makeMessage({
      ...makeJob('second'),
      trace_context: { traceparent: SECOND_TRACEPARENT },
    });

    const pending = consumer()(makeBatch([first, second]));
    for (let index = 0; index < 20 && fetch.mock.calls.length < 2; index += 1) {
      await Promise.resolve();
    }
    gates[1].resolve();
    gates[0].resolve();
    await pending;

    expect(first.ack).toHaveBeenCalledOnce();
    expect(second.ack).toHaveBeenCalledOnce();
    const requests = new Map(
      fetch.mock.calls.map(call => {
        const [url, init] = call as unknown as [string, RequestInit];
        return [url, init] as const;
      })
    );
    const firstHeaders = requests.get('https://callback.test/first')?.headers as Record<
      string,
      string
    >;
    const secondHeaders = requests.get('https://callback.test/second')?.headers as Record<
      string,
      string
    >;
    expect(firstHeaders.traceparent).toBe(TRACEPARENT);
    expect(firstHeaders.tracestate).toBe(TRACESTATE);
    expect(secondHeaders.traceparent).toBe(SECOND_TRACEPARENT);
    expect(secondHeaders.tracestate).toBeUndefined();
    const spans = entries.filter(entry => entry.event === 'callback_delivery_span');
    expect(spans.map(span => span.traceId).sort()).toEqual([TRACE_ID, SECOND_TRACE_ID].sort());
  });

  it('attributes failures safely without leaking transport messages or target URLs', async () => {
    const rawMessage = 'synthetic transport failure at https://callback.test/failure?ref=hidden';
    const fetch = vi.fn(async () => {
      throw new Error(rawMessage);
    });
    vi.stubGlobal('fetch', fetch);
    const entries = captureLogs();
    const job = { ...makeJob('failure'), trace_context: { traceparent: TRACEPARENT } };
    const message = makeMessage(job, 1);

    await consumer()(makeBatch([message]));

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'callback_delivery_span',
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        operation: 'callback.http',
        outcome: 'retry',
        errorName: 'Error',
      })
    );
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(rawMessage);
    expect(serialized).not.toContain('ref=hidden');
    expect(serialized).not.toContain('https://callback.test/failure');
  });
});
