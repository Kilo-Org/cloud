import { describe, it, expect, beforeEach, afterEach, afterAll } from '@jest/globals';
import { captureException, captureMessage } from '@sentry/nextjs';
import type { User } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { getBYOKforOrganization, getBYOKforUser } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import type {
  MicrodollarUsageContext,
  MicrodollarUsageStats,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { resolveOrganizationMemberModelDecision } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  emitApiMetricsForResponse,
  emitApiMetrics,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import {
  decide,
  releaseDecideLease,
  type DecideResponse,
} from '@kilocode/web-shared/lib/bouncer/client';
import { BOUNCER_DECIDE_TIMEOUT_MS } from '@kilocode/web-shared/lib/bouncer/inference';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { after, NextResponse } from 'next/server';
import { INVALID_TOKEN_CODE } from '@kilocode/web-shared/lib/ai-gateway/llm-proxy-helpers';
import {
  UPSTREAM_DURATION_BUDGET_MS,
  UpstreamTimeoutError,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';

jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
// Read per request when the caller has no BYOK key, so the environment value is the one sent.
process.env.MISTRAL_API_KEY = 'system-mistral-key';
jest.mock('@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server', () => ({
  emitApiMetricsForResponse: jest.fn(),
  emitApiMetrics: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/bouncer/client') as Record<string, unknown>),
  decide: jest.fn(),
  releaseDecideLease: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage');
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok');
jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/ai-gateway/is-free-model') as Record<
    string,
    unknown
  >),
  isFreeModel: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    resolveOrganizationMemberModelDecision: jest.fn().mockResolvedValue({
      decision: { allowed: true },
    }),
  })
);
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(0),
    getdel: jest.fn().mockResolvedValue(null),
  };
  return { getRedisClient: async () => redisClient };
});
jest.mock('@kilocode/web-shared/lib/debugUtils', () => ({
  debugSaveProxyRequest: jest.fn(),
  debugSaveProxyResponseStream: jest.fn(),
}));

jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));

const mockedLogMicrodollarUsage = jest.fn(
  async (_stats: MicrodollarUsageStats, _ctx: MicrodollarUsageContext) => null
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/processUsage', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/ai-gateway/processUsage') as Record<
    string,
    unknown
  >),
  logMicrodollarUsageAndReportToBouncer: (
    stats: MicrodollarUsageStats,
    ctx: MicrodollarUsageContext
  ) => mockedLogMicrodollarUsage(stats, ctx),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetBalanceAndOrgSettings = jest.mocked(getBalanceAndOrgSettings);
const mockedGetBYOKforOrganization = jest.mocked(getBYOKforOrganization);
const mockedGetBYOKforUser = jest.mocked(getBYOKforUser);
const mockedResolveOrganizationMemberModelDecision = jest.mocked(
  resolveOrganizationMemberModelDecision
);
const mockedDecide = jest.mocked(decide);
const mockedReleaseDecideLease = jest.mocked(releaseDecideLease);
const mockedFetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
const originalFetch = globalThis.fetch;

function makeRequest(
  model = 'mistralai/codestral-2508',
  stream = false,
  extraHeaders: Record<string, string> = {}
) {
  return new Request('http://localhost:3000/api/fim/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': '127.0.0.1',
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      prompt: 'const value =',
      suffix: ';',
      max_tokens: 100,
      ...(stream ? { stream: true } : {}),
    }),
  });
}

function setOrganizationAuth({
  balance = 1000,
  settings,
}: {
  balance?: number;
  settings?: OrganizationSettings;
} = {}) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: {
      id: 'user-123',
      google_user_email: 'test@example.com',
      microdollars_used: 0,
    } as User,
    authFailedResponse: null,
    organizationId: 'org-123',
  });
  mockedGetBalanceAndOrgSettings.mockResolvedValue({
    balance,
    settings,
    plan: 'teams',
  });
  mockedGetBYOKforOrganization.mockResolvedValue(null);
  mockedGetBYOKforUser.mockResolvedValue(null);
}

function makeUpstreamResponse() {
  return new Response(
    JSON.stringify({
      id: 'fim-test',
      model: 'codestral-2508',
      usage: {
        prompt_tokens: 1_000,
        completion_tokens: 100,
        total_tokens: 1_100,
      },
      choices: [{ text: ' completion' }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function makeUpstreamErrorResponse(status: number) {
  return Response.json({ error: { message: 'Upstream request failed' } }, { status });
}

async function flushAfter() {
  await new Promise(resolve => setImmediate(resolve));
  const pending = jest.mocked(after).mock.calls.map(([work]) => work);
  jest.mocked(after).mockClear();
  await Promise.all(pending.map(work => (typeof work === 'function' ? work() : work)));
}

describe('POST /api/fim/completions', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    globalThis.fetch = mockedFetch;
    mockedLogMicrodollarUsage.mockResolvedValue(null);
    jest.mocked(isFreeModel).mockReturnValue(false);
    mockedDecide.mockResolvedValue(null);
    mockedReleaseDecideLease.mockResolvedValue(undefined);
    mockedResolveOrganizationMemberModelDecision.mockResolvedValue({
      policy: {} as never,
      decision: { allowed: true },
    });
  });

  afterEach(async () => {
    await flushAfter();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it('bills the Codestral model when using the system key', async () => {
    setOrganizationAuth();
    const upstreamResponse = makeUpstreamResponse();
    const cloneSpy = jest.spyOn(upstreamResponse, 'clone');
    mockedFetch.mockResolvedValue(upstreamResponse);

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(
      makeRequest('mistralai/codestral-2508', false, {
        'x-kilocode-mode': 'code',
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedFetch.mock.calls[0];
    expect(init).toBeDefined();
    const headers = new Headers(init?.headers);
    expect(url).toBe('https://api.mistral.ai/v1/fim/completions');
    expect(JSON.parse(init?.body as string).model).toBe('codestral-2508');
    expect(headers.get('authorization')).toBe('Bearer system-mistral-key');
    expect(headers.get('content-type')).toBe('application/json');
    for (const [name, value] of Object.entries(ATTRIBUTION_HEADERS)) {
      expect(headers.get(name)).toBe(value);
    }

    await flushAfter();
    const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
    expect(stats.cost_mUsd).toBe(390);
    expect(stats.market_cost).toBe(390);

    expect(jest.mocked(emitApiMetricsForResponse)).toHaveBeenCalledWith(
      {
        kiloUserId: 'user-123',
        organizationId: 'org-123',
        isAnonymous: false,
        isStreaming: false,
        userByok: false,
        provider: 'mistral',
        requestedModel: 'mistralai/codestral-2508',
        resolvedModel: 'mistralai/codestral-2508',
        toolsAvailable: [],
        toolsUsed: [],
        ttfbMs: expect.any(Number),
        statusCode: 200,
        mode: 'code',
      },
      expect.any(Promise),
      expect.any(Number)
    );
    expect(cloneSpy).toHaveBeenCalledTimes(1);
  });

  it('emits gateway metrics for a bodyless upstream response without cloning it', async () => {
    setOrganizationAuth();
    const upstreamResponse = new Response(null, { status: 200 });
    const cloneSpy = jest.spyOn(upstreamResponse, 'clone');
    mockedFetch.mockResolvedValue(upstreamResponse);

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(
      makeRequest('mistralai/codestral-2508', false, {
        'x-kilocode-mode': 'code',
      }) as never
    );

    expect(response.status).toBe(500);
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(emitApiMetricsForResponse).not.toHaveBeenCalled();
    expect(emitApiMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 200,
        mode: 'code',
        completeRequestMs: expect.any(Number),
      })
    );
  });

  describe('upstream duration and cancellation', () => {
    let budgetTimer: AbortController;

    beforeEach(() => {
      setOrganizationAuth();
      budgetTimer = new AbortController();
      jest.spyOn(AbortSignal, 'timeout').mockReturnValue(budgetTimer.signal);
    });

    it.each([
      ['network', 503, ProxyErrorType.upstream_disconnect],
      ['budget', 503, ProxyErrorType.upstream_disconnect],
      ['client', 499, ProxyErrorType.client_disconnect],
    ])(
      'classifies a %s failure before headers without accounting',
      async (failure, status, errorType) => {
        const client = new AbortController();
        const started = Promise.withResolvers<void>();
        mockedFetch.mockImplementation((_input, init) => {
          const signal = init?.signal;
          if (!signal) throw new Error('Expected an upstream signal');
          started.resolve();
          if (failure === 'network') return Promise.reject(new TypeError('fetch failed'));
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });

        const { handleFimCompletionsRequest } = await import('./fim-completions');
        const pending = handleFimCompletionsRequest(
          new Request(makeRequest(undefined, false, { 'x-vercel-id': 'sfo1::fim-timeout' }), {
            signal: client.signal,
          }) as never
        );
        await started.promise;
        if (failure === 'budget') budgetTimer.abort();
        if (failure === 'client') {
          const reason = new Error('The response was aborted');
          reason.name = 'ResponseAborted';
          client.abort(reason);
        }
        const response = await pending;

        expect(UPSTREAM_DURATION_BUDGET_MS).toBe(600_000);
        expect(AbortSignal.timeout).toHaveBeenCalledWith(600_000);
        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toMatchObject({
          error_type: errorType,
          vercel_request_id: 'sfo1::fim-timeout',
        });
        expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
        expect(emitApiMetricsForResponse).not.toHaveBeenCalled();
        expect(emitApiMetrics).toHaveBeenCalledTimes(1);
        expect(emitApiMetrics).toHaveBeenCalledWith(
          expect.objectContaining({ statusCode: status, completeRequestMs: expect.any(Number) })
        );
        expect(captureException).toHaveBeenCalledTimes(failure === 'client' ? 0 : 1);
      }
    );

    it('keeps the deadline armed after headers and settles accounting when the body aborts', async () => {
      mockedFetch.mockImplementation(async (_input, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error('Expected an upstream signal');
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
          }),
          { headers: { 'content-type': 'application/json' } }
        );
      });

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest() as never);
      expect(response.status).toBe(200);
      expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
      const bodyRead = expect(response.text()).rejects.toBeInstanceOf(UpstreamTimeoutError);
      budgetTimer.abort();
      await bodyRead;
      await flushAfter();

      expect(mockedLogMicrodollarUsage).toHaveBeenCalledTimes(1);
      expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
        expect.objectContaining({ hasError: true, cost_mUsd: 0, inputTokens: 0, outputTokens: 0 }),
        expect.objectContaining({ api_kind: 'fim_completions', status_code: 200 })
      );
      expect(emitApiMetrics).not.toHaveBeenCalled();
      expect(emitApiMetricsForResponse).toHaveBeenCalledTimes(1);
      await expect(jest.mocked(emitApiMetricsForResponse).mock.calls[0][1]).resolves.toMatchObject({
        hasError: true,
        cost_mUsd: 0,
      });
      expect(captureException).not.toHaveBeenCalled();
    });
  });

  it('rejects an exhausted balance for the Codestral model', async () => {
    setOrganizationAuth({ balance: 0 });

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
      error_type: ProxyErrorType.insufficient_credits,
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404, 422, 429, 500, 502, 503, 504])(
    'passes upstream %s through without Sentry',
    async status => {
      setOrganizationAuth();
      mockedFetch.mockResolvedValue(makeUpstreamErrorResponse(status));

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest() as never);

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: { message: 'Upstream request failed' } });
      await flushAfter();
      expect(captureMessage).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
    }
  );

  it.each([null, [], [{ providerId: 'openai', decryptedAPIKey: 'unused-key' }]])(
    'masks a platform-funded 402 with BYOK entries %j and preserves upstream accounting',
    async byokEntries => {
      setOrganizationAuth();
      mockedGetBYOKforOrganization.mockResolvedValue(byokEntries as never);
      mockedFetch.mockResolvedValue(makeUpstreamErrorResponse(402));

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest() as never);

      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error_type: ProxyErrorType.temporarily_unavailable,
      });
      await flushAfter();
      expect(captureMessage).toHaveBeenCalledWith(
        'mistral returned 402 Payment Required',
        expect.objectContaining({
          extra: expect.objectContaining({ status: 402 }),
        })
      );
      expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
        expect.objectContaining({ status_code: 402, hasError: true, cost_mUsd: 0 }),
        expect.objectContaining({ status_code: 402, user_byok: false })
      );
      expect(emitApiMetricsForResponse).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 402, userByok: false }),
        expect.any(Promise),
        expect.any(Number)
      );
    }
  );

  it.each([
    ['mistralai/codestral-2508', 'codestral'],
    ['mistralai/codestral-2508', 'mistral'],
  ])('passes a BYOK 402 through for %s using %s without Sentry', async (model, providerId) => {
    setOrganizationAuth();
    mockedGetBYOKforOrganization.mockResolvedValue([
      { providerId, decryptedAPIKey: 'user-supplied-key' },
    ] as never);
    mockedFetch.mockResolvedValue(makeUpstreamErrorResponse(402));

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest(model) as never);

    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: { message: 'Upstream request failed' } });
    const [url, init] = mockedFetch.mock.calls[0];
    expect(url).toBe(
      providerId === 'codestral'
        ? 'https://codestral.mistral.ai/v1/fim/completions'
        : 'https://api.mistral.ai/v1/fim/completions'
    );
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer user-supplied-key');
    await flushAfter();
    expect(captureMessage).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
      expect.objectContaining({ status_code: 402, hasError: true, cost_mUsd: 0 }),
      expect.objectContaining({ status_code: 402, user_byok: true })
    );
  });

  it.each([
    ['mistral', 'codestral', 'https://api.mistral.ai/v1/fim/completions'],
    ['codestral', 'mistral', 'https://codestral.mistral.ai/v1/fim/completions'],
  ])(
    'serves a codestral model with the first-ranked %s key over the %s key',
    async (firstProviderId, secondProviderId, expectedUrl) => {
      setOrganizationAuth();
      mockedGetBYOKforOrganization.mockResolvedValue([
        { providerId: firstProviderId, decryptedAPIKey: `${firstProviderId}-key` },
        { providerId: secondProviderId, decryptedAPIKey: `${secondProviderId}-key` },
      ] as never);
      mockedFetch.mockResolvedValue(makeUpstreamResponse());

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(
        makeRequest('mistralai/codestral-2508') as never
      );

      expect(response.status).toBe(200);
      const [url, init] = mockedFetch.mock.calls[0];
      expect(url).toBe(expectedUrl);
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${firstProviderId}-key`);
    }
  );

  it.each([
    'codestral-2508',
    'mistralai/codestral-2508:free',
    'mistralai/codestral-latest',
    'inception/mercury-edit-2',
  ])('rejects unknown FIM model or alias %s', async model => {
    setOrganizationAuth();

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest(model) as never);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error_type: ProxyErrorType.unsupported_fim_model,
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('allows Mistral BYOK with an exhausted balance', async () => {
    setOrganizationAuth({ balance: 0 });
    mockedGetBYOKforOrganization.mockResolvedValue([
      { providerId: 'mistral', decryptedAPIKey: 'user-mistral-key' },
    ] as never);
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(200);
    const [, init] = mockedFetch.mock.calls[0];
    expect(init).toBeDefined();
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer user-mistral-key');
    await flushAfter();
    const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
    expect(stats.cost_mUsd).toBe(0);
    expect(stats.market_cost).toBe(390);
  });

  it('forwards the Codestral model to Mistral', async () => {
    setOrganizationAuth({
      settings: { data_collection: 'deny' } satisfies OrganizationSettings,
    });
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedFetch.mock.calls[0];
    expect(url).toBe('https://api.mistral.ai/v1/fim/completions');
    const upstreamBody = JSON.parse(init?.body as string);
    expect(upstreamBody.prompt).toBe('const value =');
    expect(upstreamBody.suffix).toBe(';');
  });

  it('forwards a BYOK request to its provider', async () => {
    setOrganizationAuth({
      balance: 0,
      settings: { data_collection: 'deny' } satisfies OrganizationSettings,
    });
    mockedGetBYOKforOrganization.mockResolvedValue([
      { providerId: 'mistral', decryptedAPIKey: 'org-mistral-key' },
    ] as never);
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(200);
    const [, init] = mockedFetch.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer org-mistral-key');
  });

  it('asks Mistral to report usage in a stream and bills it', async () => {
    setOrganizationAuth();
    const chunk = (fields: object) =>
      `data: ${JSON.stringify({ id: 'cmpl-1', model: 'codestral-2508', created: 1, ...fields })}\n\n`;
    mockedFetch.mockResolvedValue(
      new Response(
        chunk({ choices: [{ index: 0, text: ' compl', finish_reason: null }] }) +
          chunk({ choices: [{ index: 0, text: 'etion', finish_reason: 'stop' }] }) +
          chunk({
            choices: [],
            usage: { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 },
          }) +
          'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )
    );

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest(undefined, true) as never);
    await response.text();

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string).stream_options).toEqual({ include_usage: true });
    await flushAfter();
    const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
    expect(stats).toMatchObject({
      responseContent: ' completion',
      inputTokens: 1_000,
      outputTokens: 100,
      cost_mUsd: 390,
    });
  });

  it.each([
    [true, { include_usage: true }],
    [false, undefined],
  ])('sets stream_options for stream %s', async (stream, expected) => {
    setOrganizationAuth();
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    await handleFimCompletionsRequest(makeRequest(undefined, stream) as never);

    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string).stream_options).toEqual(expected);
  });

  it.each<OrganizationSettings | undefined>([
    { data_collection: 'allow' },
    { data_collection: null },
    undefined,
  ])('forwards a request for organization settings %j', async settings => {
    setOrganizationAuth({ settings });
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('answers malformed JSON without reporting it to Sentry', async () => {
    setOrganizationAuth();

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(
      new Request('http://localhost:3000/api/fim/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
        body: '{"model": ',
      }) as never
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Malformed JSON',
      error_type: ProxyErrorType.invalid_request,
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('answers a rejected credential with INVALID_TOKEN', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false as const, error: 'Invalid API token' },
        { status: 401 }
      ),
      credentialsRejected: true,
    });

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer error="invalid_token"');
    await expect(response.json()).resolves.toMatchObject({ error: { code: INVALID_TOKEN_CODE } });
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('passes an authentication failure without a rejected credential through', async () => {
    const authFailedResponse = NextResponse.json(
      { success: false as const, error: 'Access denied (not a member of the organization)' },
      { status: 403 }
    );
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse,
      credentialsRejected: false,
    });

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response).toBe(authFailedResponse);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  describe('managed key admission', () => {
    afterEach(() => {
      globalThis.__kilocodeServerSecretRead = undefined;
    });

    it('does not read the key or start admission for an already-aborted request', async () => {
      setOrganizationAuth();
      const read = jest.fn(async () => 'selected-fim-key');
      installServerSecretRead(read);
      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(
        new Request(makeRequest(undefined, false, { 'x-vercel-id': 'sfo1::fim-cancel' }), {
          signal: AbortSignal.abort(),
        }) as never
      );

      expect(response.status).toBe(499);
      await expect(response.json()).resolves.toMatchObject({
        error_type: ProxyErrorType.client_disconnect,
        vercel_request_id: 'sfo1::fim-cancel',
      });
      await flushAfter();
      expect(read).not.toHaveBeenCalled();
      expect(mockedDecide).not.toHaveBeenCalled();
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
    });

    it.each([
      ['client', 499, ProxyErrorType.client_disconnect],
      ['deadline', 503, ProxyErrorType.temporarily_unavailable],
    ] as const)(
      'stops before admission when %s aborts a stalled key read',
      async (cause, status, errorType) => {
        setOrganizationAuth();
        const client = new AbortController();
        const keyDeadline = new AbortController();
        const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(keyDeadline.signal);
        const key = Promise.withResolvers<string>();
        const readStarted = Promise.withResolvers<void>();
        const read = jest.fn(async () => {
          readStarted.resolve();
          return key.promise;
        });
        installServerSecretRead(read);
        const { handleFimCompletionsRequest } = await import('./fim-completions');
        const responsePromise = handleFimCompletionsRequest(
          new Request(makeRequest(), { signal: client.signal }) as never
        );

        await readStarted.promise;
        if (cause === 'client') client.abort();
        else keyDeadline.abort(new DOMException('Key read deadline', 'TimeoutError'));

        const response = await responsePromise;
        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toMatchObject({ error_type: errorType });

        if (cause === 'client') key.reject(new Error('selected read rejected after disconnect'));
        else key.resolve('key delivered after expiry');
        await flushAfter();
        expect(read.mock.calls).toEqual([['MISTRAL_API_KEY', true]]);
        expect(timeout.mock.calls).toEqual([[BOUNCER_DECIDE_TIMEOUT_MS]]);
        expect(mockedDecide).not.toHaveBeenCalled();
        expect(mockedFetch).not.toHaveBeenCalled();
        expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
      }
    );

    it.each([
      { phase: 'on key delivery', expiresAfterDelivery: false, disconnect: false },
      { phase: 'just before admission', expiresAfterDelivery: true, disconnect: false },
      { phase: 'when client abort wins', expiresAfterDelivery: false, disconnect: true },
    ])(
      'stops before admission $phase when the key budget has elapsed but the timer has not fired',
      async ({ expiresAfterDelivery, disconnect }) => {
        setOrganizationAuth();
        mockedFetch.mockResolvedValue(makeUpstreamResponse());
        const client = new AbortController();
        const keyDeadline = new AbortController();
        jest.spyOn(AbortSignal, 'timeout').mockReturnValue(keyDeadline.signal);
        const startedAt = 100;
        const clock = jest.spyOn(performance, 'now').mockReturnValue(startedAt);
        const key = Promise.withResolvers<string>();
        const readStarted = Promise.withResolvers<void>();
        installServerSecretRead(async () => {
          readStarted.resolve();
          return key.promise;
        });
        const { handleFimCompletionsRequest } = await import('./fim-completions');
        const responsePromise = handleFimCompletionsRequest(
          new Request(makeRequest(), { signal: client.signal }) as never
        );

        await readStarted.promise;
        const expiresAt = startedAt + BOUNCER_DECIDE_TIMEOUT_MS;
        clock.mockReturnValue(expiresAt + 1);
        if (expiresAfterDelivery) clock.mockReturnValueOnce(expiresAt - 1);
        if (disconnect) client.abort();
        key.resolve('selected-fim-key');

        const response = await responsePromise;
        expect(response.status).toBe(disconnect ? 499 : 503);
        await expect(response.json()).resolves.toMatchObject({
          error_type: disconnect
            ? ProxyErrorType.client_disconnect
            : ProxyErrorType.temporarily_unavailable,
        });
        expect(keyDeadline.signal.aborted).toBe(false);
        await flushAfter();
        expect(mockedDecide).not.toHaveBeenCalled();
        expect(mockedFetch).not.toHaveBeenCalled();
        expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
      }
    );
  });

  describe('bouncer wiring', () => {
    function verdict(fields: Partial<DecideResponse>): DecideResponse {
      return { enforced: false, flags: [], spendWatch: false, ...fields } as DecideResponse;
    }

    it('rejects an enforced verdict before the upstream call', async () => {
      setOrganizationAuth();
      mockedDecide.mockResolvedValue(verdict({ enforced: true, code: 'rate_limited' }));

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest() as never);

      expect(response.status).toBe(429);
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockedDecide).toHaveBeenCalledTimes(1);
    });

    it('sends a shadow verdict and carries its identity and spend watch into usage', async () => {
      setOrganizationAuth();
      mockedDecide.mockResolvedValue(
        verdict({ enforced: false, code: 'restricted', spendWatch: true })
      );
      mockedFetch.mockResolvedValue(makeUpstreamResponse());

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest() as never);

      expect(response.status).toBe(200);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      expect(mockedDecide).toHaveBeenCalledTimes(1);
      const decided = mockedDecide.mock.calls[0]?.[0];
      expect(decided).toMatchObject({
        tier: 'team',
        accountId: 'org:org-123',
        userId: 'user-123',
        ip: '127.0.0.1',
      });

      await flushAfter();
      const [, usageContext] = mockedLogMicrodollarUsage.mock.calls[0];
      expect(usageContext.bouncer).toEqual({
        requestId: decided?.requestId,
        occurredAt: expect.any(Date),
        accountId: 'org:org-123',
        clientIp: '127.0.0.1',
        clientAttributed: false,
        requestedLogprobs: false,
        samples: null,
        promptSimHash: null,
        spendWatch: true,
      });
      expect(mockedReleaseDecideLease).toHaveBeenCalledTimes(1);
      expect(mockedReleaseDecideLease).toHaveBeenCalledWith({
        requestId: decided?.requestId,
        accountId: 'org:org-123',
      });
    });

    it('sends the request when decide fails', async () => {
      setOrganizationAuth();
      mockedDecide.mockRejectedValue(new Error('bouncer unreachable'));
      mockedFetch.mockResolvedValue(makeUpstreamResponse());

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest() as never);

      expect(response.status).toBe(200);
      await flushAfter();
      expect(mockedLogMicrodollarUsage.mock.calls[0]?.[1].bouncer?.spendWatch).toBe(false);
      expect(mockedReleaseDecideLease).not.toHaveBeenCalled();
    });
  });
});
