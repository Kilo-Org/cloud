import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { NextRequest } from 'next/server';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import type * as routeModule from './route';

const mockCaptureException = jest.fn<(error: unknown, context?: unknown) => void>();

jest.mock('@sentry/nextjs', () => ({
  captureException: mockCaptureException,
}));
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
const callbackRoute = '/api/internal/security-analysis-callback/[findingId]';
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

beforeEach(() => {
  mockFetch.mockReset();
  mockCaptureException.mockReset();
});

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
  });

  it('answers 504 when the Worker never responds, instead of holding the request open', async () => {
    const request = await callbackRequest();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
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

      expect(consoleError).toHaveBeenCalledTimes(1);
      const record = JSON.parse(consoleError.mock.calls[0]?.[0] as string);
      expect(record).toMatchObject({
        event: 'security_analysis_callback_failed',
        route: callbackRoute,
        stage: 'worker_forward',
        status: 504,
        errorKind: 'service_fetch_timeout',
        error_kind: 'service_fetch_timeout',
        timeoutStage: 'worker_forward',
        timeout_stage: 'worker_forward',
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException.mock.calls[0]?.[1]).toEqual({
        level: 'warning',
        tags: {
          source: 'security-analysis-callback-api',
          route: callbackRoute,
          stage: 'worker_forward',
          status: '504',
          errorKind: 'service_fetch_timeout',
          error_kind: 'service_fetch_timeout',
          timeoutStage: 'worker_forward',
          timeout_stage: 'worker_forward',
        },
      });
      const telemetry = JSON.stringify({
        console: consoleError.mock.calls,
        sentry: mockCaptureException.mock.calls,
      });
      expect(telemetry).not.toContain(findingId);
      expect(telemetry).not.toContain(attemptToken);
    } finally {
      consoleError.mockRestore();
      jest.useRealTimers();
    }
  });

  it('logs and captures a Worker forwarding failure with secrets redacted', async () => {
    const derivedToken = await callbackToken();
    const failure = new Error(
      `worker rejected finding ${findingId} attempt ${attemptToken} token ${derivedToken} secret test-callback-token-secret`
    );
    mockFetch.mockRejectedValue(failure);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await POST(await callbackRequest(), {
        params: Promise.resolve({ findingId }),
      });

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: 'Failed to admit callback',
        message: failure.message,
      });

      expect(consoleError).toHaveBeenCalledTimes(1);
      const record = JSON.parse(consoleError.mock.calls[0]?.[0] as string);
      expect(record).toMatchObject({
        event: 'security_analysis_callback_failed',
        route: callbackRoute,
        stage: 'worker_forward',
        status: 500,
        errorKind: 'error',
        error_kind: 'error',
      });
      expect(record.error).toContain('[redacted]');
      expect(record).not.toHaveProperty('timeoutStage');
      expect(record).not.toHaveProperty('timeout_stage');
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const captured = mockCaptureException.mock.calls[0]?.[0] as Error;
      expect(captured.message).toContain('[redacted]');
      expect(mockCaptureException.mock.calls[0]?.[1]).toEqual({
        level: 'error',
        tags: {
          source: 'security-analysis-callback-api',
          route: callbackRoute,
          stage: 'worker_forward',
          status: '500',
          errorKind: 'error',
          error_kind: 'error',
        },
      });

      const telemetry = JSON.stringify({
        console: consoleError.mock.calls,
        sentry: mockCaptureException.mock.calls,
      });
      expect(telemetry).not.toContain(findingId);
      expect(telemetry).not.toContain(attemptToken);
      expect(telemetry).not.toContain(derivedToken);
      expect(telemetry).not.toContain('test-callback-token-secret');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('attributes a Worker response parse failure to worker_response_parse', async () => {
    mockFetch.mockResolvedValue(
      new Response('{not-json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await POST(await callbackRequest(), {
        params: Promise.resolve({ findingId }),
      });

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({
        error: 'Failed to admit callback',
      });

      expect(consoleError).toHaveBeenCalledTimes(1);
      const record = JSON.parse(consoleError.mock.calls[0]?.[0] as string);
      expect(record).toMatchObject({
        event: 'security_analysis_callback_failed',
        route: callbackRoute,
        stage: 'worker_response_parse',
        status: 500,
        errorKind: 'syntax_error',
        error_kind: 'syntax_error',
        errorName: 'SyntaxError',
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ name: 'SyntaxError' })
      );
      expect(mockCaptureException.mock.calls[0]?.[1]).toEqual({
        level: 'error',
        tags: {
          source: 'security-analysis-callback-api',
          route: callbackRoute,
          stage: 'worker_response_parse',
          status: '500',
          errorKind: 'syntax_error',
          error_kind: 'syntax_error',
        },
      });
      const telemetry = JSON.stringify({
        console: consoleError.mock.calls,
        sentry: mockCaptureException.mock.calls,
      });
      expect(telemetry).not.toContain(findingId);
      expect(telemetry).not.toContain(attemptToken);
    } finally {
      consoleError.mockRestore();
    }
  });
});
