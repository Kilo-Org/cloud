import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { NextRequest } from 'next/server';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import type * as routeModule from './route';

const mockCaptureException = jest.fn();

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SECURITY_AUTO_ANALYSIS_WORKER_URL: 'https://security-auto-analysis.test',
}));
beforeEach(() => {
  process.env.CALLBACK_TOKEN_SECRET = 'test-callback-token-secret';
});

let POST: typeof routeModule.POST;

beforeAll(async () => {
  ({ POST } = await import('./route'));
});

const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const attemptToken = 'attempt-token-123';
const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;

async function callbackToken(): Promise<string> {
  return deriveCallbackToken({
    secret: 'test-callback-token-secret',
    scope: 'security-analysis-callback',
    resourceParts: [findingId, attemptToken],
  });
}

async function callbackRequest(
  options: { token?: string; payload?: unknown; rawBody?: string } = {}
) {
  return new NextRequest(
    `https://web.test/api/internal/security-analysis-callback/${findingId}?attempt=${attemptToken}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Callback-Token': options.token ?? (await callbackToken()),
      },
      body:
        options.rawBody ??
        JSON.stringify(
          options.payload ?? {
            sessionId: 'session-123',
            cloudAgentSessionId: 'agent-123',
            executionId: 'exec-123',
            status: 'completed',
          }
        ),
    }
  );
}

let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;

beforeEach(() => {
  mockFetch.mockReset();
  mockCaptureException.mockClear();
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
});

function loggedRecords(): Record<string, unknown>[] {
  return consoleErrorSpy.mock.calls.map(
    call => JSON.parse(String(call[0])) as Record<string, unknown>
  );
}

describe('security analysis callback rollback ingress', () => {
  it('rejects requests without scoped callback authentication', async () => {
    const response = await POST(await callbackRequest({ token: 'wrong-token' }), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects malformed callback payload before Worker admission', async () => {
    const response = await POST(await callbackRequest({ payload: { status: 'completed' } }), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed', '{not-json'],
    ['empty', ''],
  ])('returns 400 for %s JSON body without calling the Worker', async (_label, rawBody) => {
    const response = await POST(await callbackRequest({ rawBody }), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({ error: 'Invalid callback payload' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('authenticates before parsing malformed JSON', async () => {
    const response = await POST(
      await callbackRequest({ token: 'wrong-token', rawBody: '{not-json' }),
      { params: Promise.resolve({ findingId }) }
    );

    expect(response.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns success only after durable Worker callback admission succeeds', async () => {
    mockFetch.mockResolvedValue(Response.json({ success: true, accepted: true }, { status: 202 }));

    const response = await POST(await callbackRequest(), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ success: true, accepted: true });
    expect(mockFetch).toHaveBeenCalledWith(
      `https://security-auto-analysis.test/internal/security-analysis-callback/${findingId}?attempt=${attemptToken}`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'content-type': 'application/json',
          'X-Callback-Token': await callbackToken(),
        }),
      })
    );
  });

  it('forwards structured failure and assistant text instead of stripping them', async () => {
    mockFetch.mockResolvedValue(Response.json({ success: true, accepted: true }, { status: 202 }));
    const payload = {
      sessionId: 'session-123',
      cloudAgentSessionId: 'agent-123',
      executionId: 'exec-123',
      messageId: 'msg-123',
      status: 'failed',
      errorMessage: 'Repository clone timed out',
      failure: {
        stage: 'pre_dispatch',
        code: 'workspace_setup_failed',
        subtype: 'git_clone_timeout',
        message: 'Repository clone timed out',
      },
      failureStage: 'pre_dispatch',
      lastAssistantMessageText: 'Partial analysis',
      lastAssistantMessageTextTruncation: {
        originalUtf8ByteLength: 123,
        retainedUtf8ByteLength: 37,
      },
      idempotencyKey: 'msg-123',
    };

    const response = await POST(await callbackRequest({ payload }), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(202);
    const forwardedBody = mockFetch.mock.calls[0]?.[1]?.body;
    expect(typeof forwardedBody).toBe('string');
    expect(JSON.parse(forwardedBody as string)).toEqual(payload);
  });

  it('propagates Worker queue admission failure instead of acknowledging work', async () => {
    mockFetch.mockResolvedValue(Response.json({ error: 'Queue unavailable' }, { status: 503 }));

    const response = await POST(await callbackRequest(), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'Queue unavailable' });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('attributes non-JSON Worker responses to the worker_response stage', async () => {
    mockFetch.mockResolvedValue(new Response('not json', { status: 200 }));

    const response = await POST(await callbackRequest(), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Failed to admit callback',
      message: expect.any(String),
    });
    expect(loggedRecords()).toEqual([
      expect.objectContaining({
        event: 'security_analysis_callback_failed',
        route: 'security_analysis_callback',
        stage: 'worker_response',
        status: 500,
        errorKind: 'unexpected_error',
        errorName: 'SyntaxError',
      }),
    ]);
    expect(loggedRecords()[0]).not.toHaveProperty('timeoutStage');
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [capturedError, context] = mockCaptureException.mock.calls[0]!;
    expect((capturedError as Error).name).toBe('SyntaxError');
    expect(context).toMatchObject({
      tags: {
        source: 'security-analysis-callback-api',
        route: 'security_analysis_callback',
        stage: 'worker_response',
        status: '500',
        errorKind: 'unexpected_error',
      },
      extra: { findingId },
    });
    const contextTags = (context as { tags?: Record<string, unknown> } | undefined)?.tags;
    expect(contextTags).not.toHaveProperty('findingId');
  });

  it('preserves error codes and redacts callback secrets when fetch rejects', async () => {
    const token = await callbackToken();
    const secret = process.env.CALLBACK_TOKEN_SECRET!;
    const rejection = Object.assign(
      new Error(
        `upstream failure attempt=${attemptToken} encoded=${encodeURIComponent(attemptToken)} token=${token} secret=${secret}`
      ),
      { code: 'ECONNRESET' }
    );
    mockFetch.mockRejectedValue(rejection);

    const response = await POST(await callbackRequest(), {
      params: Promise.resolve({ findingId }),
    });

    expect(response.status).toBe(500);
    expect(loggedRecords()).toEqual([
      expect.objectContaining({
        event: 'security_analysis_callback_failed',
        route: 'security_analysis_callback',
        stage: 'worker_forward',
        status: 500,
        errorKind: 'unexpected_error',
        errorName: 'Error',
        errorCode: 'ECONNRESET',
      }),
    ]);
    const logPayload = JSON.stringify(loggedRecords());
    expect(logPayload).not.toContain(attemptToken);
    expect(logPayload).not.toContain(token);
    expect(logPayload).not.toContain(secret);
    expect(logPayload).not.toContain(findingId);

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [capturedError, context] = mockCaptureException.mock.calls[0]!;
    expect((capturedError as Error & { code?: string }).code).toBe('ECONNRESET');
    expect(JSON.stringify(context)).not.toContain(attemptToken);
    expect(JSON.stringify(context)).not.toContain(token);
    expect(JSON.stringify(context)).not.toContain(secret);
    expect(context).toMatchObject({
      tags: {
        source: 'security-analysis-callback-api',
        stage: 'worker_forward',
        status: '500',
        errorKind: 'unexpected_error',
      },
      extra: { findingId, errorCode: 'ECONNRESET' },
    });
    const contextTags = (context as { tags?: Record<string, unknown> } | undefined)?.tags;
    expect(contextTags).not.toHaveProperty('findingId');
    const capturedMessage = (capturedError as Error).message;
    expect(capturedMessage).not.toContain(attemptToken);
    expect(capturedMessage).not.toContain(token);
    expect(capturedMessage).not.toContain(secret);
  });

  it('answers 504 when the Worker never responds, instead of holding the request open', async () => {
    const request = await callbackRequest();
    jest.useFakeTimers();
    try {
      let fetchStarted!: () => void;
      const started = new Promise<void>(resolve => {
        fetchStarted = resolve;
      });
      mockFetch.mockImplementation(() => {
        // Resolves once the bounded fetch armed its budget timer.
        fetchStarted();
        return new Promise<Response>(() => {});
      });

      const pending = POST(request, { params: Promise.resolve({ findingId }) });
      await started;
      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);

      const response = await pending;
      expect(response.status).toBe(504);
      await expect(response.json()).resolves.toEqual({
        error: 'Security analysis Worker did not respond in time',
      });
      expect(loggedRecords()).toEqual([
        expect.objectContaining({
          event: 'security_analysis_callback_failed',
          route: 'security_analysis_callback',
          stage: 'worker_forward',
          status: 504,
          errorKind: 'worker_timeout',
          errorName: 'ServiceFetchTimeoutError',
          timeoutStage: 'fetch_headers',
          budgetMs: CONTROL_PLANE_UPSTREAM_BUDGET_MS,
        }),
      ]);
      expect(JSON.stringify(loggedRecords())).not.toContain(attemptToken);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const [capturedError, context] = mockCaptureException.mock.calls[0]!;
      expect((capturedError as Error).name).toBe('ServiceFetchTimeoutError');
      expect(context).toMatchObject({
        tags: {
          source: 'security-analysis-callback-api',
          route: 'security_analysis_callback',
          stage: 'worker_forward',
          status: '504',
          errorKind: 'worker_timeout',
          timeoutStage: 'fetch_headers',
        },
        extra: {
          findingId,
          timeoutStage: 'fetch_headers',
          budgetMs: CONTROL_PLANE_UPSTREAM_BUDGET_MS,
        },
      });
      const contextTags = (context as { tags?: Record<string, unknown> } | undefined)?.tags;
      expect(contextTags).not.toHaveProperty('findingId');
    } finally {
      jest.useRealTimers();
    }
  });
});
