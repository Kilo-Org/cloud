import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from '../cloud-agent-authority.js';
import {
  CALLBACK_DELIVERY_MAX_ATTEMPTS,
  classifyCallbackDelivery,
  classifyCallbackError,
  deliverCallbackJob,
} from './delivery.js';
import { logger } from '../logger.js';
import type { CallbackTarget, ExecutionCallbackPayload } from './types.js';
import { createCallbackQueueConsumer } from './queue-consumer.js';

const mockPayload: ExecutionCallbackPayload = {
  sessionId: 'test-session',
  cloudAgentSessionId: 'test-session',
  messageId: 'msg_test123',
  status: 'completed',
};

/** These targets are no listed callback route, so every switch keeps their stored headers. */
const SENDER = { env: {} };

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE';
const VALID_TRACE_CONTEXT = {
  traceparent: TRACEPARENT,
  tracestate: TRACESTATE,
  traceId: TRACE_ID,
};

describe('classifyCallbackError', () => {
  it('fails a parent authority denial without retrying', () => {
    expect(
      classifyCallbackError(
        new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED),
        mockPayload,
        1,
        'Parent workspace callback unavailable'
      )
    ).toMatchObject({ type: 'failed' });
  });

  it('retries an unclassified error', () => {
    expect(
      classifyCallbackError(new Error('transport'), mockPayload, 1, 'Callback unavailable')
    ).toMatchObject({ type: 'retry' });
  });
});

describe('classifyCallbackDelivery', () => {
  it('marks retryable failures that exhausted retries for the dead-letter queue', () => {
    for (const result of [
      { ok: false, status: 500 },
      { ok: false, status: 429 },
      { ok: false, status: 401, retryable: true },
      { ok: false, error: 'network failure' },
    ]) {
      expect(
        classifyCallbackDelivery(result, mockPayload, CALLBACK_DELIVERY_MAX_ATTEMPTS)
      ).toMatchObject({ type: 'failed', deadLetter: true });
    }
  });

  it('does not dead-letter permanent failures', () => {
    for (const result of [
      { ok: false, status: 400 },
      { ok: false, status: 403 },
      { ok: false, status: 302 },
      { ok: false, status: 400, error: 'invalid target' },
    ]) {
      const classified = classifyCallbackDelivery(
        result,
        mockPayload,
        CALLBACK_DELIVERY_MAX_ATTEMPTS
      );
      expect(classified).toMatchObject({ type: 'failed' });
      if (classified.type === 'failed') {
        expect(classified.deadLetter).toBeUndefined();
      }
    }
  });
});

describe('deliverCallbackJob', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  describe('retry behavior based on attempts', () => {
    it('should retry on first attempt (attempts=1) with 500 error', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('retry');
      if (result.type === 'retry') {
        expect(result.delaySeconds).toBe(60); // base * 2^(attempts-1)
      }
    });

    it('should retry on second attempt (attempts=2) with 500 error', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 2, SENDER);

      expect(result.type).toBe('retry');
      if (result.type === 'retry') {
        expect(result.delaySeconds).toBe(120); // base * 2^(attempts-1)
      }
    });

    it('should retry on third attempt (attempts=3) with 500 error', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 3, SENDER);

      expect(result.type).toBe('retry');
      if (result.type === 'retry') {
        expect(result.delaySeconds).toBe(240); // base * 2^(attempts-1)
      }
    });

    it('should fail on fifth attempt (attempts=5) with 500 error', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 5, SENDER);

      expect(result.type).toBe('failed');
      if (result.type === 'failed') {
        expect(result.error).toContain('5 attempts');
        expect(result.deadLetter).toBe(true);
      }
    });

    it('should retry on 429 (rate limited)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 429 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('retry');
    });

    it('should NOT retry on 4xx errors (except 429)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 400 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('failed');
    });

    it('should NOT retry on 404 errors', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('failed');
    });

    it('does not follow a redirect and fails the delivery without retrying', async () => {
      const redirectFetch = vi
        .fn()
        .mockResolvedValue(
          new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })
        );
      globalThis.fetch = redirectFetch;
      const target: CallbackTarget = {
        url: 'https://example.com/callback',
        headers: { 'X-Internal-Secret': 'secret' },
      };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('failed');
      expect(redirectFetch).toHaveBeenCalledTimes(1);
      expect(redirectFetch).toHaveBeenCalledWith(
        'https://example.com/callback',
        expect.objectContaining({ redirect: 'manual' })
      );
    });

    it('logs only the origin of a redirect target', async () => {
      const withFields = vi.spyOn(logger, 'withFields');
      const target: CallbackTarget = { url: 'https://example.com/callback' };
      for (const [location, origin] of [
        ['https://elsewhere.test/path?token=leak', 'https://elsewhere.test'],
        ['/relative?token=leak', 'https://example.com'],
        [null, undefined],
        ['http://[invalid', undefined],
      ] as const) {
        withFields.mockClear();
        globalThis.fetch = vi
          .fn()
          .mockResolvedValue(
            new Response(null, { status: 307, headers: location ? { Location: location } : {} })
          );

        await deliverCallbackJob(target, mockPayload, 1, SENDER);

        const fields = withFields.mock.calls.map(([logged]) => logged);
        expect(fields).toContainEqual(expect.objectContaining({ status: 307 }));
        expect(fields.find(logged => 'status' in logged)?.redirectOrigin).toBe(origin);
        expect(JSON.stringify(fields)).not.toContain('leak');
      }
      withFields.mockRestore();
    });

    it('should retry on 502 (bad gateway)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 502 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('retry');
    });

    it('should retry on 503 (service unavailable)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 503 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('retry');
    });
  });

  describe('successful delivery', () => {
    it('delivers Security Agent callbacks through the configured HTTP target', async () => {
      const callbackFetch = vi.fn().mockResolvedValue(new Response('', { status: 202 }));
      globalThis.fetch = callbackFetch;
      const target: CallbackTarget = {
        url: 'https://security-analysis.test/internal/security-analysis-callback/finding-123',
        headers: { 'X-Internal-Secret': 'secret' },
      };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('success');
      expect(callbackFetch).toHaveBeenCalledWith(
        'https://security-analysis.test/internal/security-analysis-callback/finding-123',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(mockPayload),
        })
      );
    });

    it('should succeed on 200 response', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('success');
    });

    it('should succeed on 201 response', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 201 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('success');
    });

    it('should succeed on 204 response', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('success');
    });

    it('forwards optional structured failure unchanged', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = { url: 'https://example.com/callback' };
      const payload: ExecutionCallbackPayload = {
        ...mockPayload,
        status: 'failed',
        errorMessage: 'legacy error',
        failure: {
          stage: 'pre_dispatch',
          code: 'workspace_setup_failed',
          subtype: 'git_clone_timeout',
          attempts: 2,
          message: 'Repository clone timed out',
        },
      };

      await deliverCallbackJob(target, payload, 1, SENDER);

      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/callback',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(payload),
        })
      );
    });

    it('should preserve messageId and include idempotencyKey in request payload', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = { url: 'https://example.com/callback' };
      const payload: ExecutionCallbackPayload = {
        ...mockPayload,
        messageId: 'msg_018f1e2d3c4bCallbackMsgId',
      };

      await deliverCallbackJob(target, payload, 1, SENDER);

      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/callback',
        expect.objectContaining({
          body: JSON.stringify(payload),
        })
      );
    });

    it('should include custom headers in request', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = {
        url: 'https://example.com/callback',
        headers: { Authorization: 'Bearer token123' },
      };

      await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/callback',
        expect.objectContaining({
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            Authorization: 'Bearer token123',
          }) as unknown,
        })
      );
    });

    it('names the delivery attempt and the sender limit on every request', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      await deliverCallbackJob(target, mockPayload, 4, SENDER);

      expect(mockFetch).toHaveBeenCalledWith(
        'https://example.com/callback',
        expect.objectContaining({
          headers: expect.objectContaining({
            'x-kilo-callback-delivery-attempt': '4',
            'x-kilo-callback-delivery-attempt-limit': '5',
          }) as unknown,
        })
      );
    });

    it('propagates validated W3C trace headers on outbound HTTP callbacks', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = {
        url: 'https://example.com/callback',
        headers: { Authorization: 'Bearer token123' },
      };
      const withFields = vi.spyOn(logger, 'withFields');

      await deliverCallbackJob(target, mockPayload, 2, {
        ...SENDER,
        traceContext: VALID_TRACE_CONTEXT,
      });

      const init = mockFetch.mock.calls[0]![1] as RequestInit;
      const headers = init.headers as Record<string, string>;
      expect(headers).toMatchObject({
        Authorization: 'Bearer token123',
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
        'x-kilo-callback-delivery-attempt': '2',
        'x-kilo-callback-delivery-attempt-limit': '5',
      });
      expect(init.redirect).toBe('manual');
      expect(withFields.mock.calls.map(([logged]) => logged)).toContainEqual(
        expect.objectContaining({ traceId: TRACE_ID, status: 200 })
      );
      withFields.mockRestore();
    });

    it('propagates traceparent without tracestate when only traceparent is provided', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      await deliverCallbackJob(target, mockPayload, 1, {
        ...SENDER,
        traceContext: {
          traceparent: TRACEPARENT,
          traceId: TRACE_ID,
        },
      });

      const headers = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<
        string,
        string
      >;
      expect(headers.traceparent).toBe(TRACEPARENT);
      expect(headers.tracestate).toBeUndefined();
    });

    it('replaces case-variant stored trace headers instead of duplicating them', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = {
        url: 'https://example.com/callback',
        headers: {
          TraceParent: '00-11111111111111111111111111111111-2222222222222222-01',
          TRACESTATE: 'stale=1',
          Authorization: 'Bearer token123',
        },
      };

      await deliverCallbackJob(target, mockPayload, 1, {
        ...SENDER,
        traceContext: VALID_TRACE_CONTEXT,
      });

      const headers = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<
        string,
        string
      >;
      expect(headers.TraceParent).toBeUndefined();
      expect(headers.TRACESTATE).toBeUndefined();
      expect(headers.Authorization).toBe('Bearer token123');
      expect(headers.traceparent).toBe(TRACEPARENT);
      expect(headers.tracestate).toBe(TRACESTATE);
      expect(Object.keys(headers).filter(key => key.toLowerCase() === 'traceparent')).toEqual([
        'traceparent',
      ]);
      expect(Object.keys(headers).filter(key => key.toLowerCase() === 'tracestate')).toEqual([
        'tracestate',
      ]);
    });

    it('leaves stored headers unchanged when the job is untraced', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = {
        url: 'https://example.com/callback',
        headers: { TraceParent: 'stored-value', Authorization: 'Bearer token123' },
      };

      await deliverCallbackJob(target, mockPayload, 1, SENDER);

      const headers = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<
        string,
        string
      >;
      expect(headers.TraceParent).toBe('stored-value');
      expect(headers.traceparent).toBeUndefined();
    });

    it.each([
      ['malformed traceparent', { traceparent: 'not-a-traceparent', traceId: TRACE_ID }],
      [
        'version ff traceparent',
        {
          traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          traceId: TRACE_ID,
        },
      ],
      [
        'zero trace id',
        {
          traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
          traceId: '0'.repeat(32),
        },
      ],
      [
        'zero parent id',
        {
          traceparent: `00-${TRACE_ID}-${'0'.repeat(16)}-01`,
          traceId: TRACE_ID,
        },
      ],
      [
        'CR/LF traceparent',
        {
          traceparent: `${TRACEPARENT}\r\nX-Injected: 1`,
          traceId: TRACE_ID,
        },
      ],
    ] as const)('drops a directly supplied %s before sending', async (_label, traceContext) => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      await deliverCallbackJob(target, mockPayload, 1, {
        ...SENDER,
        traceContext: { ...traceContext, tracestate: 'stale=1' },
      });

      const headers = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<
        string,
        string
      >;
      expect(headers.traceparent).toBeUndefined();
      expect(headers.tracestate).toBeUndefined();
    });

    it('drops malformed or oversized tracestate while preserving a valid traceparent', async () => {
      for (const tracestate of ['bad\r\ntrace', 'x'.repeat(513)]) {
        const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
        globalThis.fetch = mockFetch;
        const target: CallbackTarget = { url: 'https://example.com/callback' };

        await deliverCallbackJob(target, mockPayload, 1, {
          ...SENDER,
          traceContext: { traceparent: TRACEPARENT, tracestate, traceId: TRACE_ID },
        });

        const headers = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<
          string,
          string
        >;
        expect(headers.traceparent).toBe(TRACEPARENT);
        expect(headers.tracestate).toBeUndefined();
      }
    });

    it('omits traceId from structured logs for untraced deliveries', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };
      const withFields = vi.spyOn(logger, 'withFields');

      await deliverCallbackJob(target, mockPayload, 1, SENDER);

      const fields = withFields.mock.calls.map(([logged]) => logged);
      expect(fields.length).toBeGreaterThan(0);
      expect(fields.some(logged => 'traceId' in logged)).toBe(false);
      withFields.mockRestore();
    });
  });

  describe('trace context propagation through the callback queue', () => {
    it('forwards queued trace_context through the consumer to the outbound fetch', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const ack = vi.fn();
      const retry = vi.fn();
      const job = {
        target: { url: 'https://example.com/queued' },
        payload: mockPayload,
        trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      };
      const consumer = createCallbackQueueConsumer(
        {} as Parameters<typeof createCallbackQueueConsumer>[0],
        {} as Parameters<typeof createCallbackQueueConsumer>[1]
      );

      await consumer({
        messages: [{ body: job, attempts: 1, ack, retry }],
      } as unknown as MessageBatch<unknown>);

      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      const headers = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<
        string,
        string
      >;
      expect(headers.traceparent).toBe(TRACEPARENT);
      expect(headers.tracestate).toBe(TRACESTATE);
    });

    it('delivers a job with malformed trace_context without trace headers or dead-lettering', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = mockFetch;
      const ack = vi.fn();
      const retry = vi.fn();
      const job = {
        target: { url: 'https://example.com/queued' },
        payload: mockPayload,
        trace_context: { traceparent: `ff-${TRACE_ID}-00f067aa0ba902b7-01` },
      };
      const consumer = createCallbackQueueConsumer(
        {} as Parameters<typeof createCallbackQueueConsumer>[0],
        {} as Parameters<typeof createCallbackQueueConsumer>[1]
      );

      await consumer({
        messages: [{ body: job, attempts: 1, ack, retry }],
      } as unknown as MessageBatch<unknown>);

      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      const headers = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<
        string,
        string
      >;
      expect(headers.traceparent).toBeUndefined();
      expect(headers.tracestate).toBeUndefined();
    });
  });

  describe('response body cleanup', () => {
    const trackedResponse = (status: number, headers?: HeadersInit) => {
      const cancel = vi.fn(async () => undefined);
      const response = new Response(new ReadableStream({ cancel }), { status, headers });
      return { response, cancel };
    };

    const cases: [number, HeadersInit | undefined][] = [
      [200, undefined],
      [302, { Location: 'https://elsewhere.test/' }],
      [400, undefined],
      [401, { 'www-authenticate': 'Bearer' }],
      [500, undefined],
    ];
    it.each(cases)('cancels an unread response body for status %s', async (status, headers) => {
      const { response, cancel } = trackedResponse(status, headers);
      globalThis.fetch = vi.fn().mockResolvedValue(response);
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(cancel).toHaveBeenCalledOnce();
    });

    it('ignores missing and rejected response bodies without changing delivery', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      const target: CallbackTarget = { url: 'https://example.com/callback' };
      await expect(deliverCallbackJob(target, mockPayload, 1, SENDER)).resolves.toEqual({
        type: 'success',
      });

      const cancel = vi.fn(() => Promise.reject(new Error('stream already locked')));
      globalThis.fetch = vi
        .fn()
        .mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 400 }));
      await expect(deliverCallbackJob(target, mockPayload, 1, SENDER)).resolves.toMatchObject({
        type: 'failed',
      });
      expect(cancel).toHaveBeenCalledOnce();
    });
  });

  describe('network errors', () => {
    it('should retry on network failure', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('retry');
    });

    it('should fail after max attempts on persistent network error', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      const result = await deliverCallbackJob(target, mockPayload, 5, SENDER);

      expect(result.type).toBe('failed');
      if (result.type === 'failed') {
        expect(result.error).toContain('Network error');
      }
    });
  });
});
