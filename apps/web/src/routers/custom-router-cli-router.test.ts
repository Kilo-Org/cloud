const mockWorkerUrl = { value: 'https://auto-routing.example.com' };
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  get AUTO_ROUTING_WORKER_URL() {
    return mockWorkerUrl.value;
  },
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  ...jest.requireActual<object>('@/lib/auth/kilo-token-signing'),
  generateApiToken: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureOrganizationAccess: jest.fn(),
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import type {
  ClientEvalPlanResponse,
  ClientEvalResultUpload,
  CustomRouterDecideResponse,
} from '@kilocode/auto-routing-contracts';
import type { User } from '@kilocode/db/schema';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { customRouterCliRouter } from './custom-router-cli-router';

const createCaller = createCallerFactory(
  createTRPCRouter({ customRouterCli: customRouterCliRouter })
);

const ORG_ID = 'abcdef12-1234-4abc-8def-abcdef123456';
const ROUTER_ID = '22222222-2222-4222-8222-222222222222';
const MODEL = 'kilo-auto/custom/coding';
const GATEWAY_MODEL = 'anthropic/claude-sonnet-4';

const user = { id: 'user-1', api_token_pepper: 'pepper-1' } as User;
const caller = createCaller({ user });

const decideRequest = {
  model: MODEL,
  messages: [{ role: 'user', content: 'hello' }],
  sessionId: 'session-1',
  clientEntries: [],
};

const decideResponse: CustomRouterDecideResponse = {
  decision: {
    entry: { kind: 'gateway', model: GATEWAY_MODEL },
    model: GATEWAY_MODEL,
    variant: null,
    stale: false,
    fallback: false,
    sticky: false,
    taskType: null,
    subtaskType: null,
    tableVersion: null,
  },
  decisionId: 'decision-1',
};

const evalPlanResponse: ClientEvalPlanResponse = {
  baseRouter: 'efficient',
  engineIdentity: 'engine-1',
  repetitions: 1,
  items: [],
  staleEntries: [],
};

const evalResultRequest: ClientEvalResultUpload = {
  routerId: ROUTER_ID,
  engineIdentity: 'engine-1',
  entry: { kind: 'gateway', model: GATEWAY_MODEL },
  variant: null,
  caseId: 'case-1',
  rep: 0,
  output: 'answer',
  costUsd: 0.01,
  durationMs: 1200,
  exitCode: 0,
  timedOut: false,
};

const mockedGenerateApiToken = jest.mocked(generateApiToken);
const mockedEnsureOrganizationAccess = jest.mocked(ensureOrganizationAccess);
const nativeFetch = globalThis.fetch;
const fetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>();

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

describe('customRouterCli', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockWorkerUrl.value = 'https://auto-routing.example.com';
    mockedGenerateApiToken.mockResolvedValue('minted-token');
    mockedEnsureOrganizationAccess.mockResolvedValue('owner');
    fetchMock.mockRejectedValue(new Error('unexpected fetch'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = nativeFetch;
    jest.restoreAllMocks();
  });

  test('proxies a personal decide call without organization scope', async () => {
    fetchMock.mockResolvedValue(jsonResponse(decideResponse));

    const result = await caller.customRouterCli.decide(decideRequest);

    expect(result).toEqual(decideResponse);
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedGenerateApiToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: user.id, api_token_pepper: user.api_token_pepper }),
      undefined,
      { expiresIn: 300 }
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://auto-routing.example.com/v1/decide');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('authorization')).toBe('Bearer minted-token');
    expect(headers.get('x-kilocode-organizationid')).toBeNull();
    expect(JSON.parse(init?.body as string)).toEqual(decideRequest);
  });

  test('scopes an organization decide call and strips organizationId from the worker body', async () => {
    mockedEnsureOrganizationAccess.mockResolvedValue('member');
    fetchMock.mockResolvedValue(jsonResponse(decideResponse));

    const result = await caller.customRouterCli.decide({
      ...decideRequest,
      organizationId: ORG_ID,
    });

    expect(result).toEqual(decideResponse);
    expect(mockedEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORG_ID,
      undefined
    );
    expect(mockedGenerateApiToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: user.id }),
      { organizationId: ORG_ID },
      { expiresIn: 300 }
    );
    const [, init] = fetchMock.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect(headers.get('x-kilocode-organizationid')).toBe(ORG_ID);
    const forwarded = JSON.parse(init?.body as string) as Record<string, unknown>;
    expect(forwarded).toEqual(decideRequest);
    expect(forwarded).not.toHaveProperty('organizationId');
  });

  test('refuses an organization decide call for a user without organization access', async () => {
    mockedEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'Not a member' })
    );

    await expect(
      caller.customRouterCli.decide({ ...decideRequest, organizationId: ORG_ID })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses an organization-bound credential acting in personal scope', async () => {
    const signedCaller = createCaller({ user, signedOrganizationId: ORG_ID });

    await expect(signedCaller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses an organization-bound credential naming another organization', async () => {
    const otherOrgId = '33333333-3333-4333-8333-333333333333';
    const signedCaller = createCaller({ user, signedOrganizationId: ORG_ID });

    await expect(
      signedCaller.customRouterCli.decide({ ...decideRequest, organizationId: otherOrgId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('canonicalizes an uppercase organizationId before scoping and forwarding', async () => {
    fetchMock.mockResolvedValue(jsonResponse(decideResponse));

    await caller.customRouterCli.decide({
      ...decideRequest,
      organizationId: ORG_ID.toUpperCase(),
    });

    expect(mockedEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORG_ID,
      undefined
    );
    expect(mockedGenerateApiToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: user.id }),
      { organizationId: ORG_ID },
      { expiresIn: 300 }
    );
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(new Headers(init?.headers).get('x-kilocode-organizationid')).toBe(ORG_ID);
  });

  test('requires billing roles for organization evalPlan and never calls the worker on refusal', async () => {
    mockedEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'Member role is not enough' })
    );

    await expect(
      caller.customRouterCli.evalPlan({ routerId: ROUTER_ID, organizationId: ORG_ID })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockedEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORG_ID,
      ORGANIZATION_BILLING_ROLES
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('proxies an allowed organization evalPlan and strips organizationId', async () => {
    fetchMock.mockResolvedValue(jsonResponse(evalPlanResponse));

    const result = await caller.customRouterCli.evalPlan({
      routerId: ROUTER_ID,
      organizationId: ORG_ID,
    });

    expect(result).toEqual(evalPlanResponse);
    expect(mockedEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORG_ID,
      ORGANIZATION_BILLING_ROLES
    );
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://auto-routing.example.com/v1/eval/plan');
    expect(JSON.parse(init?.body as string)).toEqual({ routerId: ROUTER_ID });
    expect(new Headers(init?.headers).get('x-kilocode-organizationid')).toBe(ORG_ID);
  });

  test('proxies personal evalCase and evalResult requests', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          caseId: 'case-1',
          baseRouter: 'efficient',
          prompt: 'solve this',
          timeoutMs: 1000,
        })
      )
      .mockResolvedValueOnce(jsonResponse({ score: 0.75 }));

    const evalCase = await caller.customRouterCli.evalCase({
      routerId: ROUTER_ID,
      caseId: 'case-1',
    });
    const evalResult = await caller.customRouterCli.evalResult(evalResultRequest);

    expect(evalCase).toEqual({
      caseId: 'case-1',
      baseRouter: 'efficient',
      prompt: 'solve this',
      timeoutMs: 1000,
    });
    expect(evalResult).toEqual({ score: 0.75 });
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'https://auto-routing.example.com/v1/eval/case',
      'https://auto-routing.example.com/v1/eval/result',
    ]);
  });

  test('maps quota_exceeded and Retry-After to TOO_MANY_REQUESTS with a retry cause', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: { code: 'quota_exceeded', message: 'Too many eval requests' } },
        { status: 429, headers: { 'retry-after': '7' } }
      )
    );

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many eval requests',
      cause: expect.objectContaining({ retryAfterSeconds: 7 }),
    });
  });

  test('preserves Retry-After and status on worker internal_error responses', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: 'internal_error', message: 'Account checks are unavailable' } },
          { status: 503, headers: { 'retry-after': '5' } }
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: 'internal_error', message: 'Internal error' } },
          { status: 500, headers: { 'retry-after': '3' } }
        )
      );

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Account checks are unavailable',
      cause: expect.objectContaining({ retryAfterSeconds: 5 }),
    });
    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal error',
      cause: expect.objectContaining({ retryAfterSeconds: 3 }),
    });
  });

  test('maps insufficient_balance to PRECONDITION_FAILED', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: { code: 'insufficient_balance', message: 'Insufficient balance' } },
        { status: 402 }
      )
    );

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Insufficient balance',
    });
  });

  test('maps an unconfigured worker URL to SERVICE_UNAVAILABLE', async () => {
    mockWorkerUrl.value = '';

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockedGenerateApiToken).not.toHaveBeenCalled();
  });

  test('refuses a non-HTTPS off-loopback worker URL before minting a token', async () => {
    mockWorkerUrl.value = 'http://auto-routing.example.com';

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(mockedGenerateApiToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('starts the request deadline before minting the worker token', async () => {
    const controller = new AbortController();
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const mintStarted = Promise.withResolvers<void>();
    mockedGenerateApiToken.mockImplementation(() => {
      mintStarted.resolve();
      return new Promise<string>(() => undefined);
    });

    const pending = caller.customRouterCli.decide(decideRequest);
    await mintStarted.promise;
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

    await expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(timeoutSpy).toHaveBeenCalledWith(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('maps a worker timeout to TIMEOUT', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
  });

  test('maps a timeout during response body reads to TIMEOUT', async () => {
    const bodyTimeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const okResponse = jsonResponse(decideResponse);
    jest.spyOn(okResponse, 'json').mockRejectedValue(bodyTimeout);
    const errorResponse = jsonResponse(
      { error: { code: 'internal_error', message: 'Internal error' } },
      { status: 500 }
    );
    jest.spyOn(errorResponse, 'json').mockRejectedValue(bodyTimeout);
    fetchMock.mockResolvedValueOnce(okResponse).mockResolvedValueOnce(errorResponse);

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
  });

  test('rejects an invalid worker response payload', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ decision: {} }));

    await expect(caller.customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Auto-routing worker returned an invalid response',
    });
  });
});
