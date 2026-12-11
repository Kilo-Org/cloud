import { describe, it, expect, beforeEach, afterEach, afterAll } from '@jest/globals';
import { captureException, captureMessage } from '@sentry/nextjs';
import type { User } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { getStoredByokKeys } from '@kilocode/web-shared/lib/ai-gateway/byok';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import type {
  MicrodollarUsageContext,
  MicrodollarUsageStats,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { resolveOrganizationMemberModelDecision } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  emitApiMetricsForResponse,
  emitGatewayApiMetrics,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import {
  decide,
  releaseDecideLease,
  type DecideResponse,
} from '@kilocode/web-shared/lib/bouncer/client';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { after, NextResponse } from 'next/server';
import { INVALID_TOKEN_CODE } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { UPSTREAM_DURATION_BUDGET_MS } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';
import type { FakeR2ClientModule } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';
import {
  archivedUpstreamIdRecord,
  upstreamIdArchiveEnv,
  USAGE_ID_PATTERN,
} from '@kilocode/web-shared/tests/helpers/upstream-id-archive.helper';

jest.mock('@kilocode/web-shared/lib/r2/create-client', () =>
  jest
    .requireActual<{
      createFakeR2ClientModule: () => FakeR2ClientModule;
    }>('@kilocode/web-shared/tests/helpers/fake-r2.helper')
    .createFakeR2ClientModule()
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
  withCompatHackScope: (run: () => unknown) => run(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server', () => ({
  emitApiMetricsForResponse: jest.fn(),
  emitGatewayApiMetrics: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/bouncer/client') as Record<string, unknown>),
  decide: jest.fn(),
  releaseDecideLease: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage');
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/ai-gateway/byok'),
  getStoredByokKeys: jest.fn(),
}));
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
  return {
    redisClient,
    getRedisClient: async () => redisClient,
    getDeferredRedisClient: async () => redisClient,
  };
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

const { fakeR2 } = jest.requireMock<FakeR2ClientModule>(
  '@kilocode/web-shared/lib/r2/create-client'
);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetBalanceAndOrgSettings = jest.mocked(getBalanceAndOrgSettings);
const mockedGetStoredByokKeys = jest.mocked(getStoredByokKeys);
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

type StoredKey = {
  providerId: UserByokProviderId;
  isEnabled?: boolean;
  unreadable?: boolean;
  /** The decryption fails unexpectedly, as for a key with no encryption envelope. */
  throws?: boolean;
};

/** Stores the owner's keys, in the order the owner ranked them; a key decrypts to `<providerId>-key`. */
function storeKeys(...keys: StoredKey[]) {
  const decrypt = jest.fn(async (providerId: UserByokProviderId) => {
    const key = keys.find(candidate => candidate.providerId === providerId);
    if (key?.throws) throw new Error('BYOK key has no encryption envelope');
    if (key?.unreadable) return { kind: 'unreadable' as const };
    return {
      kind: 'decrypted' as const,
      credential: { providerId, decryptedAPIKey: `${providerId}-key` },
    };
  });
  mockedGetStoredByokKeys.mockResolvedValue({
    keys: keys.map(({ providerId, isEnabled = true }) => ({
      providerId,
      isEnabled,
      serveCatalogModels: false,
    })),
    decrypt,
  });
  return decrypt;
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
      byok_kilo_credits_fallback: false,
    } as User,
    authFailedResponse: null,
    organizationId: 'org-123',
  });
  mockedGetBalanceAndOrgSettings.mockResolvedValue({
    balance,
    settings,
    plan: 'teams',
  });
  storeKeys();
}

/** A personal request: no organization, with the user's own fallback setting. */
function setUserAuth(byokKiloCreditsFallback: boolean, balance = 1000) {
  mockedGetUserFromAuth.mockResolvedValue({
    user: {
      id: 'user-123',
      google_user_email: 'test@example.com',
      microdollars_used: 0,
      byok_kilo_credits_fallback: byokKiloCreditsFallback,
    } as User,
    authFailedResponse: null,
    organizationId: undefined,
  });
  mockedGetBalanceAndOrgSettings.mockResolvedValue({
    balance,
    settings: undefined,
    plan: undefined,
  });
  storeKeys();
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
    jest.replaceProperty(process, 'env', { ...process.env, MISTRAL_API_KEY: 'system-mistral-key' });
    globalThis.fetch = mockedFetch;
    mockedLogMicrodollarUsage.mockResolvedValue(null);
    jest.mocked(isFreeModel).mockResolvedValue(false);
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
    expect(emitGatewayApiMetrics).toHaveBeenCalledWith(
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

        expect(UPSTREAM_DURATION_BUDGET_MS).toBe(1_600_000);
        expect(AbortSignal.timeout).toHaveBeenCalledWith(1_600_000);
        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toMatchObject({
          error_type: errorType,
          vercel_request_id: 'sfo1::fim-timeout',
        });
        expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
        expect(emitApiMetricsForResponse).not.toHaveBeenCalled();
        expect(emitGatewayApiMetrics).toHaveBeenCalledTimes(1);
        expect(emitGatewayApiMetrics).toHaveBeenCalledWith(
          expect.objectContaining({ statusCode: status, completeRequestMs: expect.any(Number) })
        );
        expect(captureException).toHaveBeenCalledTimes(failure === 'client' ? 0 : 1);
      }
    );

    it('keeps the deadline armed after headers and settles accounting when the body aborts', async () => {
      const started = Promise.withResolvers<void>();
      mockedFetch.mockImplementation(async (_input, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error('Expected an upstream signal');
        started.resolve();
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
      const pending = handleFimCompletionsRequest(makeRequest() as never);
      await started.promise;
      expect(mockedLogMicrodollarUsage).not.toHaveBeenCalled();
      budgetTimer.abort();
      // The JSON body is read to rewrite its id, so the budget expiring ends the response.
      const response = await pending;
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        error_type: 'timeout',
      });
      await flushAfter();

      expect(mockedLogMicrodollarUsage).toHaveBeenCalledTimes(1);
      expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
        expect.objectContaining({ hasError: true, cost_mUsd: 0, inputTokens: 0, outputTokens: 0 }),
        expect.objectContaining({ api_kind: 'fim_completions', status_code: 200 })
      );
      expect(emitGatewayApiMetrics).not.toHaveBeenCalled();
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

  it.each([
    [[]],
    [[{ providerId: 'openai' }]],
    [[{ providerId: 'openai', isEnabled: false }]],
  ] as const)(
    'masks a platform-funded 402 with BYOK entries %j and preserves upstream accounting',
    async byokEntries => {
      setOrganizationAuth();
      storeKeys(...byokEntries);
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
  ] as const)(
    'passes a BYOK 402 through for %s using %s without Sentry',
    async (model, providerId) => {
      setOrganizationAuth();
      storeKeys({ providerId });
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
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${providerId}-key`);
      await flushAfter();
      expect(captureMessage).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(mockedLogMicrodollarUsage).toHaveBeenCalledWith(
        expect.objectContaining({ status_code: 402, hasError: true, cost_mUsd: 0 }),
        expect.objectContaining({ status_code: 402, user_byok: true })
      );
    }
  );

  it.each([
    ['mistral', 'codestral', 'https://api.mistral.ai/v1/fim/completions'],
    ['codestral', 'mistral', 'https://codestral.mistral.ai/v1/fim/completions'],
  ] as const)(
    'serves a codestral model with the first-ranked %s key over the %s key',
    async (firstProviderId, secondProviderId, expectedUrl) => {
      setOrganizationAuth();
      storeKeys({ providerId: firstProviderId }, { providerId: secondProviderId });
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
    storeKeys({ providerId: 'mistral' });
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(200);
    const [, init] = mockedFetch.mock.calls[0];
    expect(init).toBeDefined();
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer mistral-key');
    await flushAfter();
    const [stats] = mockedLogMicrodollarUsage.mock.calls[0];
    expect(stats.cost_mUsd).toBe(0);
    expect(stats.market_cost).toBe(390);
  });

  it.each([
    ['organization', 'org-123'],
    ['user', undefined],
  ] as const)(
    'fails with 503 instead of using Kilo credits when the %s BYOK key is unreadable',
    async (_owner, organizationId) => {
      if (organizationId) setOrganizationAuth();
      else setUserAuth(false);
      storeKeys({ providerId: 'mistral', unreadable: true });

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest() as never);

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('30');
      expect(await response.json()).toMatchObject({
        error_type: ProxyErrorType.temporarily_unavailable,
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    }
  );

  describe('the Kilo-credits fallback setting', () => {
    const owners = [
      {
        label: 'a personal request',
        auth: (fallback: boolean, balance = 1000) => setUserAuth(fallback, balance),
        hint: 'Falling back to Kilo credits is off; you can turn it on',
      },
      {
        label: 'an organization request',
        auth: (fallback: boolean, balance = 1000) =>
          setOrganizationAuth({
            balance,
            settings: { byok_kilo_credits_fallback: fallback } satisfies OrganizationSettings,
          }),
        hint: 'Falling back to Kilo credits is off for this organization',
      },
    ];

    async function fim() {
      const { handleFimCompletionsRequest } = await import('./fim-completions');
      return await handleFimCompletionsRequest(makeRequest() as never);
    }

    function usedKiloMistralKey() {
      const [url, init] = mockedFetch.mock.calls[0];
      expect(url).toBe('https://api.mistral.ai/v1/fim/completions');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer system-mistral-key');
    }

    describe.each(owners)('for $label', ({ auth, hint }) => {
      describe('with falling back off', () => {
        it.each([
          ['a disabled mistral key', [{ providerId: 'mistral', isEnabled: false }]],
          ['a disabled codestral key', [{ providerId: 'codestral', isEnabled: false }]],
          [
            'every key disabled',
            [
              { providerId: 'codestral', isEnabled: false },
              { providerId: 'mistral', isEnabled: false },
            ],
          ],
        ] as const)(
          'serves on Kilo’s key with %s, as an ordinary request',
          async (_label, keys) => {
            auth(false);
            storeKeys(...keys);
            mockedFetch.mockResolvedValue(makeUpstreamResponse());

            const response = await fim();

            expect(response.status).toBe(200);
            usedKiloMistralKey();
            await flushAfter();
            expect(mockedLogMicrodollarUsage.mock.calls[0][1].user_byok).toBe(false);
          }
        );

        it('applies the balance check to a request with only disabled keys', async () => {
          auth(false, 0);
          storeKeys({ providerId: 'mistral', isEnabled: false });

          expect((await fim()).status).toBe(402);
          expect(mockedFetch).not.toHaveBeenCalled();
        });

        it('answers an unreadable key as unreadable even next to a disabled one', async () => {
          auth(false);
          storeKeys(
            { providerId: 'codestral', isEnabled: false },
            { providerId: 'mistral', unreadable: true }
          );

          const response = await fim();

          expect(response.status).toBe(503);
          const body = await response.json();
          expect(body.message).toContain('Your BYOK API key could not be accessed');
          expect(body.message).not.toContain('codestral');
          expect(body.message).toContain(hint);
          expect(mockedFetch).not.toHaveBeenCalled();
        });

        it('names the transient key when an unreadable key and an unusable one fail together', async () => {
          auth(false);
          storeKeys(
            { providerId: 'codestral', throws: true },
            { providerId: 'mistral', unreadable: true }
          );

          const response = await fim();

          expect(response.status).toBe(503);
          const body = await response.json();
          expect(body.message).toContain('The BYOK key for mistral could not be decrypted.');
          expect(body.message).toContain(hint);
          expect(mockedFetch).not.toHaveBeenCalled();
        });

        it('answers an unreadable key as temporarily unavailable, naming the setting', async () => {
          auth(false);
          storeKeys({ providerId: 'mistral', unreadable: true });

          const response = await fim();

          expect(response.status).toBe(503);
          expect(response.headers.get('Retry-After')).toBe('30');
          const body = await response.json();
          expect(body).toMatchObject({ error_type: ProxyErrorType.temporarily_unavailable });
          expect(body.message).toContain(hint);
          expect(mockedFetch).not.toHaveBeenCalled();
        });

        it('lets an unexpected key failure surface instead of using Kilo credits', async () => {
          auth(false);
          storeKeys({ providerId: 'mistral', throws: true });

          await expect(fim()).rejects.toThrow('no encryption envelope');
          expect(mockedFetch).not.toHaveBeenCalled();
        });

        it('serves with the next key when a disabled key ranks first', async () => {
          auth(false);
          storeKeys({ providerId: 'codestral', isEnabled: false }, { providerId: 'mistral' });
          mockedFetch.mockResolvedValue(makeUpstreamResponse());

          const response = await fim();

          expect(response.status).toBe(200);
          const [url, init] = mockedFetch.mock.calls[0];
          expect(url).toBe('https://api.mistral.ai/v1/fim/completions');
          expect(new Headers(init?.headers).get('authorization')).toBe('Bearer mistral-key');
        });

        it('serves with the next key when a key ranked first is unreadable', async () => {
          auth(false);
          storeKeys({ providerId: 'codestral', unreadable: true }, { providerId: 'mistral' });
          mockedFetch.mockResolvedValue(makeUpstreamResponse());

          expect((await fim()).status).toBe(200);
          expect(new Headers(mockedFetch.mock.calls[0][1]?.headers).get('authorization')).toBe(
            'Bearer mistral-key'
          );
        });

        it('is unaffected without a mistral or codestral key', async () => {
          auth(false);
          storeKeys({ providerId: 'openai', isEnabled: false });
          mockedFetch.mockResolvedValue(makeUpstreamResponse());

          expect((await fim()).status).toBe(200);
          usedKiloMistralKey();
        });
      });

      describe('with falling back on', () => {
        it.each([
          ['a disabled key', { providerId: 'mistral', isEnabled: false }],
          ['an unreadable key', { providerId: 'mistral', unreadable: true }],
          ['an unusable key', { providerId: 'mistral', throws: true }],
        ] as const)('serves on Kilo’s key with %s, billed to Kilo', async (_label, key) => {
          auth(true);
          storeKeys(key);
          mockedFetch.mockResolvedValue(makeUpstreamResponse());

          const response = await fim();

          expect(response.status).toBe(200);
          usedKiloMistralKey();
          await flushAfter();
          const [stats, context] = mockedLogMicrodollarUsage.mock.calls[0];
          expect(stats.cost_mUsd).toBe(390);
          expect(context.user_byok).toBe(false);
        });

        it('still applies the balance check', async () => {
          auth(true, 0);
          storeKeys({ providerId: 'mistral', isEnabled: false });

          const response = await fim();

          expect(response.status).toBe(402);
          expect(mockedFetch).not.toHaveBeenCalled();
        });

        it('serves with the owner’s key when one still serves', async () => {
          auth(true);
          storeKeys({ providerId: 'codestral', isEnabled: false }, { providerId: 'mistral' });
          mockedFetch.mockResolvedValue(makeUpstreamResponse());

          expect((await fim()).status).toBe(200);
          const [, init] = mockedFetch.mock.calls[0];
          expect(new Headers(init?.headers).get('authorization')).toBe('Bearer mistral-key');
          await flushAfter();
          expect(mockedLogMicrodollarUsage.mock.calls[0][1].user_byok).toBe(true);
        });
      });
    });

    it('refuses an organization request with an unreadable key when the setting was never changed', async () => {
      setOrganizationAuth({ settings: {} });
      storeKeys({ providerId: 'mistral', unreadable: true });

      expect((await fim()).status).toBe(503);
      expect(mockedFetch).not.toHaveBeenCalled();
    });
  });

  it('reports unknown body fields the schema strips', async () => {
    setOrganizationAuth({ settings: { data_collection: 'deny' } satisfies OrganizationSettings });
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(
      new Request('http://localhost:3000/api/fim/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
        body: JSON.stringify({
          model: 'mistralai/codestral-2508',
          prompt: 'const value =',
          max_tokens: 100,
          temperature: 0.2,
          custom_field: 1,
        }),
      }) as never
    );

    expect(response.status).toBe(200);
    expect(reportCompatHack).toHaveBeenCalledTimes(1);
    expect(reportCompatHack).toHaveBeenCalledWith('fim-unknown-fields-stripped', {
      model: 'mistralai/codestral-2508',
      strippedCount: 2,
      knownFields: ['temperature'],
    });
  });

  it('does not report a request with only supported fields', async () => {
    setOrganizationAuth({ settings: { data_collection: 'deny' } satisfies OrganizationSettings });
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    await handleFimCompletionsRequest(makeRequest() as never);

    expect(reportCompatHack).not.toHaveBeenCalled();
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
    storeKeys({ providerId: 'mistral' });
    mockedFetch.mockResolvedValue(makeUpstreamResponse());

    const { handleFimCompletionsRequest } = await import('./fim-completions');
    const response = await handleFimCompletionsRequest(makeRequest() as never);

    expect(response.status).toBe(200);
    const [, init] = mockedFetch.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer mistral-key');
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

  describe('response id', () => {
    const upstreamChunk = (fields: object) => ({
      id: 'cmpl-upstream',
      model: 'codestral-2508',
      created: 1,
      ...fields,
    });
    const sseChunk = (fields: object, event?: string) =>
      `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(upstreamChunk(fields))}\n\n`;
    const usage = { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 };

    beforeEach(() => {
      setOrganizationAuth();
      jest.replaceProperty(process, 'env', {
        ...process.env,
        MISTRAL_API_KEY: 'system-mistral-key',
        ...upstreamIdArchiveEnv(),
      });
      fakeR2.objects.clear();
      jest.spyOn(fakeR2, 'send');
    });

    async function fim(upstream: Response, stream = false, headers: Record<string, string> = {}) {
      mockedFetch.mockResolvedValue(upstream);
      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(
        makeRequest(undefined, stream, headers) as never
      );
      const text = await response.text();
      await flushAfter();
      return { response, text };
    }

    function recordedUsageId() {
      expect(mockedLogMicrodollarUsage).toHaveBeenCalledTimes(1);
      return mockedLogMicrodollarUsage.mock.calls[0][1].usageId;
    }

    it('archives the x-vercel-id of the request next to the upstream id', async () => {
      await fim(makeUpstreamResponse(), false, { 'x-vercel-id': 'fra1::sfo1::fim-request-id' });

      expect(archivedUpstreamIdRecord(fakeR2, recordedUsageId() ?? '')?.kilo).toEqual({
        upstream_id: 'fim-test',
        vercel_request_id: 'fra1::sfo1::fim-request-id',
      });
    });

    it('answers a JSON body with the usage id the row records and archives the upstream id', async () => {
      const { response, text } = await fim(makeUpstreamResponse());

      const usageId = recordedUsageId();
      expect(usageId).toMatch(USAGE_ID_PATTERN);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(JSON.parse(text)).toMatchObject({ id: usageId, model: 'codestral-2508' });
      expect(fakeR2.send).toHaveBeenCalledTimes(1);
      expect(fakeR2.send).toHaveBeenCalledWith(expect.any(PutObjectCommand));
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toEqual({
        schema_version: 1,
        usage_id: usageId,
        created_at: expect.any(String),
        kilo: { upstream_id: 'fim-test' },
      });
    });

    it('answers every event of a stream with the usage id and passes the rest through', async () => {
      const { response, text } = await fim(
        new Response(
          ': keep-alive\n\n' +
            sseChunk({ choices: [{ index: 0, text: ' compl', finish_reason: null }] }, 'chunk') +
            sseChunk({ choices: [{ index: 0, text: 'etion', finish_reason: 'stop' }] }) +
            sseChunk({ choices: [], usage }) +
            'data: not json\n\n' +
            'data: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        ),
        true
      );

      const usageId = recordedUsageId();
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(text).toBe(
        ': KILO PROCESSING\n\n' +
          sseChunk(
            { id: usageId, choices: [{ index: 0, text: ' compl', finish_reason: null }] },
            'chunk'
          ) +
          sseChunk({ id: usageId, choices: [{ index: 0, text: 'etion', finish_reason: 'stop' }] }) +
          sseChunk({ id: usageId, choices: [], usage }) +
          'data: not json\n\n' +
          'data: [DONE]\n\n'
      );
      expect(text).not.toContain('cmpl-upstream');
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toMatchObject({
        kilo: { upstream_id: 'cmpl-upstream' },
      });
      expect(mockedLogMicrodollarUsage.mock.calls[0][0]).toMatchObject({
        messageId: 'cmpl-upstream',
        responseContent: ' completion',
        inputTokens: 1_000,
      });
    });

    it('rewrites a stream whose events are split across chunks without waiting for the end', async () => {
      const event = sseChunk({ choices: [{ index: 0, text: 'a', finish_reason: null }] });
      const encoder = new TextEncoder();
      let finish: () => void = () => {};
      const upstream = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(event.slice(0, 20)));
            controller.enqueue(encoder.encode(event.slice(20)));
            finish = () => controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
      mockedFetch.mockResolvedValue(upstream);

      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest(undefined, true) as never);
      const reader = response.body?.getReader();
      const first = await reader?.read();

      expect(
        JSON.parse(new TextDecoder().decode(first?.value).slice('data: '.length))
      ).toMatchObject({
        choices: [{ text: 'a' }],
      });
      expect(first?.done).toBe(false);
      finish();
      await reader?.cancel();
    });

    it('archives the id accounting read when the client leaves after a keep-alive, before any event', async () => {
      let upstreamStream: ReadableStreamDefaultController<Uint8Array> | undefined;
      const encoder = new TextEncoder();
      mockedFetch.mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({ start: controller => (upstreamStream = controller) }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        )
      );
      const { handleFimCompletionsRequest } = await import('./fim-completions');
      const response = await handleFimCompletionsRequest(makeRequest(undefined, true) as never);
      const reader = response.body?.getReader();

      upstreamStream?.enqueue(encoder.encode(': keep-alive\n\n'));
      const keepAlive = await reader?.read();
      expect(new TextDecoder().decode(keepAlive?.value)).toBe(': KILO PROCESSING\n\n');
      await reader?.cancel();

      upstreamStream?.enqueue(
        encoder.encode(
          sseChunk({ choices: [{ index: 0, text: ' completion', finish_reason: 'stop' }] }) +
            sseChunk({ choices: [], usage }) +
            'data: [DONE]\n\n'
        )
      );
      upstreamStream?.close();
      await flushAfter();

      const usageId = recordedUsageId();
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toEqual({
        schema_version: 1,
        usage_id: usageId,
        created_at: expect.any(String),
        kilo: { upstream_id: 'cmpl-upstream' },
      });
    });

    it('archives the header id accounting recovered for a body that is not JSON', async () => {
      const { response, text } = await fim(
        new Response('<html>not json</html>', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-generation-id': 'cmpl-from-header' },
        })
      );

      expect(response.status).toBe(200);
      expect(text).toBe('<html>not json</html>');
      expect(archivedUpstreamIdRecord(fakeR2, recordedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: 'cmpl-from-header' },
      });
    });

    it('answers normally when the archive upload fails', async () => {
      jest.spyOn(fakeR2, 'send').mockRejectedValue(new Error('R2 is down'));

      const { response, text } = await fim(makeUpstreamResponse());

      expect(response.status).toBe(200);
      expect(JSON.parse(text).id).toBe(recordedUsageId());
      expect(fakeR2.send).toHaveBeenCalledTimes(1);
      expect(fakeR2.objects.size).toBe(0);
    });

    it('passes a body that is not valid JSON through unchanged', async () => {
      const { response, text } = await fim(
        new Response('<html>not json</html>', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

      expect(response.status).toBe(200);
      expect(text).toBe('<html>not json</html>');
      expect(fakeR2.send).not.toHaveBeenCalled();
    });

    it('gives a JSON body without an id none and archives nothing', async () => {
      const { text } = await fim(
        Response.json({ model: 'codestral-2508', usage, choices: [{ text: ' completion' }] })
      );

      expect(JSON.parse(text)).not.toHaveProperty('id');
      expect(fakeR2.send).not.toHaveBeenCalled();
    });

    it('answers an upstream error with the usage id and archives its id', async () => {
      const { response, text } = await fim(
        Response.json(
          { id: 'cmpl-failed', error: { message: 'Upstream request failed' } },
          { status: 429 }
        )
      );

      const usageId = recordedUsageId();
      expect(response.status).toBe(429);
      expect(usageId).toMatch(USAGE_ID_PATTERN);
      expect(JSON.parse(text)).toEqual({
        id: usageId,
        error: { message: 'Upstream request failed' },
      });
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toMatchObject({
        kilo: { upstream_id: 'cmpl-failed' },
      });
    });

    it('answers an upstream error stream with the usage id and archives its id', async () => {
      const { response, text } = await fim(
        new Response(sseChunk({ error: { message: 'Upstream request failed' } }), {
          status: 429,
          headers: { 'content-type': 'text/event-stream' },
        }),
        true
      );

      const usageId = recordedUsageId();
      expect(response.status).toBe(429);
      expect(text).toBe(sseChunk({ id: usageId, error: { message: 'Upstream request failed' } }));
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toMatchObject({
        kilo: { upstream_id: 'cmpl-upstream' },
      });
    });

    it('passes an upstream error body without an id through', async () => {
      const { response, text } = await fim(
        Response.json({ error: { message: 'Upstream request failed' } }, { status: 429 })
      );

      expect(response.status).toBe(429);
      expect(JSON.parse(text)).toEqual({ error: { message: 'Upstream request failed' } });
      expect(fakeR2.send).not.toHaveBeenCalled();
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
