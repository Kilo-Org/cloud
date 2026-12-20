import { afterAll, beforeEach, describe, expect, test } from '@jest/globals';
import {
  AUTO_ROUTING_ORGANIZATION_HEADER,
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
} from '@kilocode/auto-routing-contracts';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { autoRoutingRouter } from '@/routers/auto-routing-router';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  AUTO_ROUTING_WORKER_URL: 'https://auto-routing.example.com',
}));

const mockFetch = jest.fn<Promise<Response>, [string, RequestInit?]>();
const originalFetch = globalThis.fetch;
const user = defineTestUser();
const organizationId = '12345678-1234-4234-8234-123456789abc';
const routerId = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  mockFetch.mockReset();
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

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

const planResponse = {
  baseRouter: 'efficient',
  engineIdentity: 'engine-1',
  repetitions: 1,
  items: [],
  staleEntries: [],
};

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

function callerFor(headers: Record<string, string>, overrides: Partial<TRPCContext> = {}) {
  return autoRoutingRouter.createCaller({
    user,
    headersList: new Headers(headers),
    credential: 'human_bearer',
    authViaToken: true,
    ...overrides,
  });
}

function bearerCaller(overrides: Partial<TRPCContext> = {}) {
  return callerFor({ authorization: 'Bearer inbound-token' }, overrides);
}

function workerResponse(url: string): Response {
  if (url.endsWith(CUSTOM_ROUTER_DECIDE_PATH)) return Response.json(decideResponse);
  if (url.endsWith(CUSTOM_ROUTER_EVAL_PLAN_PATH)) return Response.json(planResponse);
  if (url.endsWith(CUSTOM_ROUTER_EVAL_CASE_PATH)) return Response.json(caseResponse);
  if (url.endsWith(CUSTOM_ROUTER_EVAL_RESULT_PATH)) return Response.json({ score: 0.5 });
  throw new Error(`unexpected worker URL: ${url}`);
}

describe('autoRouting custom router CLI procedures', () => {
  test('forwards all four calls with the bearer and canonical organization header', async () => {
    mockFetch.mockImplementation(async url => workerResponse(url));
    const caller = bearerCaller();
    const uppercaseOrganizationId = organizationId.toUpperCase();

    await expect(
      caller.customRouterDecide({ ...decideRequest, organizationId: uppercaseOrganizationId })
    ).resolves.toEqual(decideResponse);
    await expect(
      caller.customRouterEvalPlan({ routerId, organizationId: uppercaseOrganizationId })
    ).resolves.toEqual(planResponse);
    await expect(
      caller.customRouterEvalCase({
        routerId,
        caseId: 'case-1',
        organizationId: uppercaseOrganizationId,
      })
    ).resolves.toEqual(caseResponse);
    await expect(
      caller.customRouterEvalResult({ ...resultRequest, organizationId: uppercaseOrganizationId })
    ).resolves.toEqual({ score: 0.5 });

    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      `https://auto-routing.example.com${CUSTOM_ROUTER_DECIDE_PATH}`,
      `https://auto-routing.example.com${CUSTOM_ROUTER_EVAL_PLAN_PATH}`,
      `https://auto-routing.example.com${CUSTOM_ROUTER_EVAL_CASE_PATH}`,
      `https://auto-routing.example.com${CUSTOM_ROUTER_EVAL_RESULT_PATH}`,
    ]);
    for (const [, init] of mockFetch.mock.calls) {
      expect(init?.headers).toMatchObject({
        authorization: 'Bearer inbound-token',
        [AUTO_ROUTING_ORGANIZATION_HEADER]: organizationId,
      });
    }
    const bodies = mockFetch.mock.calls.map(
      ([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>
    );
    expect(bodies.map(body => 'organizationId' in body)).toEqual([false, false, false, false]);
    expect(bodies[0]).toEqual(decideRequest);
    expect(bodies[1]).toEqual({ routerId });
    expect(bodies[2]).toEqual({ routerId, caseId: 'case-1' });
    expect(bodies[3]).toEqual(resultRequest);
  });

  test('omits the organization header for personal calls', async () => {
    mockFetch.mockResolvedValue(Response.json(decideResponse));

    await bearerCaller().customRouterDecide(decideRequest);

    const [, init] = mockFetch.mock.calls[0]!;
    expect(init?.headers).not.toHaveProperty(AUTO_ROUTING_ORGANIZATION_HEADER);
  });

  test('refuses a signed organization credential for omitted or mismatched organizations before fetching', async () => {
    const signedOrganizationId = '22222222-2222-4222-8222-222222222222';
    mockFetch.mockResolvedValue(Response.json(decideResponse));
    const caller = bearerCaller({ signedOrganizationId });

    await expect(caller.customRouterDecide(decideRequest)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.customRouterEvalPlan({ routerId, organizationId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.customRouterDecide({ ...decideRequest, organizationId: signedOrganizationId })
    ).resolves.toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('requires a non-empty inbound bearer before fetching', async () => {
    mockFetch.mockResolvedValue(Response.json(decideResponse));

    await expect(callerFor({}).customRouterDecide(decideRequest)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(
      callerFor({ authorization: 'Bearer   ' }).customRouterDecide(decideRequest)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('maps Worker failures and malformed responses to stable tRPC codes', async () => {
    const caller = bearerCaller();

    mockFetch.mockResolvedValueOnce(
      Response.json({ error: { code: 'quota_exceeded', message: 'try later' } }, { status: 429 })
    );
    await expect(caller.customRouterDecide(decideRequest)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'try later',
    });

    mockFetch.mockResolvedValueOnce(Response.json({ decision: {}, decisionId: 'x' }));
    await expect(caller.customRouterDecide(decideRequest)).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
    });

    mockFetch.mockRejectedValueOnce(new Error('network down'));
    await expect(caller.customRouterDecide(decideRequest)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });
});
