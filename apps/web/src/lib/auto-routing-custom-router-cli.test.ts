import { afterAll, beforeEach, describe, expect, it } from '@jest/globals';
import { AUTO_ROUTING_ORGANIZATION_HEADER } from '@kilocode/auto-routing-contracts';
import {
  customRouterDecide,
  customRouterEvalCase,
  customRouterEvalPlan,
  customRouterEvalResult,
} from './auto-routing-custom-router-cli';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  AUTO_ROUTING_WORKER_URL: 'https://auto-routing.example.com',
}));

const mockFetch = jest.fn<Promise<Response>, [string, RequestInit?]>();
const originalFetch = globalThis.fetch;

beforeEach(() => {
  mockFetch.mockReset();
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const organizationId = '12345678-1234-4234-8234-123456789abc';

const decideRequest = {
  model: 'kilo-auto/custom/org/my-router',
  messages: [{ role: 'user', content: 'hi' }],
  sessionId: null,
  clientEntries: [],
};

const decideResponse = {
  decision: {
    entry: { kind: 'client', provider: 'ollama', model: 'qwen3:32b' },
    model: 'client:ollama/qwen3:32b',
    variant: null,
    stale: false,
    fallback: false,
    sticky: false,
    taskType: null,
    subtaskType: null,
    tableVersion: null,
  },
  decisionId: 'v1.abc.def',
};

const routerId = '11111111-1111-4111-8111-111111111111';
const planRequest = { routerId };
const planResponse = {
  baseRouter: 'efficient',
  engineIdentity: 'engine-1',
  repetitions: 1,
  items: [],
  staleEntries: [],
};
const caseRequest = { routerId, caseId: 'case-1' };
const caseResponse = {
  caseId: 'case-1',
  baseRouter: 'efficient',
  prompt: 'do the thing',
  timeoutMs: 1000,
};
const resultRequest = {
  routerId,
  engineIdentity: 'engine-1',
  entry: { kind: 'client' as const, provider: 'ollama', model: 'qwen3:32b' },
  variant: null,
  caseId: 'case-1',
  rep: 0,
  output: 'answer',
  costUsd: 0.01,
  durationMs: 100,
  exitCode: 0,
  timedOut: false,
};
const resultResponse = { score: 0.5 };

describe('auto-routing custom router CLI client', () => {
  it('forwards the bearer, canonical organization header, and body without organizationId for decide', async () => {
    mockFetch.mockResolvedValue(Response.json(decideResponse));

    await expect(
      customRouterDecide(
        { authorization: 'Bearer inbound-token', organizationId: organizationId.toUpperCase() },
        decideRequest
      )
    ).resolves.toEqual(decideResponse);

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://auto-routing.example.com/v1/decide');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      authorization: 'Bearer inbound-token',
      'content-type': 'application/json',
      [AUTO_ROUTING_ORGANIZATION_HEADER]: organizationId,
    });
    expect(JSON.parse(init?.body as string)).toEqual(decideRequest);
  });

  it('omits the organization header for a personal call', async () => {
    mockFetch.mockResolvedValue(Response.json(decideResponse));

    await customRouterDecide({ authorization: 'Bearer inbound-token' }, decideRequest);

    const [, init] = mockFetch.mock.calls[0]!;
    expect(init?.headers).not.toHaveProperty(AUTO_ROUTING_ORGANIZATION_HEADER);
    expect(init?.headers).toMatchObject({ authorization: 'Bearer inbound-token' });
  });

  it('posts eval plan, case, and result to their worker routes with the organization header', async () => {
    mockFetch
      .mockResolvedValueOnce(Response.json(planResponse))
      .mockResolvedValueOnce(Response.json(caseResponse))
      .mockResolvedValueOnce(Response.json(resultResponse));

    await expect(
      customRouterEvalPlan(
        { authorization: 'Bearer inbound-token', organizationId: organizationId.toUpperCase() },
        planRequest
      )
    ).resolves.toEqual(planResponse);
    await expect(
      customRouterEvalCase(
        { authorization: 'Bearer inbound-token', organizationId: organizationId.toUpperCase() },
        caseRequest
      )
    ).resolves.toEqual(caseResponse);
    await expect(
      customRouterEvalResult(
        { authorization: 'Bearer inbound-token', organizationId: organizationId.toUpperCase() },
        resultRequest
      )
    ).resolves.toEqual(resultResponse);

    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://auto-routing.example.com/v1/eval/plan',
      'https://auto-routing.example.com/v1/eval/case',
      'https://auto-routing.example.com/v1/eval/result',
    ]);
    expect(mockFetch.mock.calls.map(([, init]) => JSON.parse(init?.body as string))).toEqual([
      planRequest,
      caseRequest,
      resultRequest,
    ]);
    for (const [, init] of mockFetch.mock.calls) {
      expect(init?.headers).toMatchObject({
        authorization: 'Bearer inbound-token',
        [AUTO_ROUTING_ORGANIZATION_HEADER]: organizationId,
      });
    }
  });

  it.each(['', 'Basic abc', 'Bearer', 'Bearer   '])(
    'rejects a missing or non-bearer inbound authorization %j before fetching',
    async authorization => {
      await expect(customRouterDecide({ authorization }, decideRequest)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['unauthorized', 'UNAUTHORIZED'],
    ['forbidden', 'FORBIDDEN'],
    ['router_not_found', 'NOT_FOUND'],
    ['invalid_request', 'BAD_REQUEST'],
    ['insufficient_balance', 'PRECONDITION_FAILED'],
    ['custom_router_unavailable', 'PRECONDITION_FAILED'],
    ['quota_exceeded', 'TOO_MANY_REQUESTS'],
    ['stale_engine_identity', 'CONFLICT'],
    ['internal_error', 'INTERNAL_SERVER_ERROR'],
  ] as const)('maps worker error code %s to %s', async (workerCode, trpcCode) => {
    mockFetch.mockResolvedValue(
      Response.json({ error: { code: workerCode, message: 'worker refused' } }, { status: 400 })
    );

    await expect(
      customRouterDecide({ authorization: 'Bearer inbound-token' }, decideRequest)
    ).rejects.toMatchObject({ code: trpcCode, message: 'worker refused' });
  });

  it('maps malformed successful responses to BAD_GATEWAY', async () => {
    mockFetch.mockResolvedValue(Response.json({ decision: {}, decisionId: 'x' }));

    await expect(
      customRouterDecide({ authorization: 'Bearer inbound-token' }, decideRequest)
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
  });

  it('maps an unexpected error body to BAD_GATEWAY without exposing it', async () => {
    mockFetch.mockResolvedValue(
      Response.json(
        { error: { code: 'not-a-code', message: 'secret-internal-detail' } },
        { status: 500 }
      )
    );

    const error = await customRouterDecide(
      { authorization: 'Bearer inbound-token' },
      decideRequest
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'BAD_GATEWAY' });
    expect((error as Error).message).not.toContain('secret-internal-detail');
  });

  it('maps network failures to SERVICE_UNAVAILABLE', async () => {
    mockFetch.mockRejectedValue(new Error('socket hang up'));

    await expect(
      customRouterDecide({ authorization: 'Bearer inbound-token' }, decideRequest)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
});
