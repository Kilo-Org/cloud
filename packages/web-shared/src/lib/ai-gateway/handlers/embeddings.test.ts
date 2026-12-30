// @jest-needs-db
import { describe, it, expect, beforeEach, afterEach, afterAll } from '@jest/globals';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { after, NextRequest, NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import type {
  OrganizationPlan,
  OrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { resolveOrganizationMemberModelDecision } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { getEmbeddingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { withOpenRouterTrainingPolicy } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/training-policy';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { NonChatKiloCreditsFallbackRefused } from '@kilocode/web-shared/lib/ai-gateway/providers/non-chat-routes';
import {
  createUserOpenRouterProvider,
  OPENROUTER,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import {
  createUserVercelAiGatewayProvider,
  VERCEL_AI_GATEWAY,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import {
  getCachedVercelInferenceProviderIdsForModel,
  getCachedVercelModelEndpointsForModelWithSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getKiloEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import { countAndStoreEmbeddingUsage } from '@kilocode/web-shared/lib/ai-gateway/usage-accounting';
import {
  emitApiMetricsForResponse,
  emitGatewayApiMetrics,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import { decide, type DecideResponse } from '@kilocode/web-shared/lib/bouncer/client';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { captureException } from '@sentry/nextjs';
import {
  gatewayRateLimitKey,
  isGatewayAccountRateLimited,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-account-rate-limit';
import { isFreeModelRateLimited } from '@kilocode/web-shared/lib/ai-gateway/free-model-rate-limit';
import {
  logMicrodollarUsageAndReportToBouncer,
  prepareTokenData,
  processTokenData,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import { EMPTY_CUSTOM_PRICING_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import type { MicrodollarUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type * as UsageAccounting from '@kilocode/web-shared/lib/ai-gateway/usage-accounting';
import { UPSTREAM_DURATION_BUDGET_MS } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import type { FakeR2ClientModule } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';
import {
  archivedUpstreamIdRecord,
  runAfterCallbacks,
  upstreamIdArchiveEnv,
  USAGE_ID_PATTERN,
} from '@kilocode/web-shared/tests/helpers/upstream-id-archive.helper';

const actualUsageAccounting = jest.requireActual<typeof UsageAccounting>(
  '@kilocode/web-shared/lib/ai-gateway/usage-accounting'
);

jest.mock('@kilocode/web-shared/lib/r2/create-client', () =>
  jest
    .requireActual<{
      createFakeR2ClientModule: () => FakeR2ClientModule;
    }>('@kilocode/web-shared/tests/helpers/fake-r2.helper')
    .createFakeR2ClientModule()
);
jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: jest.fn(),
}));
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/bouncer/client') as Record<string, unknown>),
  decide: jest.fn(),
  releaseDecideLease: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage');
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    resolveOrganizationMemberModelDecision: jest.fn(),
  })
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/get-provider', () => ({
  getEmbeddingProvider: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  mapModelIdToVercel: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getCachedVercelInferenceProviderIdsForModel: jest.fn(),
  getCachedVercelModelEndpointsForModelWithSource: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models', () => ({
  getKiloEmbeddingModelCatalogFromDatabase: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/usage-accounting', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/usage-accounting'),
  countAndStoreEmbeddingUsage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/processUsage', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/processUsage'),
  logMicrodollarUsageAndReportToBouncer: jest.fn(),
  prepareTokenData: jest.fn(),
  processTokenData: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server', () => ({
  emitApiMetricsForResponse: jest.fn(),
  emitGatewayApiMetrics: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/gateway-account-rate-limit', () => ({
  gatewayRateLimitKey: jest.fn(),
  isGatewayAccountRateLimited: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/free-model-rate-limit', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/free-model-rate-limit'
  ),
  isFreeModelRateLimited: jest.fn(),
}));

const { fakeR2 } = jest.requireMock<FakeR2ClientModule>(
  '@kilocode/web-shared/lib/r2/create-client'
);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetBalanceAndOrgSettings = jest.mocked(getBalanceAndOrgSettings);
const mockedResolveModelDecision = jest.mocked(resolveOrganizationMemberModelDecision);
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/training-policy', () => ({
  withOpenRouterTrainingPolicy: jest.fn(),
}));
const mockedGetEmbeddingProvider = jest.mocked(getEmbeddingProvider);
const mockedMapModelIdToVercel = jest.mocked(mapModelIdToVercel);
const mockedGetVercelInferenceProviders = jest.mocked(getCachedVercelInferenceProviderIdsForModel);
const mockedGetVercelModelEndpoints = jest.mocked(getCachedVercelModelEndpointsForModelWithSource);
const mockedGetKiloEmbeddingModelCatalogFromDatabase = jest.mocked(
  getKiloEmbeddingModelCatalogFromDatabase
);
const mockedFetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
const originalFetch = globalThis.fetch;
const model = 'openai/text-embedding-3-small';
const user = {
  id: 'user-123',
  google_user_email: 'test@example.com',
  microdollars_used: 0,
  byok_kilo_credits_fallback: false,
} as User;
const allowedModelDecision = {
  policy: {
    requireModelInCurrentSnapshot: false,
    organizationModelDenyList: [],
    memberGrant: { mode: 'unrestricted' },
    policyRevision: 1,
    customLlmGrantee: { organizationId: 'org-1', groupIds: [] },
  },
  decision: { allowed: true },
} satisfies Awaited<ReturnType<typeof resolveOrganizationMemberModelDecision>>;

function makeRequest(fields: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost:3000/api/gateway/embeddings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1', ...headers },
    body: JSON.stringify({ model, input: 'hello world', ...fields }),
  });
}

function setUserAuth(
  settings?: OrganizationSettings,
  plan: OrganizationPlan | undefined = settings ? 'enterprise' : undefined
) {
  mockedGetUserFromAuth.mockResolvedValue({
    user,
    authFailedResponse: null,
    organizationId: settings ? 'org-123' : undefined,
  });
  mockedGetBalanceAndOrgSettings.mockResolvedValue({
    balance: 1000,
    settings,
    plan,
  });
}

function getUpstreamBody(): Record<string, unknown> {
  expect(mockedFetch).toHaveBeenCalledTimes(1);
  const [, init] = mockedFetch.mock.calls[0];
  expect(typeof init?.body).toBe('string');
  return JSON.parse(init?.body as string);
}

const fixedDimensionModels = [
  {
    label: 'default Mistral model',
    model: 'mistralai/mistral-embed-2312',
    nativeDimensions: 1024,
    customDimensions: 256,
  },
  {
    label: 'Codestral alias',
    model: 'codestral-embed-2505',
    nativeDimensions: 1536,
    customDimensions: 1024,
  },
  {
    label: 'canonical Codestral model',
    model: 'mistralai/codestral-embed-2505',
    nativeDimensions: 1536,
    customDimensions: 1024,
  },
] as const;

describe('POST /api/gateway/embeddings provider privacy', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest
      .mocked(withOpenRouterTrainingPolicy)
      .mockImplementation(async (_provider, _model, preferences) => preferences);
    globalThis.fetch = mockedFetch;
    setUserAuth();
    mockedResolveModelDecision.mockResolvedValue(allowedModelDecision);
    mockedGetEmbeddingProvider.mockResolvedValue({
      provider: OPENROUTER,
      userByok: null,
      isFree: false,
    });
    mockedMapModelIdToVercel.mockResolvedValue(model);
    mockedGetVercelInferenceProviders.mockResolvedValue(null);
    mockedGetVercelModelEndpoints.mockResolvedValue({ endpoints: null, coldDefault: true });
    mockedGetKiloEmbeddingModelCatalogFromDatabase.mockResolvedValue(null);
    jest
      .mocked(countAndStoreEmbeddingUsage)
      .mockImplementation(actualUsageAccounting.countAndStoreEmbeddingUsage);
    jest.mocked(getCustomPricingConfig).mockResolvedValue(EMPTY_CUSTOM_PRICING_CONFIG);
    mockedFetch.mockResolvedValue(
      new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it.each(fixedDimensionModels)(
    'rejects a non-native dimensions value for the $label before proxying',
    async ({ model: embeddingModel, customDimensions }) => {
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({ model: embeddingModel, dimensions: customDimensions })
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: {
          param: 'dimensions',
          message: expect.stringContaining('fixed'),
        },
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    }
  );

  it.each(fixedDimensionModels)(
    'strips native dimensions and legacy fields for the $label',
    async ({ model: embeddingModel, nativeDimensions }) => {
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({
          model: embeddingModel,
          dimensions: nativeDimensions,
          output_dtype: 'int8',
          output_dimension: 256,
          user: 'legacy-user-hash',
        })
      );

      expect(response.status).toBe(200);
      const upstreamBody = getUpstreamBody();
      expect(upstreamBody).toMatchObject({ model: embeddingModel, input: 'hello world' });
      expect(upstreamBody).not.toHaveProperty('dimensions');
      expect(upstreamBody).not.toHaveProperty('output_dtype');
      expect(upstreamBody).not.toHaveProperty('output_dimension');
      expect(upstreamBody).not.toHaveProperty('user');
    }
  );

  it('passes dimensions for an unknown model without discovering catalog metadata', async () => {
    const unknownModel = 'vendor/new-embedding-model';
    const requestedDimensions = 768;
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      makeRequest({ model: unknownModel, dimensions: requestedDimensions })
    );

    expect(response.status).toBe(200);
    expect(getUpstreamBody()).toMatchObject({
      model: unknownModel,
      input: 'hello world',
      dimensions: requestedDimensions,
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]?.[0]).toBe(`${OPENROUTER.apiUrl}/embeddings`);
    expect(mockedGetKiloEmbeddingModelCatalogFromDatabase).not.toHaveBeenCalled();
  });

  it('reports the requested model and the billed cost, as chat does', async () => {
    mockedFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          object: 'list',
          data: [{ object: 'embedding', index: 0, embedding: [0.5, -0.25] }],
          model: 'openai/text-embedding-3-small-20240125',
          provider: 'OpenAI',
          usage: {
            prompt_tokens: 12,
            total_tokens: 12,
            cost: 0.000004,
            is_byok: false,
            market_cost: 0.000004,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.5, -0.25] }],
      model,
      provider: 'OpenAI',
      usage: { prompt_tokens: 12, total_tokens: 12, cost: 0.000004, is_byok: false },
    });
  });

  it('reports no cost for a free model', async () => {
    mockedGetEmbeddingProvider.mockResolvedValue({
      provider: OPENROUTER,
      userByok: null,
      isFree: true,
    });
    mockedFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [],
          model: 'upstream/embedding-20240125',
          usage: { prompt_tokens: 12, cost: 0.000004, is_byok: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest());

    await expect(response.json()).resolves.toMatchObject({
      model,
      usage: { cost: 0, is_byok: false },
    });
  });

  it('passes an upstream error body through untouched', async () => {
    mockedFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'bad input' }, model: 'upstream/model' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      })
    );
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest());

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      error: { message: 'bad input' },
      model: 'upstream/model',
    });
  });

  it('rate limits the account before reading the body or authenticating', async () => {
    jest.mocked(gatewayRateLimitKey).mockResolvedValue('account-key');
    jest.mocked(isGatewayAccountRateLimited).mockResolvedValue(true);
    const request = makeRequest();

    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(request);

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: 'Rate limit exceeded',
      error_type: ProxyErrorType.rate_limit_exceeded,
      message: 'Too many requests. Please try again later.',
    });
    expect(gatewayRateLimitKey).toHaveBeenCalledWith(request.headers, '127.0.0.1');
    expect(isGatewayAccountRateLimited).toHaveBeenCalledWith(request, 'account-key');
    expect(request.bodyUsed).toBe(false);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  describe('free-model rate limit', () => {
    const freeModel = 'acme/embedding-free:free';

    function setAnonymousAuth() {
      mockedGetUserFromAuth.mockResolvedValue({
        user: null,
        authFailedResponse: new Response('unauthorized', { status: 401 }),
        organizationId: undefined,
      } as unknown as Awaited<ReturnType<typeof getUserFromAuth>>);
    }

    it('limits anonymous callers of a free model per IP', async () => {
      setAnonymousAuth();
      jest.mocked(isFreeModelRateLimited).mockResolvedValue(true);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest({ model: freeModel }));

      expect(response.status).toBe(429);
      expect(response.headers.get('x-should-retry')).toBe('false');
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'PROMOTION_MODEL_LIMIT_REACHED' },
        error_type: ProxyErrorType.rate_limit_exceeded,
      });
      expect(isFreeModelRateLimited).toHaveBeenCalledWith(expect.anything(), {
        kind: 'ip',
        ipAddress: '127.0.0.1',
      });
      expect(mockedGetEmbeddingProvider).not.toHaveBeenCalled();
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('limits signed-in callers of a free model per account', async () => {
      jest.mocked(isFreeModelRateLimited).mockResolvedValue(true);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest({ model: freeModel }));

      expect(response.status).toBe(429);
      const body = await response.json();
      expect(body).toMatchObject({ error_type: ProxyErrorType.rate_limit_exceeded });
      expect(JSON.stringify(body)).not.toContain('PROMOTION_MODEL_LIMIT_REACHED');
      expect(isFreeModelRateLimited).toHaveBeenCalledWith(expect.anything(), {
        kind: 'account',
        kiloUserId: 'user-123',
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('serves an anonymous free-model caller under the limit', async () => {
      setAnonymousAuth();
      jest.mocked(isFreeModelRateLimited).mockResolvedValue(false);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest({ model: freeModel }));

      expect(response.status).toBe(200);
      expect(isFreeModelRateLimited).toHaveBeenCalledTimes(1);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    it('does not count paid models', async () => {
      jest.mocked(isFreeModelRateLimited).mockResolvedValue(true);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(isFreeModelRateLimited).not.toHaveBeenCalled();
    });
  });

  describe('readable upstream errors', () => {
    it('explains an OpenRouter refusal for lack of an allowed provider', async () => {
      mockedFetch.mockResolvedValue(
        Response.json(
          {
            error: {
              message: 'No allowed providers are available for the selected model.',
              code: 404,
              metadata: { available_providers: ['openai'], requested_providers: ['azure'] },
            },
          },
          { status: 404 }
        )
      );

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: 'No eligible provider can serve the selected model.',
        error_type: ProxyErrorType.provider_not_allowed,
      });
      expect(countAndStoreEmbeddingUsage).toHaveBeenCalledTimes(1);
    });

    it('marks an upstream context-length error', async () => {
      const upstreamBody = {
        error: {
          message:
            "This model's maximum context length is 8192 tokens, however you requested 9000 tokens.",
        },
      };
      mockedFetch.mockResolvedValue(Response.json(upstreamBody, { status: 400 }));

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        ...upstreamBody,
        error_type: ProxyErrorType.context_length_exceeded,
      });
    });

    it('explains a rejected BYOK key', async () => {
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: VERCEL_AI_GATEWAY,
        userByok: [{ providerId: 'openai', decryptedAPIKey: 'test-byok-key' }],
        isFree: false,
      });
      mockedFetch.mockResolvedValue(
        Response.json({ error: { message: 'Incorrect API key provided' } }, { status: 401 })
      );

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(422);
      await expect(response.json()).resolves.toMatchObject({
        error_type: ProxyErrorType.byok_error,
        message: expect.stringContaining('Provider message: Incorrect API key provided'),
      });
    });

    it('hides a platform 403 key-limit refusal behind 503 and releases the upstream body', async () => {
      const upstreamResponse = Response.json(
        {
          error: {
            message:
              'Key limit exceeded (daily limit). Manage it using https://openrouter.ai/workspaces/default/keys/synthetic-key-hash $250.02 of $250.00 used. Limit: Per-API key limit.',
            code: 403,
          },
        },
        { status: 403 }
      );
      mockedFetch.mockResolvedValue(upstreamResponse);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(503);
      expect(upstreamResponse.bodyUsed).toBe(true);
      const body = await response.json();
      expect(body).toEqual({
        error: 'Service Unavailable',
        error_type: ProxyErrorType.temporarily_unavailable,
        message: 'The service is temporarily unavailable. Please try again later.',
      });
      expect(JSON.stringify(body)).not.toContain('synthetic-key-hash');
    });
  });

  describe('the Kilo-credits fallback setting', () => {
    const refusal: NonChatKiloCreditsFallbackRefused = {
      kind: 'byok-kilo-credits-fallback-refused',
      reasons: [{ route: 'byok-key', provider_id: 'openrouter', reason: 'unusable-credential' }],
    };

    function providerOptions() {
      return mockedGetEmbeddingProvider.mock.calls[0]?.[3];
    }

    it.each([
      {
        label: 'the organization turned it on',
        settings: { byok_kilo_credits_fallback: true },
        expected: true,
      },
      {
        label: 'the organization turned it off',
        settings: { byok_kilo_credits_fallback: false },
        expected: false,
      },
      {
        label: 'the organization never changed it',
        settings: { data_collection: 'allow' },
        expected: false,
      },
    ] as const)('is read from the organization when $label', async ({ settings, expected }) => {
      setUserAuth(settings);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      await handleEmbeddingsRequest(makeRequest());

      expect(providerOptions()).toMatchObject({ kiloCreditsFallback: expected });
    });

    it.each([true, false])('is read from the user for a personal request: %s', async value => {
      mockedGetUserFromAuth.mockResolvedValue({
        user: { ...user, byok_kilo_credits_fallback: value },
        authFailedResponse: null,
        organizationId: undefined,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      await handleEmbeddingsRequest(makeRequest());

      expect(providerOptions()).toMatchObject({ kiloCreditsFallback: value });
    });

    it('refuses an organization request readably when off, before any upstream call', async () => {
      setUserAuth({});
      mockedGetEmbeddingProvider.mockResolvedValue(refusal);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body).toMatchObject({ error_type: ProxyErrorType.byok_error });
      expect(body.message).toContain(
        'The BYOK key for openrouter could not authenticate with its provider.'
      );
      expect(body.message).toContain('Falling back to Kilo credits is off for this organization');
      expect(body.message).toContain('/organizations/org-123/byok');
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(countAndStoreEmbeddingUsage).not.toHaveBeenCalled();
    });

    it('refuses a personal request readably when off', async () => {
      mockedGetEmbeddingProvider.mockResolvedValue(refusal);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.message).toContain('Falling back to Kilo credits is off; you can turn it on');
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('answers an unreadable key as temporarily unavailable, naming the setting', async () => {
      mockedGetEmbeddingProvider.mockResolvedValue({ kind: 'unreadable' });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('30');
      const body = await response.json();
      expect(body).toMatchObject({ error_type: ProxyErrorType.temporarily_unavailable });
      expect(body.message).toContain('Falling back to Kilo credits is off');
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('serves on Kilo’s route when the provider falls back', async () => {
      setUserAuth({ byok_kilo_credits_fallback: true });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: OPENROUTER,
        userByok: null,
        isFree: false,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
  });

  it('never forwards a custom LLM id to an embeddings upstream', async () => {
    await insertCustomLlmForTest('acme/embedding-custom-model');
    try {
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({ model: 'acme/embedding-custom-model' })
      );

      expect(response.status).toBe(404);
      expect(mockedFetch).not.toHaveBeenCalled();
    } finally {
      await deleteCustomLlmForTest('acme/embedding-custom-model');
    }
  });

  it('never forwards a custom LLM id for anonymous callers', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response('unauthorized', { status: 401 }),
      organizationId: undefined,
    } as unknown as Awaited<ReturnType<typeof getUserFromAuth>>);
    await insertCustomLlmForTest('stealth/embedding-custom-model');
    try {
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({ model: 'stealth/embedding-custom-model' })
      );

      expect(response.status).toBe(404);
      expect(mockedFetch).not.toHaveBeenCalled();
    } finally {
      await deleteCustomLlmForTest('stealth/embedding-custom-model');
    }
  });

  it('returns the authorization response for a refused account', async () => {
    const authFailedResponse = NextResponse.json(
      { success: false as const, error: 'Access denied (R1)' },
      { status: 403 }
    );
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse,
      authorizationRefused: true,
      organizationId: undefined,
    });

    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      makeRequest({ model: 'acme/embedding-free:free' })
    );

    expect(response).toBe(authFailedResponse);
    expect(response.status).toBe(403);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('enforces a mixed-model restriction even when both caller and organization allow collection', async () => {
    setUserAuth({ data_collection: 'allow' });
    jest
      .mocked(withOpenRouterTrainingPolicy)
      .mockImplementationOnce(async (_provider, _model, preferences) => ({
        ...preferences,
        data_collection: 'deny',
      }));
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      makeRequest({ provider: { data_collection: 'allow', zdr: true, sort: 'latency' } })
    );
    expect(response.status).toBe(200);
    expect(withOpenRouterTrainingPolicy).toHaveBeenCalledWith(
      'openrouter',
      model,
      expect.objectContaining({ data_collection: 'allow' }),
      { data_collection: 'allow', zdr: true }
    );
    expect(getUpstreamBody().provider).toEqual({
      data_collection: 'deny',
      zdr: true,
      sort: 'latency',
    });
  });

  it('gives the training policy the preferences of a personal request', async () => {
    const provider: OpenRouterProviderConfig = { data_collection: 'deny', ignore: ['openai'] };
    jest
      .mocked(withOpenRouterTrainingPolicy)
      .mockResolvedValueOnce({ ignore: ['openai', 'provisional'] });
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest({ provider }));
    expect(response.status).toBe(200);
    expect(withOpenRouterTrainingPolicy).toHaveBeenCalledWith(
      'openrouter',
      model,
      undefined,
      provider
    );
    expect(getUpstreamBody().provider).toEqual({
      data_collection: 'deny',
      ignore: ['openai', 'provisional'],
    });
  });

  it('forwards personal request privacy with other provider fields', async () => {
    const provider = { data_collection: 'deny', zdr: true, only: ['openai'], sort: 'latency' };
    const upstreamResponse = new Response(JSON.stringify({ object: 'list', data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const cloneSpy = jest.spyOn(upstreamResponse, 'clone');
    if (!upstreamResponse.body) throw new Error('expected a response body');
    const getReaderSpy = jest.spyOn(upstreamResponse.body, 'getReader');
    mockedFetch.mockResolvedValue(upstreamResponse);
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest({ provider }));

    expect(response.status).toBe(200);
    expect(getUpstreamBody().provider).toEqual(provider);
    // The accounting reads the upstream body once, for the ledger and the response.
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(getReaderSpy).toHaveBeenCalledTimes(1);
    expect(countAndStoreEmbeddingUsage).toHaveBeenCalledTimes(1);
    expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[0]).toBe(upstreamResponse);
    expect(emitApiMetricsForResponse).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 200 }),
      expect.any(Promise),
      expect.any(Number)
    );
    expect(emitGatewayApiMetrics).not.toHaveBeenCalled();
    expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1]).toMatchObject({
      is_free: false,
      user_byok: false,
    });
    expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[3]).toBe(OPENROUTER);
  });

  it('emits gateway metrics before accounting a platform-funded upstream error', async () => {
    mockedFetch.mockResolvedValue(
      Response.json({ error: 'Upstream request failed' }, { status: 402 })
    );

    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest());

    expect(response.status).toBe(503);
    expect(countAndStoreEmbeddingUsage).not.toHaveBeenCalled();
    expect(emitApiMetricsForResponse).not.toHaveBeenCalled();
    expect(emitGatewayApiMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 402, completeRequestMs: expect.any(Number) })
    );
  });

  it.each([
    {
      name: 'a response',
      upstreamStatus: 200,
      metricsParams: () => jest.mocked(emitApiMetricsForResponse).mock.calls[0]?.[0],
    },
    {
      name: 'an upstream error',
      upstreamStatus: 402,
      metricsParams: () => jest.mocked(emitGatewayApiMetrics).mock.calls[0]?.[0],
    },
  ])('reports the mode in the gateway metrics of $name, as chat does', async testCase => {
    mockedFetch.mockResolvedValue(Response.json({ data: [] }, { status: testCase.upstreamStatus }));
    const request = new NextRequest('http://localhost:3000/api/gateway/embeddings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': '127.0.0.1',
        'x-kilocode-mode': 'code',
      },
      body: JSON.stringify({ model, input: 'hello world' }),
    });

    const { handleEmbeddingsRequest } = await import('./embeddings');
    await handleEmbeddingsRequest(request);

    expect(testCase.metricsParams()).toMatchObject({ mode: 'code' });
  });

  it('records the time to the upstream response headers on the usage context', async () => {
    const { handleEmbeddingsRequest } = await import('./embeddings');
    await handleEmbeddingsRequest(makeRequest());

    expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1].ttfb_ms).toEqual(
      expect.any(Number)
    );
  });

  it.each([undefined, { only: ['openai'] }])(
    'does not add privacy when none is set: %j',
    async provider => {
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest({ provider }));

      expect(response.status).toBe(200);
      expect(getUpstreamBody().provider).toEqual(provider);
    }
  );

  it.each([
    { organization: 'allow', request: 'deny' },
    { organization: 'deny', request: 'allow' },
  ] as const)(
    'denies collection for organization=$organization and request=$request',
    async ({ organization, request }) => {
      setUserAuth({ data_collection: organization, provider_allow_list: ['openai'] });
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({ provider: { data_collection: request, only: ['azure'] } })
      );

      expect(response.status).toBe(200);
      expect(getUpstreamBody().provider).toEqual({ only: ['azure'], data_collection: 'deny' });
    }
  );

  it('routes member provider grants beyond the organization provider list', async () => {
    setUserAuth({ data_collection: 'allow', provider_allow_list: ['openai'] });
    mockedResolveModelDecision.mockResolvedValue({
      ...allowedModelDecision,
      decision: { allowed: true, eligibleProviderRoutes: new Set(['azure', 'virtual']) },
    });
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest());

    expect(response.status).toBe(200);
    expect(getUpstreamBody().provider).toEqual({ only: ['azure'], data_collection: 'allow' });
  });

  it('limits organization BYOK keys to the allowed providers', async () => {
    setUserAuth({ data_collection: 'allow', provider_allow_list: ['openai'] });
    const eligibleProviderRoutes = new Set(['openai']);
    mockedResolveModelDecision.mockResolvedValue({
      ...allowedModelDecision,
      decision: { allowed: true, eligibleProviderRoutes },
    });
    const { handleEmbeddingsRequest } = await import('./embeddings');
    await handleEmbeddingsRequest(makeRequest());

    expect(mockedGetEmbeddingProvider).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.any(String),
      {
        allowedProviders: eligibleProviderRoutes,
        openRouterDisabled: false,
        kiloCreditsFallback: false,
      }
    );
  });

  it('preserves request zdr through group provider overrides', async () => {
    setUserAuth({ data_collection: 'allow', provider_allow_list: ['openai', 'azure'] });
    mockedResolveModelDecision.mockResolvedValue({
      ...allowedModelDecision,
      decision: { allowed: true, eligibleProviderRoutes: new Set(['openai']) },
    });
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      makeRequest({ provider: { zdr: false, only: ['openai', 'azure'] } })
    );

    expect(response.status).toBe(200);
    expect(getUpstreamBody().provider).toEqual({
      only: ['openai'],
      data_collection: 'allow',
      zdr: false,
    });
  });

  it('forwards the request provider lists alongside the organization data collection policy', async () => {
    setUserAuth({ data_collection: 'deny', provider_allow_list: ['openai', 'azure'] });
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      makeRequest({
        provider: {
          only: ['openai', 'azure'],
          ignore: ['azure'],
          order: ['openai', 'azure'],
        },
      })
    );

    expect(response.status).toBe(200);
    expect(getUpstreamBody().provider).toEqual({
      only: ['openai'],
      ignore: ['azure'],
      order: ['openai', 'azure'],
      data_collection: 'deny',
    });
  });

  it('rejects a request whose providers the group routes exclude', async () => {
    setUserAuth({ data_collection: 'allow', provider_allow_list: ['openai'] });
    mockedResolveModelDecision.mockResolvedValue({
      ...allowedModelDecision,
      decision: { allowed: true, eligibleProviderRoutes: new Set(['openai']) },
    });
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      makeRequest({ provider: { only: ['azure'], zdr: true } })
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error_type: ProxyErrorType.model_not_allowed,
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('refuses an oversized body before proxying it', async () => {
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      makeRequest({}, { 'content-length': String(1024 * 1024 * 1024) })
    );

    expect(response.status).toBe(413);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['an object', { text: 'hello' }],
    ['a number', 7],
    ['too many items', Array.from({ length: 2049 }, () => 'a')],
  ])('refuses %s as the input before proxying it', async (_name, input) => {
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest({ input }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { param: 'input' } });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it.each(['null', '7', '"text"', '[]'])('refuses the non-object JSON body %s', async body => {
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      new NextRequest('http://localhost:3000/api/gateway/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
        body,
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_type: ProxyErrorType.invalid_request });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('answers malformed JSON without reporting the body to Sentry', async () => {
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(
      new NextRequest('http://localhost:3000/api/gateway/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
        body: '{"model": "secret-prompt',
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Malformed JSON',
      error_type: ProxyErrorType.invalid_request,
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it.each([
    { data_collection: 'invalid' },
    { zdr: 'true' },
    { only: [['openai']] },
    { ignore: 'azure' },
    { order: [1] },
  ])('rejects malformed provider preferences before proxying: %j', async provider => {
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest({ provider }));

    expect(response.status).toBe(400);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it.each([
    { privacy: undefined, settings: undefined, translated: {} },
    {
      privacy: { data_collection: 'allow', zdr: false },
      settings: { data_collection: 'deny' },
      translated: { zeroDataRetention: false, disallowPromptTraining: true },
    },
    {
      privacy: { data_collection: 'deny', zdr: true },
      settings: undefined,
      translated: { zeroDataRetention: true, disallowPromptTraining: true },
    },
  ] as const)('translates privacy into Vercel BYOK gateway options: %j', async testCase => {
    setUserAuth(testCase.settings);
    mockedGetEmbeddingProvider.mockResolvedValue({
      provider: VERCEL_AI_GATEWAY,
      userByok: [{ providerId: 'openai', decryptedAPIKey: 'test-byok-key' }],
      isFree: false,
    });
    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest({ provider: testCase.privacy }));

    expect(response.status).toBe(200);
    expect(getUpstreamBody().providerOptions).toEqual({
      gateway: {
        only: ['openai'],
        byok: { openai: [{ apiKey: 'test-byok-key' }] },
        ...testCase.translated,
      },
    });
    expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1]).toMatchObject({
      is_free: false,
      user_byok: true,
    });
  });

  describe('organization gateway settings', () => {
    const vercelByok = {
      provider: VERCEL_AI_GATEWAY,
      userByok: [{ providerId: 'openai' as const, decryptedAPIKey: 'test-byok-key' }],
      isFree: false,
    };

    it('rejects a request when the enterprise organization disables OpenRouter without a feature flag', async () => {
      setUserAuth({ disable_openrouter: true });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error:
          'This request would be routed through OpenRouter, which your organization has disabled.',
        error_type: ProxyErrorType.provider_not_allowed,
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('ignores the settings of an organization that is not on the enterprise plan', async () => {
      setUserAuth({ disable_openrouter: true, data_region: 'eu' }, 'teams');

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(mockedGetEmbeddingProvider).toHaveBeenCalledWith(model, expect.anything(), 'org-123', {
        allowedProviders: undefined,
        openRouterDisabled: false,
        kiloCreditsFallback: false,
      });
      expect(getUpstreamBody().providerOptions).toBeUndefined();
      expect(
        jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1].inference_region
      ).toBeNull();
    });

    it.each([
      { label: 'OpenRouter is disabled', settings: { disable_openrouter: true } },
      { label: 'an inference region is set', settings: { data_region: 'eu' } },
    ] as const)(
      'tells the provider that OpenRouter is disabled when $label',
      async ({ settings }) => {
        setUserAuth(settings);

        const { handleEmbeddingsRequest } = await import('./embeddings');
        await handleEmbeddingsRequest(makeRequest());

        expect(mockedGetEmbeddingProvider).toHaveBeenCalledWith(
          model,
          expect.anything(),
          'org-123',
          { allowedProviders: undefined, openRouterDisabled: true, kiloCreditsFallback: false }
        );
      }
    );

    it('rejects an OpenRouter-routed request when an inference region is set', async () => {
      setUserAuth({ data_region: 'eu' });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: expect.stringContaining('region'),
        error_type: ProxyErrorType.provider_not_allowed,
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('rejects an embedding model with no endpoint in the inference region', async () => {
      setUserAuth({ data_region: 'eu' });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: VERCEL_AI_GATEWAY,
        userByok: null,
        isFree: false,
      });
      mockedMapModelIdToVercel.mockResolvedValue('openai/vercel-embedding-model');
      mockedGetVercelModelEndpoints.mockResolvedValue({
        endpoints: [
          {
            providerId: 'openai',
            hasNoTraining: true,
            hasZdr: true,
            regions: new Set(['us'] as const),
          },
        ],
        coldDefault: false,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error:
          'Your organization requires inference in the European Union region, which this request cannot use.',
        error_type: ProxyErrorType.provider_not_allowed,
      });
      expect(mockedGetVercelModelEndpoints).toHaveBeenCalledWith(
        'openai/vercel-embedding-model',
        'embedding'
      );
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('serves an embedding model with an endpoint in the inference region', async () => {
      setUserAuth({ data_region: 'eu' });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: VERCEL_AI_GATEWAY,
        userByok: null,
        isFree: false,
      });
      mockedMapModelIdToVercel.mockResolvedValue('openai/vercel-embedding-model');
      mockedGetVercelModelEndpoints.mockResolvedValue({
        endpoints: [
          {
            providerId: 'openai',
            hasNoTraining: true,
            hasZdr: true,
            regions: new Set(['eu'] as const),
          },
        ],
        coldDefault: false,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(getUpstreamBody().providerOptions).toEqual({
        gateway: { inferenceRegion: { scope: 'zone', geoRegion: 'eu' } },
      });
    });

    it('serves Kilo’s Vercel route with the mapped model, pinned to the inference region', async () => {
      setUserAuth({ data_region: 'eu' });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: VERCEL_AI_GATEWAY,
        userByok: null,
        isFree: false,
      });
      mockedMapModelIdToVercel.mockResolvedValue('openai/vercel-embedding-model');

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(mockedFetch.mock.calls[0]?.[0]).toBe(`${VERCEL_AI_GATEWAY.apiUrl}/embeddings`);
      const upstreamBody = getUpstreamBody();
      expect(upstreamBody.model).toBe('openai/vercel-embedding-model');
      expect(upstreamBody).not.toHaveProperty('provider');
      expect(upstreamBody.providerOptions).toEqual({
        gateway: { inferenceRegion: { scope: 'zone', geoRegion: 'eu' } },
      });
      expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1]).toMatchObject({
        inference_region: 'eu',
        user_byok: false,
      });
    });

    it('serves Kilo’s Vercel route when only OpenRouter is disabled, without a region', async () => {
      setUserAuth({ disable_openrouter: true });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: VERCEL_AI_GATEWAY,
        userByok: null,
        isFree: false,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(getUpstreamBody().providerOptions).toEqual({ gateway: {} });
      expect(
        jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1].inference_region
      ).toBeNull();
    });

    it('translates the organization provider allow-list for Kilo’s Vercel route', async () => {
      setUserAuth({ data_region: 'eu', data_collection: 'deny', provider_allow_list: ['openai'] });
      mockedResolveModelDecision.mockResolvedValue({
        ...allowedModelDecision,
        decision: { allowed: true, eligibleProviderRoutes: new Set(['openai']) },
      });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: VERCEL_AI_GATEWAY,
        userByok: null,
        isFree: false,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(getUpstreamBody().providerOptions).toEqual({
        gateway: {
          only: ['openai'],
          disallowPromptTraining: true,
          inferenceRegion: { scope: 'zone', geoRegion: 'eu' },
        },
      });
    });

    it('serves provider-key BYOK requests when OpenRouter is disabled, without a region', async () => {
      setUserAuth({ disable_openrouter: true, data_region: 'eu' });
      mockedGetEmbeddingProvider.mockResolvedValue(vercelByok);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(getUpstreamBody().providerOptions).toEqual({
        gateway: {
          only: ['openai'],
          byok: { openai: [{ apiKey: 'test-byok-key' }] },
        },
      });
      expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1]).toMatchObject({
        inference_region: null,
        user_byok: true,
      });
    });

    it('accepts the owner’s OpenRouter key when OpenRouter is disabled', async () => {
      setUserAuth({ disable_openrouter: true });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: createUserOpenRouterProvider('sk-owner-openrouter'),
        userByok: [{ providerId: 'openrouter', decryptedAPIKey: 'sk-owner-openrouter' }],
        isFree: false,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(mockedFetch.mock.calls[0]?.[0]).toBe(`${OPENROUTER.apiUrl}/embeddings`);
      const headers = mockedFetch.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.get('Authorization')).toBe('Bearer sk-owner-openrouter');
      expect(getUpstreamBody().providerOptions).toBeUndefined();
      expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1]).toMatchObject({
        inference_region: null,
        user_byok: true,
      });
    });

    it('accepts the owner’s OpenRouter key under an inference region, unpinned', async () => {
      setUserAuth({ data_region: 'eu' });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: createUserOpenRouterProvider('sk-owner-openrouter'),
        userByok: [{ providerId: 'openrouter', decryptedAPIKey: 'sk-owner-openrouter' }],
        isFree: false,
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(getUpstreamBody().providerOptions).toBeUndefined();
      expect(
        jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1].inference_region
      ).toBeNull();
    });

    it('sends the owner’s Vercel AI Gateway key without byok or a region', async () => {
      setUserAuth({ disable_openrouter: true, data_region: 'eu', data_collection: 'deny' });
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: createUserVercelAiGatewayProvider('vck-owner'),
        userByok: [{ providerId: 'vercel-ai-gateway', decryptedAPIKey: 'vck-owner' }],
        isFree: false,
      });
      mockedMapModelIdToVercel.mockResolvedValue('openai/vercel-embedding-model');

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(mockedFetch.mock.calls[0]?.[0]).toBe(`${VERCEL_AI_GATEWAY.apiUrl}/embeddings`);
      const headers = mockedFetch.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.get('Authorization')).toBe('Bearer vck-owner');
      const upstreamBody = getUpstreamBody();
      expect(upstreamBody.model).toBe('openai/vercel-embedding-model');
      expect(upstreamBody.providerOptions).toEqual({
        gateway: { disallowPromptTraining: true },
      });
      expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1]).toMatchObject({
        inference_region: null,
        user_byok: true,
      });
    });

    it('keeps the caller’s provider routing on a personal Vercel AI Gateway key', async () => {
      setUserAuth();
      mockedGetEmbeddingProvider.mockResolvedValue({
        provider: createUserVercelAiGatewayProvider('vck-owner'),
        userByok: [{ providerId: 'vercel-ai-gateway', decryptedAPIKey: 'vck-owner' }],
        isFree: false,
      });
      mockedMapModelIdToVercel.mockResolvedValue('openai/vercel-embedding-model');

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({ provider: { only: ['azure'], order: ['azure'] } })
      );

      expect(response.status).toBe(200);
      expect(getUpstreamBody().providerOptions).toEqual({
        gateway: { only: ['azure'], order: ['azure'] },
      });
    });

    describe('provider settings that leave no Vercel provider', () => {
      const kiloVercel = { provider: VERCEL_AI_GATEWAY, userByok: null, isFree: false };
      const ownerVercelKey = {
        provider: createUserVercelAiGatewayProvider('vck-owner'),
        userByok: [{ providerId: 'vercel-ai-gateway' as const, decryptedAPIKey: 'vck-owner' }],
        isFree: false,
      };

      beforeEach(() => {
        setUserAuth({ disable_openrouter: true });
        mockedGetVercelInferenceProviders.mockResolvedValue(['azure', 'openai']);
      });

      it.each([
        {
          label: 'an ignore list of every provider',
          route: kiloVercel,
          ignore: ['openai', 'azure'],
        },
        { label: 'an allow-list without a match', route: kiloVercel, only: ['mistral'] },
        {
          label: 'an ignore list of every provider on the owner’s Vercel key',
          route: ownerVercelKey,
          ignore: ['openai', 'azure'],
        },
        {
          label: 'an allow-list without a match on the owner’s Vercel key',
          route: ownerVercelKey,
          only: ['mistral'],
          ignore: ['azure'],
        },
      ])('rejects $label without calling the provider', async ({ route, only, ignore }) => {
        mockedGetEmbeddingProvider.mockResolvedValue(route);

        const { handleEmbeddingsRequest } = await import('./embeddings');
        const response = await handleEmbeddingsRequest(makeRequest({ provider: { only, ignore } }));

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toMatchObject({
          error:
            'No eligible provider can serve the selected model. Select another model, update your provider routing settings, or ask an organization admin to enable provider: azure, openai.',
          error_type: ProxyErrorType.provider_not_allowed,
        });
        expect(mockedFetch).not.toHaveBeenCalled();
        expect(jest.mocked(decide)).not.toHaveBeenCalled();
        expect(countAndStoreEmbeddingUsage).not.toHaveBeenCalled();
        expect(logMicrodollarUsageAndReportToBouncer).not.toHaveBeenCalled();
      });

      it('keeps the last provider key when the ignore list names every provider', async () => {
        mockedGetEmbeddingProvider.mockResolvedValue(vercelByok);

        const { handleEmbeddingsRequest } = await import('./embeddings');
        const response = await handleEmbeddingsRequest(
          makeRequest({ provider: { ignore: ['openai', 'azure'] } })
        );

        expect(response.status).toBe(200);
        expect(getUpstreamBody().providerOptions).toEqual({
          gateway: { only: ['openai'], byok: { openai: [{ apiKey: 'test-byok-key' }] } },
        });
      });
    });
  });

  describe('caller fallback model fields', () => {
    it.each([
      { label: 'OpenRouter', route: { provider: OPENROUTER, userByok: null, isFree: false } },
      {
        label: 'Kilo’s Vercel AI Gateway',
        route: { provider: VERCEL_AI_GATEWAY, userByok: null, isFree: false },
      },
    ])('strips models and fallbacks on the $label route', async ({ route }) => {
      mockedGetEmbeddingProvider.mockResolvedValue(route);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({
          models: ['openai/text-embedding-3-large'],
          fallbacks: ['anthropic/claude-3'],
          encoding_format: 'float',
        })
      );

      expect(response.status).toBe(200);
      const upstreamBody = getUpstreamBody();
      expect(upstreamBody).toMatchObject({
        model,
        input: 'hello world',
        encoding_format: 'float',
      });
      expect(upstreamBody).not.toHaveProperty('models');
      expect(upstreamBody).not.toHaveProperty('fallbacks');
    });
  });

  describe('embedding request extensions', () => {
    it.each([
      {
        label: 'OpenRouter',
        route: { provider: OPENROUTER, userByok: null, isFree: false },
        hasGatewayOptions: false,
      },
      {
        label: 'Kilo’s Vercel AI Gateway',
        route: { provider: VERCEL_AI_GATEWAY, userByok: null, isFree: false },
        hasGatewayOptions: true,
      },
    ])(
      'forwards session_id, trace and new request fields on $label',
      async ({ route, hasGatewayOptions }) => {
        mockedGetEmbeddingProvider.mockResolvedValue(route);

        const { handleEmbeddingsRequest } = await import('./embeddings');
        const fields = {
          session_id: 'session-1',
          trace: { trace_id: 'trace-1', metadata: { tags: ['search'] } },
          future_field: { enabled: false },
          encoding_format: 'float',
          dimensions: 512,
          input_type: 'search_query',
        };
        const response = await handleEmbeddingsRequest(
          makeRequest({ ...fields, usage: { include: false } })
        );

        expect(response.status).toBe(200);
        const upstreamBody = getUpstreamBody();
        expect(upstreamBody).toEqual({
          model,
          input: 'hello world',
          ...fields,
          safety_identifier: expect.any(String),
          ...(hasGatewayOptions ? { providerOptions: { gateway: expect.any(Object) } } : {}),
        });
      }
    );
  });

  describe('client providerOptions', () => {
    it.each([
      { label: 'OpenRouter', route: { provider: OPENROUTER, userByok: null, isFree: false } },
      {
        label: 'Kilo’s Vercel AI Gateway',
        route: { provider: VERCEL_AI_GATEWAY, userByok: null, isFree: false },
      },
    ])('rejects providerOptions on the $label route', async ({ route }) => {
      mockedGetEmbeddingProvider.mockResolvedValue(route);

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({ providerOptions: { gateway: { only: ['openai'], byok: {} } } })
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: 'The providerOptions field is not supported. Use provider instead.',
        error_type: ProxyErrorType.unsupported_field,
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    });
  });

  describe('ledger and response cost', () => {
    it('delivers and bills an embedding whose usage follows 32 MiB of data', async () => {
      const size = 32 * 1024 * 1024;
      const body = JSON.stringify({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: 'A'.repeat(size) }],
        model: 'upstream/model',
        usage: { prompt_tokens: 12, cost: 0.000004, is_byok: false },
      });
      mockedFetch.mockResolvedValue(
        new Response(body, {
          headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
        })
      );
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      expect(response.status).toBe(200);
      const reported = await response.json();
      expect(reported.data[0].embedding.length).toBe(size);
      expect(reported.usage.cost).toBe(0.000004);
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      const [billed] = jest.mocked(logMicrodollarUsageAndReportToBouncer).mock.calls[0] ?? [];
      expect(billed).toMatchObject({ inputTokens: 12, cost_mUsd: 4, hasError: false });
    }, 20_000);

    const vercelByok = {
      provider: VERCEL_AI_GATEWAY,
      userByok: [{ providerId: 'openai' as const, decryptedAPIKey: 'test-byok-key' }],
      isFree: false,
    };

    it('bills a paid embedding without inline cost through generation accounting', async () => {
      mockedFetch.mockResolvedValue(
        Response.json({
          object: 'list',
          data: [],
          model: 'upstream/model',
          usage: { prompt_tokens: 12 },
        })
      );
      jest.mocked(prepareTokenData).mockImplementationOnce(async stats => ({
        ...stats!,
        cost_mUsd: 25_000,
        market_cost: 25_000,
      }));

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      const reported = (await response.json()) as { usage: { cost: number } };
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;

      expect(prepareTokenData).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokens: 12, cost_mUsd: 0, hasError: false }),
        expect.anything(),
        expect.anything()
      );
      expect(processTokenData).not.toHaveBeenCalled();
      expect(logMicrodollarUsageAndReportToBouncer).toHaveBeenCalledTimes(1);
      const [billed] = jest.mocked(logMicrodollarUsageAndReportToBouncer).mock.calls[0] ?? [];
      expect(reported.usage.cost).toBe(0.025);
      expect(billed?.cost_mUsd).toBe(25_000);
    });

    it.each([
      {
        name: 'a paid OpenRouter embedding',
        upstream: { usage: { prompt_tokens: 12, cost: 0.000004, is_byok: false } },
        cost: 0.000004,
      },
      {
        name: 'a BYOK-served OpenRouter embedding',
        upstream: {
          usage: {
            prompt_tokens: 3000,
            cost: 0.0000225,
            is_byok: true,
            cost_details: { upstream_inference_cost: 0.00045 },
          },
        },
        cost: 0.00045,
      },
      {
        name: 'a Vercel BYOK embedding',
        provider: vercelByok,
        upstream: {
          usage: { prompt_tokens: 3000 },
          providerMetadata: { gateway: { cost: '0', marketCost: '0.00045' } },
        },
        cost: 0,
      },
      {
        name: 'a free model',
        provider: { provider: OPENROUTER, userByok: null, isFree: true },
        upstream: { usage: { prompt_tokens: 12, cost: 0.000004, is_byok: false } },
        cost: 0,
      },
      {
        name: 'a body with snake_case Vercel metadata',
        upstream: {
          usage: { prompt_tokens: 12 },
          provider_metadata: { gateway: { cost: '0.000006', marketCost: '0.000006' } },
        },
        cost: 0.000006,
      },
    ])('bills what the response reports for $name', async testCase => {
      if (testCase.provider) mockedGetEmbeddingProvider.mockResolvedValue(testCase.provider);
      mockedFetch.mockResolvedValue(
        Response.json({ object: 'list', data: [], model: 'upstream/model', ...testCase.upstream })
      );

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      const reported = (await response.json()) as { usage: { cost: number } };
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;

      expect(logMicrodollarUsageAndReportToBouncer).toHaveBeenCalledTimes(1);
      const [billed] = jest.mocked(logMicrodollarUsageAndReportToBouncer).mock.calls[0] ?? [];
      expect(reported.usage.cost).toBe(testCase.cost);
      expect(billed?.cost_mUsd).toBe(Math.round(testCase.cost * 1_000_000));
    });
  });

  describe('response id', () => {
    const upstreamBody = {
      id: 'gen-embedding-upstream',
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.5, -0.25] }],
      model: 'openai/text-embedding-3-small-20240125',
      usage: { prompt_tokens: 12, total_tokens: 12, cost: 0.000004, is_byok: false },
    };

    beforeEach(() => {
      jest.replaceProperty(process, 'env', { ...process.env, ...upstreamIdArchiveEnv() });
      fakeR2.objects.clear();
      jest.spyOn(fakeR2, 'send');
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    async function runEmbeddings(body: unknown = upstreamBody) {
      mockedFetch.mockResolvedValue(Response.json(body));
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      const json = await response.json();
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      await runAfterCallbacks(jest.mocked(after).mock.calls);
      return { response, json };
    }

    function recordedUsageId() {
      expect(logMicrodollarUsageAndReportToBouncer).toHaveBeenCalledTimes(1);
      return jest.mocked(logMicrodollarUsageAndReportToBouncer).mock.calls[0]?.[1].usageId;
    }

    it('answers with the usage id the ledger row records and archives the upstream id', async () => {
      const { json } = await runEmbeddings();

      const usageId = recordedUsageId();
      expect(usageId).toMatch(USAGE_ID_PATTERN);
      expect(json).toEqual({ ...upstreamBody, id: usageId, model, usage: expect.anything() });
      expect(fakeR2.send).toHaveBeenCalledTimes(1);
      expect(fakeR2.send).toHaveBeenCalledWith(expect.any(PutObjectCommand));
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toEqual({
        schema_version: 1,
        usage_id: usageId,
        created_at: expect.any(String),
        kilo: { upstream_id: upstreamBody.id },
      });
    });

    it('archives the x-vercel-id of the request next to the upstream id', async () => {
      mockedFetch.mockResolvedValue(Response.json(upstreamBody));
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(
        makeRequest({}, { 'x-vercel-id': 'fra1::sfo1::embeddings-request-id' })
      );
      await response.json();
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      await runAfterCallbacks(jest.mocked(after).mock.calls);

      expect(archivedUpstreamIdRecord(fakeR2, recordedUsageId() ?? '')?.kilo).toEqual({
        upstream_id: upstreamBody.id,
        vercel_request_id: 'fra1::sfo1::embeddings-request-id',
      });
    });

    it('archives the header id of a body that has none', async () => {
      const { id: _id, ...bodyWithoutId } = upstreamBody;
      mockedFetch.mockResolvedValue(
        Response.json(bodyWithoutId, { headers: { 'x-generation-id': 'gen-from-header' } })
      );
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      const json = await response.json();
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      await runAfterCallbacks(jest.mocked(after).mock.calls);

      expect(json).not.toHaveProperty('id');
      expect(response.headers.has('x-generation-id')).toBe(false);
      expect(archivedUpstreamIdRecord(fakeR2, recordedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-from-header' },
      });
    });

    it('archives the header id of a body that is not JSON', async () => {
      mockedFetch.mockResolvedValue(
        new Response('<html>not json</html>', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-generation-id': 'gen-from-header' },
        })
      );
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      const text = await response.text();
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      await runAfterCallbacks(jest.mocked(after).mock.calls);

      expect(text).toBe('<html>not json</html>');
      expect(response.headers.has('x-generation-id')).toBe(false);
      // An unpriceable body is billed through the generation lookup, keyed by the same usage id.
      expect(processTokenData).toHaveBeenCalledTimes(1);
      const usageId = jest.mocked(processTokenData).mock.calls[0]?.[1].usageId;
      expect(usageId).toMatch(USAGE_ID_PATTERN);
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-from-header' },
      });
    });

    it('archives the id accounting read when the response carries none the rewrite can see', async () => {
      jest.mocked(countAndStoreEmbeddingUsage).mockImplementation((...args) => ({
        ...actualUsageAccounting.countAndStoreEmbeddingUsage(...args),
        statsPromise: Promise.resolve({
          messageId: 'gen-from-accounting',
        } as MicrodollarUsageStats),
      }));
      const { id: _id, ...bodyWithoutId } = upstreamBody;
      const { json } = await runEmbeddings(bodyWithoutId);

      expect(json).not.toHaveProperty('id');
      expect(archivedUpstreamIdRecord(fakeR2, recordedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-from-accounting' },
      });
    });

    it('answers normally when the archive upload fails', async () => {
      jest.spyOn(fakeR2, 'send').mockRejectedValue(new Error('R2 is down'));

      const { response, json } = await runEmbeddings();

      expect(response.status).toBe(200);
      expect(json.id).toBe(recordedUsageId());
      expect(fakeR2.send).toHaveBeenCalledTimes(1);
      expect(fakeR2.objects.size).toBe(0);
    });

    it('gives a body without an id none and archives nothing', async () => {
      const { id: _id, ...bodyWithoutId } = upstreamBody;

      const { json } = await runEmbeddings(bodyWithoutId);

      expect(json).not.toHaveProperty('id');
      expect(fakeR2.send).not.toHaveBeenCalled();
    });

    it('answers an upstream error with the usage id and archives its id', async () => {
      mockedFetch.mockResolvedValue(
        Response.json({ id: 'gen-failed', error: { message: 'bad input' } }, { status: 422 })
      );
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      await runAfterCallbacks(jest.mocked(after).mock.calls);

      const usageId = recordedUsageId();
      expect(response.status).toBe(422);
      expect(usageId).toMatch(USAGE_ID_PATTERN);
      await expect(response.json()).resolves.toEqual({
        id: usageId,
        error: { message: 'bad input' },
      });
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-failed' },
      });
    });

    it('answers a readable context-length error with the usage id too', async () => {
      mockedFetch.mockResolvedValue(
        Response.json(
          {
            id: 'gen-overflow',
            error: { message: "This endpoint's maximum context length is 8192 tokens." },
          },
          { status: 400 }
        )
      );
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      await runAfterCallbacks(jest.mocked(after).mock.calls);

      const usageId = recordedUsageId();
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        id: usageId,
        error_type: ProxyErrorType.context_length_exceeded,
      });
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-overflow' },
      });
    });

    it('passes a non-JSON upstream error through unchanged', async () => {
      mockedFetch.mockResolvedValue(
        new Response('upstream exploded', {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        })
      );
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());
      await jest.mocked(countAndStoreEmbeddingUsage).mock.results[0]?.value.usagePromise;
      await runAfterCallbacks(jest.mocked(after).mock.calls);

      expect(response.status).toBe(502);
      await expect(response.text()).resolves.toBe('upstream exploded');
      expect(fakeR2.send).not.toHaveBeenCalled();
    });
  });

  it('starts organization model-policy resolution before the balance read completes', async () => {
    setUserAuth({ data_collection: 'allow' });
    let balanceReadCompleted = false;
    let decisionStartedBeforeBalanceRead = false;
    mockedGetBalanceAndOrgSettings.mockImplementation(async () => {
      await new Promise(resolve => setImmediate(resolve));
      balanceReadCompleted = true;
      return { balance: 1000, settings: { data_collection: 'allow' }, plan: 'enterprise' };
    });
    mockedResolveModelDecision.mockImplementation(async () => {
      decisionStartedBeforeBalanceRead = !balanceReadCompleted;
      return allowedModelDecision;
    });
    jest.mocked(decide).mockResolvedValue(null);

    const { handleEmbeddingsRequest } = await import('./embeddings');
    const response = await handleEmbeddingsRequest(makeRequest());

    expect(response.status).toBe(200);
    expect(decisionStartedBeforeBalanceRead).toBe(true);
    expect(mockedResolveModelDecision).toHaveBeenCalledTimes(1);
  });

  describe('bouncer wiring', () => {
    function verdict(fields: Partial<DecideResponse>): DecideResponse {
      return { enforced: false, flags: [], spendWatch: false, ...fields } as DecideResponse;
    }

    it('rejects an enforced verdict before the upstream call', async () => {
      jest.mocked(decide).mockResolvedValue(verdict({ enforced: true, code: 'restricted' }));

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(403);
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(decide).toHaveBeenCalledTimes(1);
    });

    it('shares the decide id with usage and does not attribute the billing fallback feature', async () => {
      jest.mocked(decide).mockResolvedValue(verdict({ spendWatch: true }));

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(200);
      expect(decide).toHaveBeenCalledTimes(1);
      const decided = jest.mocked(decide).mock.calls[0]?.[0];
      expect(decided).toMatchObject({ tier: 'paid', accountId: 'user:user-123', ip: '127.0.0.1' });
      expect(jest.mocked(countAndStoreEmbeddingUsage).mock.calls[0]?.[1].bouncer).toEqual({
        requestId: decided?.requestId,
        occurredAt: expect.any(Date),
        accountId: 'user:user-123',
        clientIp: '127.0.0.1',
        clientAttributed: false,
        requestedLogprobs: false,
        samples: null,
        promptSimHash: null,
        spendWatch: true,
      });
    });
  });

  describe('upstream fetch failures', () => {
    function requestWithSignal(signal: AbortSignal) {
      return new NextRequest('http://localhost:3000/api/gateway/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
        body: JSON.stringify({ model, input: 'hello world' }),
        signal,
      });
    }

    function expectFailureMetrics(statusCode: number) {
      expect(countAndStoreEmbeddingUsage).not.toHaveBeenCalled();
      expect(emitApiMetricsForResponse).not.toHaveBeenCalled();
      expect(emitGatewayApiMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode, completeRequestMs: expect.any(Number) })
      );
    }

    it('answers a network failure with a classified 503', async () => {
      mockedFetch.mockRejectedValue(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        })
      );

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(makeRequest());

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        error_type: ProxyErrorType.upstream_disconnect,
        message: 'The upstream provider closed the connection before sending a response.',
      });
      expect(captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          tags: expect.objectContaining({
            source: 'ai-gateway-upstream-fetch',
            failure_family: 'conn_reset',
          }),
        })
      );
      expectFailureMetrics(503);
    });

    it('uses the ten-minute upstream budget and answers a classified 503 on expiry', async () => {
      const { handleEmbeddingsRequest } = await import('./embeddings');
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
      const budgetTimer = new AbortController();
      const timeoutSpy = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation(ms =>
          ms === UPSTREAM_DURATION_BUDGET_MS ? budgetTimer.signal : originalTimeout(ms)
        );
      mockedFetch.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener('abort', () => reject(signal.reason));
            budgetTimer.abort();
          })
      );

      try {
        const response = await handleEmbeddingsRequest(makeRequest());

        expect(timeoutSpy).toHaveBeenCalledWith(1_600_000);
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({
          error_type: ProxyErrorType.upstream_disconnect,
          message:
            'The upstream provider did not send response headers before the gateway timeout.',
        });
        expectFailureMetrics(503);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it('answers 499 without reporting an upstream failure when the client leaves', async () => {
      const controller = new AbortController();
      mockedFetch.mockImplementation(async () => {
        controller.abort();
        throw new DOMException('This operation was aborted', 'AbortError');
      });

      const { handleEmbeddingsRequest } = await import('./embeddings');
      const response = await handleEmbeddingsRequest(requestWithSignal(controller.signal));

      expect(response.status).toBe(499);
      await expect(response.json()).resolves.toMatchObject({
        error_type: ProxyErrorType.client_disconnect,
      });
      expect(captureException).not.toHaveBeenCalled();
      expectFailureMetrics(499);
    });

    describe('client disconnect reported by Next.js', () => {
      class ResponseAborted extends Error {
        override readonly name = 'ResponseAborted';
      }

      it('answers 499 when the request signal aborts with ResponseAborted', async () => {
        const controller = new AbortController();
        mockedFetch.mockImplementation(
          (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              const signal = init?.signal;
              signal?.addEventListener('abort', () => reject(signal.reason));
              controller.abort(new ResponseAborted());
            })
        );

        const { handleEmbeddingsRequest } = await import('./embeddings');
        const response = await handleEmbeddingsRequest(requestWithSignal(controller.signal));

        expect(response.status).toBe(499);
        await expect(response.json()).resolves.toMatchObject({
          error_type: ProxyErrorType.client_disconnect,
        });
        expect(captureException).not.toHaveBeenCalled();
        expectFailureMetrics(499);
      });
    });
  });
});
