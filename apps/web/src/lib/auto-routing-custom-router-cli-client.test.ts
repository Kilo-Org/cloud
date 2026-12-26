jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  AUTO_ROUTING_WORKER_URL: 'https://auto-routing.example.com',
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  AUTO_ROUTING_ORGANIZATION_HEADER,
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  type ClientEvalCaseRequest,
  type ClientEvalPlanRequest,
  type ClientEvalResultUpload,
  type CustomRouterDecideRequest,
  type CustomRouterDecideResponse,
} from '@kilocode/auto-routing-contracts';
import { RetryAfterError } from '@kilocode/web-shared/lib/trpc/transport';
import { TRPCError } from '@trpc/server';
import {
  customRouterDecideWithWorker,
  customRouterEvalCaseWithWorker,
  customRouterEvalPlanWithWorker,
  customRouterEvalResultWithWorker,
} from './auto-routing-custom-router-cli-client';

const PROD_ORG = '00000000-0000-4000-8000-000000000001';
const ROUTER_ID = '00000000-0000-4000-8000-000000000002';
const originalFetch = globalThis.fetch;
const CLI_CALLER_AUTHORIZATION = ['Bearer', 'caller-token'].join(' ');

function cliCaller(authorization = CLI_CALLER_AUTHORIZATION) {
  return { authorization, organizationId: null };
}

const mockFetch = jest.fn<Promise<Response>, [string, RequestInit?]>();

beforeEach(() => {
  mockFetch.mockReset();
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const decideBody: CustomRouterDecideRequest = {
  model: 'kilo-auto/custom/coding',
  messages: [{ role: 'user', content: 'hello' }],
  sessionId: null,
  clientEntries: [],
};

const decideResponse: CustomRouterDecideResponse = {
  decision: {
    entry: { kind: 'client', provider: 'ollama', model: 'qwen3:8b' },
    model: 'client:ollama/qwen3:8b',
    variant: null,
    stale: false,
    fallback: false,
    sticky: false,
    taskType: null,
    subtaskType: null,
    tableVersion: null,
  },
  decisionId: 'v1.payload.signature',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function expectTrpcError(
  promise: Promise<unknown>,
  code: string,
  message?: string | RegExp
): Promise<TRPCError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TRPCError);
  const trpcError = caught as TRPCError;
  expect(trpcError.code).toBe(code);
  if (typeof message === 'string') expect(trpcError.message).toBe(message);
  else if (message !== undefined) expect(trpcError.message).toMatch(message);
  return trpcError;
}

describe('auto-routing custom-router CLI Worker client', () => {
  test('forwards the caller bearer and canonical organization header to the decide route', async () => {
    mockFetch.mockResolvedValue(jsonResponse(decideResponse));

    await expect(
      customRouterDecideWithWorker(
        decideBody,
        { authorization: 'Bearer caller-token', organizationId: PROD_ORG.toUpperCase() },
        { workerUrl: 'https://auto-routing.example.com' }
      )
    ).resolves.toEqual(decideResponse);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe(`https://auto-routing.example.com${CUSTOM_ROUTER_DECIDE_PATH}`);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify(decideBody),
      signal: expect.any(AbortSignal),
    });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer caller-token');
    expect(headers.get(AUTO_ROUTING_ORGANIZATION_HEADER)).toBe(PROD_ORG);
    expect(headers.get('content-type')).toBe('application/json');
  });

  test('omits the organization header for a personal caller', async () => {
    mockFetch.mockResolvedValue(jsonResponse(decideResponse));

    await customRouterDecideWithWorker(decideBody, {
      authorization: 'Bearer caller-token',
      organizationId: null,
    });

    const headers = new Headers(mockFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get(AUTO_ROUTING_ORGANIZATION_HEADER)).toBeNull();
    expect(headers.get('authorization')).toBe('Bearer caller-token');
  });

  test('calls the eval plan, case, and result routes with their response schemas', async () => {
    const planBody: ClientEvalPlanRequest = { routerId: ROUTER_ID };
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        baseRouter: 'efficient',
        engineIdentity: 'engine:v1',
        repetitions: 1,
        items: [],
        staleEntries: [],
      })
    );
    await expect(
      customRouterEvalPlanWithWorker(planBody, {
        authorization: 'Bearer t',
        organizationId: PROD_ORG,
      })
    ).resolves.toMatchObject({ baseRouter: 'efficient', repetitions: 1 });
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      `https://auto-routing.example.com${CUSTOM_ROUTER_EVAL_PLAN_PATH}`
    );

    const caseBody: ClientEvalCaseRequest = { routerId: ROUTER_ID, caseId: 'case-1' };
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        caseId: 'case-1',
        baseRouter: 'efficient',
        prompt: 'Run the case',
        timeoutMs: 1000,
      })
    );
    await expect(
      customRouterEvalCaseWithWorker(caseBody, {
        authorization: 'Bearer t',
        organizationId: null,
      })
    ).resolves.toMatchObject({ caseId: 'case-1', prompt: 'Run the case' });
    expect(mockFetch.mock.calls[1]?.[0]).toBe(
      `https://auto-routing.example.com${CUSTOM_ROUTER_EVAL_CASE_PATH}`
    );

    const resultBody: ClientEvalResultUpload = {
      routerId: ROUTER_ID,
      engineIdentity: 'engine:v1',
      entry: { kind: 'client', provider: 'ollama', model: 'qwen3:8b' },
      variant: null,
      caseId: 'case-1',
      rep: 0,
      output: 'answer',
      costUsd: 0,
      durationMs: 10,
      exitCode: 0,
      timedOut: false,
    };
    mockFetch.mockResolvedValueOnce(jsonResponse({ score: 0.75 }));
    await expect(
      customRouterEvalResultWithWorker(resultBody, {
        authorization: 'Bearer t',
        organizationId: null,
      })
    ).resolves.toEqual({ score: 0.75 });
    expect(mockFetch.mock.calls[2]?.[0]).toBe(
      `https://auto-routing.example.com${CUSTOM_ROUTER_EVAL_RESULT_PATH}`
    );
  });

  test('refuses a missing or malformed bearer token before any Worker call', async () => {
    for (const authorization of [null, '', 'Basic abc', 'Bearer']) {
      await expectTrpcError(
        customRouterDecideWithWorker(decideBody, { authorization, organizationId: null }),
        'UNAUTHORIZED'
      );
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test.each([
    ['unauthorized', 401, 'UNAUTHORIZED'],
    ['forbidden', 403, 'FORBIDDEN'],
    ['router_not_found', 404, 'NOT_FOUND'],
    ['invalid_request', 400, 'BAD_REQUEST'],
    ['insufficient_balance', 402, 'PRECONDITION_FAILED'],
    ['quota_exceeded', 429, 'TOO_MANY_REQUESTS'],
    ['custom_router_unavailable', 422, 'PRECONDITION_FAILED'],
    ['stale_engine_identity', 409, 'CONFLICT'],
    ['internal_error', 500, 'INTERNAL_SERVER_ERROR'],
  ] as const)('maps Worker error code %s to %s', async (errorCode, status, trpcCode) => {
    mockFetch.mockResolvedValue(
      jsonResponse({ error: { code: errorCode, message: `worker ${errorCode}` } }, status)
    );

    await expectTrpcError(
      customRouterDecideWithWorker(decideBody, {
        authorization: 'Bearer caller-token',
        organizationId: null,
      }),
      trpcCode,
      `worker ${errorCode}`
    );
  });

  test.each([
    [503, 'internal_error', 'SERVICE_UNAVAILABLE'],
    [504, 'internal_error', 'TIMEOUT'],
    [502, undefined, 'SERVICE_UNAVAILABLE'],
    [408, undefined, 'TIMEOUT'],
  ] as const)('maps HTTP status %s with code %s to %s', async (status, errorCode, trpcCode) => {
    mockFetch.mockResolvedValue(
      errorCode === undefined
        ? jsonResponse({ raw: 'unstructured' }, status)
        : jsonResponse({ error: { code: errorCode, message: 'unavailable' } }, status)
    );

    const error = await expectTrpcError(
      customRouterEvalPlanWithWorker(
        { routerId: ROUTER_ID },
        { authorization: 'Bearer caller-token', organizationId: null }
      ),
      trpcCode
    );
    expect(error.message).not.toContain('unstructured');
  });

  test('maps malformed error bodies by status without leaking the raw body or token', async () => {
    mockFetch.mockResolvedValue(
      new Response(`not json token=caller-token`, {
        status: 403,
        headers: { 'content-type': 'text/plain' },
      })
    );

    const error = await expectTrpcError(
      customRouterDecideWithWorker(decideBody, {
        authorization: 'Bearer caller-token',
        organizationId: null,
      }),
      'FORBIDDEN'
    );
    expect(error.message).not.toContain('caller-token');
    expect(error.message).not.toContain('not json');
  });

  test('fails closed on malformed success bodies', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ decision: { model: 'wrong' } }));

    await expectTrpcError(
      customRouterDecideWithWorker(decideBody, {
        authorization: 'Bearer caller-token',
        organizationId: null,
      }),
      'INTERNAL_SERVER_ERROR',
      'Auto routing worker returned an invalid response'
    );
  });

  test('fails closed when the Worker URL is missing or invalid', async () => {
    for (const workerUrl of ['', 'not-a-url', 'http://auto-routing.example.com']) {
      await expectTrpcError(
        customRouterDecideWithWorker(
          decideBody,
          { authorization: 'Bearer caller-token', organizationId: null },
          { workerUrl }
        ),
        'INTERNAL_SERVER_ERROR'
      );
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('maps network failures and timeouts to retryable errors', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expectTrpcError(
      customRouterDecideWithWorker(decideBody, {
        authorization: 'Bearer caller-token',
        organizationId: null,
      }),
      'SERVICE_UNAVAILABLE'
    );

    mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    await expectTrpcError(
      customRouterDecideWithWorker(decideBody, {
        authorization: 'Bearer caller-token',
        organizationId: null,
      }),
      'TIMEOUT'
    );
  });

  test('keeps a timeout that fires while reading the response body', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      mockFetch.mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException('timed out', name));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
      await expectTrpcError(customRouterDecideWithWorker(decideBody, cliCaller()), 'TIMEOUT');
    }
  });

  test('preserves the Worker Retry-After header on the TRPCError', async () => {
    mockFetch.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'internal_error', message: 'temporarily unavailable' } }),
        {
          status: 503,
          headers: { 'content-type': 'application/json', 'retry-after': '5' },
        }
      )
    );

    const error = await expectTrpcError(
      customRouterDecideWithWorker(decideBody, cliCaller()),
      'SERVICE_UNAVAILABLE'
    );
    expect(error.cause).toBeInstanceOf(RetryAfterError);
    expect((error.cause as RetryAfterError).retryAfterSeconds).toBe(5);
  });

  test('preserves the Worker quota_exceeded retryAt on the TRPCError', async () => {
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    mockFetch.mockResolvedValue(
      jsonResponse({ error: { code: 'quota_exceeded', message: 'quota reached', retryAt } }, 429)
    );

    const error = await expectTrpcError(
      customRouterEvalResultWithWorker(
        {
          routerId: ROUTER_ID,
          engineIdentity: 'engine:v1',
          entry: { kind: 'client', provider: 'ollama', model: 'qwen3:8b' },
          variant: null,
          caseId: 'case-1',
          rep: 0,
          output: 'answer',
          costUsd: 0,
          durationMs: 10,
          exitCode: 0,
          timedOut: false,
        },
        cliCaller()
      ),
      'TOO_MANY_REQUESTS'
    );
    expect(error.cause).toBeInstanceOf(RetryAfterError);
    expect((error.cause as RetryAfterError).retryAt).toBe(retryAt);
    expect((error.cause as RetryAfterError).retryAfterSeconds).toBeGreaterThan(0);
  });
});
