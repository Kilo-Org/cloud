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

const mockPayload: ExecutionCallbackPayload = {
  sessionId: 'test-session',
  cloudAgentSessionId: 'test-session',
  messageId: 'msg_test123',
  status: 'completed',
};

/** A development sender configured for the fixture backend origin. */
const SENDER = {
  env: { ENVIRONMENT: 'development', KILOCODE_BACKEND_BASE_URL: 'https://example.com' },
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
        url: 'https://example.com/internal/security-analysis-callback/finding-123',
        headers: { 'X-Internal-Secret': 'secret' },
      };

      const result = await deliverCallbackJob(target, mockPayload, 1, SENDER);

      expect(result.type).toBe('success');
      expect(callbackFetch).toHaveBeenCalledWith(
        'https://example.com/internal/security-analysis-callback/finding-123',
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

  describe('callback URL validation', () => {
    it.each([
      ['unset', {}],
      ['staging', { ENVIRONMENT: 'staging' }],
      ['preview', { ENVIRONMENT: 'preview' }],
      ['e2e', { ENVIRONMENT: 'e2e' }],
      ['test', { ENVIRONMENT: 'test' }],
    ])('refuses an unlisted target when ENVIRONMENT is %s without sending', async (_label, env) => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);

      const result = await deliverCallbackJob(
        { url: 'https://example.com/callback', headers: { 'X-Callback': 'value' } },
        mockPayload,
        1,
        { env }
      );

      expect(result).toMatchObject({ type: 'failed' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(['ftp://example.com/callback', 'http://example.com/callback'])(
      'refuses the disallowed target %s in development without sending',
      async url => {
        const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
        vi.stubGlobal('fetch', fetchMock);

        const result = await deliverCallbackJob({ url }, mockPayload, 1, {
          env: { ENVIRONMENT: 'development' },
        });

        expect(result).toMatchObject({ type: 'failed' });
        expect(fetchMock).not.toHaveBeenCalled();
      }
    );

    it('refuses targets carrying userinfo in development without sending', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      const url = new URL('https://example.com/callback');
      url.username = 'u';
      url.password = 'p';

      const result = await deliverCallbackJob({ url: url.href }, mockPayload, 1, {
        env: { ENVIRONMENT: 'development' },
      });

      expect(result).toMatchObject({ type: 'failed' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('delivers a configured worker self-callback URL in e2e and development', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      const url =
        'https://worker.example.test/__e2e/callbacks/00000000-0000-4000-8000-000000000001';

      await expect(
        deliverCallbackJob({ url }, mockPayload, 1, {
          env: { ENVIRONMENT: 'e2e', WORKER_URL: 'https://worker.example.test' },
        })
      ).resolves.toEqual({ type: 'success' });
      expect(fetchMock).toHaveBeenCalledWith(url, expect.anything());

      fetchMock.mockClear();
      await expect(
        deliverCallbackJob({ url: `${url}?extra=1` }, mockPayload, 1, {
          env: { ENVIRONMENT: 'e2e', WORKER_URL: 'https://worker.example.test' },
        })
      ).resolves.toMatchObject({ type: 'failed' });
      await expect(
        deliverCallbackJob({ url }, mockPayload, 1, {
          env: { ENVIRONMENT: 'staging', WORKER_URL: 'https://worker.example.test' },
        })
      ).resolves.toMatchObject({ type: 'failed' });
      expect(fetchMock).not.toHaveBeenCalled();

      fetchMock.mockClear();
      await expect(
        deliverCallbackJob({ url }, mockPayload, 1, {
          env: { ENVIRONMENT: 'development', WORKER_URL: 'https://worker.example.test' },
        })
      ).resolves.toEqual({ type: 'success' });
      expect(fetchMock).toHaveBeenCalledWith(url, expect.anything());
      fetchMock.mockClear();
      await expect(
        deliverCallbackJob({ url }, mockPayload, 1, {
          env: { ENVIRONMENT: 'development' },
        })
      ).resolves.toMatchObject({ type: 'failed' });
      expect(fetchMock).not.toHaveBeenCalled();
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

      expect(result).toEqual({
        type: 'failed',
        error: 'Callback delivery failed after 5 attempts: Error',
        deadLetter: true,
      });
    });

    const PROOF = 'synthetic-diagnostic-marker-7f3a';

    it.each([
      [
        'a custom error class',
        Object.assign(new Error(`transport failed ${PROOF}`), { name: 'TimeoutError' }),
        'TimeoutError',
      ],
      ['a standard error', new Error(`transport failed ${PROOF}`), 'Error'],
      [
        'a malformed error name',
        Object.assign(new Error(`transport failed ${PROOF}`), { name: `bad name ${PROOF}` }),
        'Error',
      ],
      [
        'an overlong error name',
        Object.assign(new Error(`transport failed ${PROOF}`), { name: 'A'.repeat(65) }),
        'Error',
      ],
      [
        'a null error name',
        Object.assign(new Error(`transport failed ${PROOF}`), { name: null }),
        'Error',
      ],
      [
        'an object error name with a matching toString',
        Object.assign(new Error(`transport failed ${PROOF}`), {
          name: { toString: () => 'TimeoutError' },
        }),
        'Error',
      ],
      ['a non-error value', `transport failed ${PROOF}`, 'unknown'],
    ] as const)('logs bounded errorName for %s', async (_label, thrown, expectedErrorName) => {
      const errorLog = vi.fn();
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({
        error: errorLog,
        warn: vi.fn(),
        info: vi.fn(),
      } as unknown as ReturnType<typeof logger.withFields>);
      globalThis.fetch = vi.fn().mockRejectedValue(thrown);
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      try {
        const result = await deliverCallbackJob(target, mockPayload, 5, SENDER);

        expect(result).toEqual({
          type: 'failed',
          error: `Callback delivery failed after 5 attempts: ${expectedErrorName}`,
          deadLetter: true,
        });
        expect(withFields).toHaveBeenCalledWith(
          expect.objectContaining({
            cloudAgentSessionId: mockPayload.cloudAgentSessionId,
            kiloSessionId: mockPayload.kiloSessionId,
            messageId: mockPayload.messageId,
            errorName: expectedErrorName,
          })
        );
        expect(errorLog).toHaveBeenCalledWith('Callback delivery failed');
        expect(JSON.stringify(withFields.mock.calls)).not.toContain(PROOF);
        expect(JSON.stringify(result)).not.toContain(PROOF);
      } finally {
        withFields.mockRestore();
      }
    });

    it('reads error.name once when logging bounded errorName', async () => {
      const errorLog = vi.fn();
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({
        error: errorLog,
        warn: vi.fn(),
        info: vi.fn(),
      } as unknown as ReturnType<typeof logger.withFields>);
      let reads = 0;
      const thrown = new Error(`transport failed ${PROOF}`);
      Object.defineProperty(thrown, 'name', {
        get() {
          reads += 1;
          return reads === 1 ? 'TimeoutError' : `bad name ${PROOF}`;
        },
      });
      globalThis.fetch = vi.fn().mockRejectedValue(thrown);
      const target: CallbackTarget = { url: 'https://example.com/callback' };

      try {
        const result = await deliverCallbackJob(target, mockPayload, 5, SENDER);

        expect(result).toEqual({
          type: 'failed',
          error: 'Callback delivery failed after 5 attempts: TimeoutError',
          deadLetter: true,
        });
        expect(reads).toBe(1);
        expect(withFields).toHaveBeenCalledWith(
          expect.objectContaining({ errorName: 'TimeoutError' })
        );
        expect(errorLog).toHaveBeenCalledWith('Callback delivery failed');
      } finally {
        withFields.mockRestore();
      }
    });
  });
});
