// @jest-needs-db
import { describe, it, expect, beforeEach, afterEach, afterAll } from '@jest/globals';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { after, NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { isAutoTopUpInFlight } from '@kilocode/web-shared/lib/autoTopUpInFlight';
import type { User } from '@kilocode/db/schema';
import {
  emitApiMetricsForResponse,
  emitGatewayApiMetrics,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import {
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import { INVALID_TOKEN_CODE } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { countAndStoreTranscriptionUsage } from '@kilocode/web-shared/lib/ai-gateway/usage-accounting';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { withOpenRouterTrainingPolicy } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/training-policy';
import { getStoredByokKeys } from '@kilocode/web-shared/lib/ai-gateway/byok';
import type { ByokKeyState } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { UPSTREAM_DURATION_BUDGET_MS } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import { resolveOrganizationMemberModelDecision } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { decide } from '@kilocode/web-shared/lib/bouncer/client';
import {
  gatewayRateLimitKey,
  isGatewayAccountRateLimited,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-account-rate-limit';
import { isFreeModelRateLimited } from '@kilocode/web-shared/lib/ai-gateway/free-model-rate-limit';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import { EMPTY_CUSTOM_PRICING_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';

import type { MicrodollarUsageStats } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { FakeR2ClientModule } from '@kilocode/web-shared/tests/helpers/fake-r2.helper';
import {
  archivedUpstreamIdRecord,
  runAfterCallbacks,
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
jest.mock('next/server', () => {
  return {
    ...(jest.requireActual('next/server') as Record<string, unknown>),
    after: jest.fn(),
  };
});

jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage');
jest.mock('@kilocode/web-shared/lib/autoTopUpInFlight');
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    resolveOrganizationMemberModelDecision: jest.fn(),
  })
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server', () => ({
  emitApiMetricsForResponse: jest.fn(),
  emitGatewayApiMetrics: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/bouncer/client') as Record<string, unknown>),
  decide: jest.fn(),
  releaseDecideLease: jest.fn(),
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
jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/ai-gateway/is-free-model') as Record<
    string,
    unknown
  >),
  isFreeModel: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/ai-gateway/byok'),
  getStoredByokKeys: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/usage-accounting', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/ai-gateway/usage-accounting');
  return {
    ...actual,
    countAndStoreTranscriptionUsage: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: jest.fn(),
}));

const { fakeR2 } = jest.requireMock<FakeR2ClientModule>(
  '@kilocode/web-shared/lib/r2/create-client'
);
const mockedCaptureException = jest.mocked(captureException);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetBalanceAndOrgSettings = jest.mocked(getBalanceAndOrgSettings);
const mockedIsFreeModel = jest.mocked(isFreeModel);
const mockedIsAutoTopUpInFlight = jest.mocked(isAutoTopUpInFlight);
const mockedEmitApiMetricsForResponse = jest.mocked(emitApiMetricsForResponse);
const mockedResolveModelDecision = jest.mocked(resolveOrganizationMemberModelDecision);
const mockedGetStoredByokKeys = jest.mocked(getStoredByokKeys);
const mockedDecide = jest.mocked(decide);
const mockedFetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
const originalFetch = globalThis.fetch;

function makeRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost:3000/api/gateway/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': '127.0.0.1',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function makeMultipartRequest(
  fields: Record<string, string>,
  file: { blob: Blob; filename: string } | null
) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  if (file) form.append('file', file.blob, file.filename);
  return new Request('http://localhost:3000/api/gateway/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'x-forwarded-for': '127.0.0.1' },
    body: form,
  });
}

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/training-policy', () => ({
  withOpenRouterTrainingPolicy: jest.fn(),
}));

function setUserAuth(byokKiloCreditsFallback = false) {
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
    balance: 1000,
    settings: undefined,
    plan: undefined,
  });
}

function setOrganizationMemberAuth(eligibleProviderRoutes: ReadonlySet<string>) {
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
    balance: 1000,
    settings: { data_collection: 'deny' } satisfies OrganizationSettings,
    plan: 'enterprise',
  });
  mockedResolveModelDecision.mockResolvedValue({
    policy: {} as never,
    decision: { allowed: true, eligibleProviderRoutes },
  });
}

/** Stores the owner's keys; a key decrypts to `sk-<providerId>`. */
function storeKeys(...keys: Pick<ByokKeyState, 'providerId' | 'isEnabled'>[]) {
  mockedGetStoredByokKeys.mockResolvedValue({
    keys: keys.map(key => ({ ...key, serveCatalogModels: false })),
    decrypt: async providerId => ({
      kind: 'decrypted',
      credential: { providerId, decryptedAPIKey: `sk-${providerId}` },
    }),
  });
}

function makeUpstreamResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'request-id': 'req-123' },
  });
}

async function transcribe(headers: Record<string, string> = {}) {
  const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
  return await handleAudioTranscriptionsRequest(
    makeRequest(
      {
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      },
      headers
    ) as never
  );
}

describe('POST /api/gateway/v1/audio/transcriptions', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest
      .mocked(withOpenRouterTrainingPolicy)
      .mockImplementation(async (_provider, _model, preferences) => preferences);
    jest.mocked(getCustomPricingConfig).mockResolvedValue(EMPTY_CUSTOM_PRICING_CONFIG);
    globalThis.fetch = mockedFetch;
    mockedIsFreeModel.mockResolvedValue(false);
    mockedIsAutoTopUpInFlight.mockResolvedValue(false);
    storeKeys();
    jest.mocked(countAndStoreTranscriptionUsage).mockReturnValue({
      // Metrics are mocked, so the parsed stats are only what the archive reads.
      statsPromise: Promise.resolve({ messageId: null } as MicrodollarUsageStats),
      usagePromise: Promise.resolve(null),
    });
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it('rate limits the account before reading the body or authenticating', async () => {
    jest.mocked(gatewayRateLimitKey).mockResolvedValue('account-key');
    jest.mocked(isGatewayAccountRateLimited).mockResolvedValue(true);
    const request = makeRequest({
      model: 'openai/whisper-1',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
    });

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(request as never);

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: 'Rate limit exceeded',
      error_type: ProxyErrorType.rate_limit_exceeded,
      message: 'Too many requests. Please try again later.',
    });
    expect(gatewayRateLimitKey).toHaveBeenCalledWith(request.headers, '127.0.0.1');
    expect(jest.mocked(isGatewayAccountRateLimited).mock.calls).toEqual([[request, 'account-key']]);
    expect(request.bodyUsed).toBe(false);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('limits signed-in callers of a free model per account before proxying', async () => {
    setUserAuth();
    mockedIsFreeModel.mockResolvedValue(true);
    jest.mocked(isFreeModelRateLimited).mockResolvedValue(true);

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'vendor/transcribe:free',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(429);
    expect(response.headers.get('x-should-retry')).toBe('false');
    await expect(response.json()).resolves.toMatchObject({
      error_type: ProxyErrorType.rate_limit_exceeded,
      message:
        'Free model usage limit reached. Please try again later, or switch to a paid model or your own API key.',
    });
    expect(isFreeModelRateLimited).toHaveBeenCalledWith(expect.anything(), {
      kind: 'account',
      kiloUserId: 'user-123',
    });
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('does not count paid transcription models against the free-model limit', async () => {
    setUserAuth();
    jest.mocked(isFreeModelRateLimited).mockResolvedValue(true);
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(200);
    expect(isFreeModelRateLimited).not.toHaveBeenCalled();
  });

  it('rejects a transcription when the organization disabled OpenRouter', async () => {
    setOrganizationMemberAuth(new Set(['openai']));
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 1000,
      settings: { disable_openrouter: true } satisfies OrganizationSettings,
      plan: 'enterprise',
    });
    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error:
        'This request would be routed through OpenRouter, which your organization has disabled.',
      error_type: ProxyErrorType.provider_not_allowed,
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('rejects a transcription when the organization set an inference region', async () => {
    setOrganizationMemberAuth(new Set(['openai']));
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 1000,
      settings: { data_region: 'eu' } satisfies OrganizationSettings,
      plan: 'enterprise',
    });
    const response = await transcribe();

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('region'),
      error_type: ProxyErrorType.provider_not_allowed,
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('ignores the gateway settings of an organization that is not on the enterprise plan', async () => {
    setOrganizationMemberAuth(new Set(['openai']));
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 1000,
      settings: { disable_openrouter: true, data_region: 'eu' } satisfies OrganizationSettings,
      plan: 'teams',
    });
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const response = await transcribe();

    expect(response.status).toBe(200);
    expect(mockedFetch.mock.calls[0]?.[0]).toBe(`${OPENROUTER.apiUrl}/audio/transcriptions`);
  });

  describe('owner OpenRouter key', () => {
    it('releases an upstream error body that a readable error replaces', async () => {
      setUserAuth();
      storeKeys({ providerId: 'openrouter', isEnabled: true });
      const chunk = new TextEncoder().encode('a'.repeat(64 * 1024));
      const cancel = jest.fn();
      mockedFetch.mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({ pull: controller => controller.enqueue(chunk), cancel }),
          { status: 401 }
        )
      );

      const response = await transcribe();

      expect(await response.json()).toMatchObject({ error_type: 'byok_error' });
      // The upstream stream ends once accounting has finished with its own copy as well.
      const accounted = jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[0];
      void accounted?.body?.cancel();
      await new Promise(resolve => setImmediate(resolve));
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('transcribes on the owner’s OpenRouter key', async () => {
      setUserAuth();
      storeKeys({ providerId: 'openrouter', isEnabled: true });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

      const response = await transcribe();

      expect(response.status).toBe(200);
      expect(mockedGetStoredByokKeys).toHaveBeenCalledWith(expect.anything(), {
        type: 'user',
        id: 'user-123',
      });
      expect(mockedFetch.mock.calls[0]?.[0]).toBe(`${OPENROUTER.apiUrl}/audio/transcriptions`);
      const headers = mockedFetch.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.get('Authorization')).toBe('Bearer sk-openrouter');
      expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1]).toMatchObject({
        user_byok: true,
      });
      expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[3]).toMatchObject({
        type: 'openrouter',
        apiKey: 'sk-openrouter',
      });
    });

    it('reads the organization’s keys for an organization member', async () => {
      setOrganizationMemberAuth(new Set(['openai']));
      storeKeys({ providerId: 'openrouter', isEnabled: true });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

      const response = await transcribe();

      expect(response.status).toBe(200);
      expect(mockedGetStoredByokKeys).toHaveBeenCalledWith(expect.anything(), {
        type: 'organization',
        id: 'org-123',
      });
      const headers = mockedFetch.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.get('Authorization')).toBe('Bearer sk-openrouter');
    });

    it('does not block a zero balance when the owner pays', async () => {
      setUserAuth();
      mockedGetBalanceAndOrgSettings.mockResolvedValue({
        balance: 0,
        settings: undefined,
        plan: undefined,
      });
      storeKeys({ providerId: 'openrouter', isEnabled: true });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

      const response = await transcribe();

      expect(response.status).toBe(200);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
      'still blocks a zero balance when the key is disabled (falling back %s)',
      async fallback => {
        setUserAuth(fallback);
        mockedGetBalanceAndOrgSettings.mockResolvedValue({
          balance: 0,
          settings: undefined,
          plan: undefined,
        });
        storeKeys({ providerId: 'openrouter', isEnabled: false });

        const response = await transcribe();

        expect(response.status).toBe(402);
        expect(mockedFetch).not.toHaveBeenCalled();
      }
    );

    it('is exempt when the organization disabled OpenRouter', async () => {
      setOrganizationMemberAuth(new Set(['openai']));
      mockedGetBalanceAndOrgSettings.mockResolvedValue({
        balance: 1000,
        settings: { disable_openrouter: true } satisfies OrganizationSettings,
        plan: 'enterprise',
      });
      storeKeys({ providerId: 'openrouter', isEnabled: true });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

      const response = await transcribe();

      expect(response.status).toBe(200);
      const headers = mockedFetch.mock.calls[0]?.[1]?.headers as Headers;
      expect(headers.get('Authorization')).toBe('Bearer sk-openrouter');
    });

    it('is exempt when the organization set an inference region', async () => {
      setOrganizationMemberAuth(new Set(['openai']));
      mockedGetBalanceAndOrgSettings.mockResolvedValue({
        balance: 1000,
        settings: { data_region: 'eu' } satisfies OrganizationSettings,
        plan: 'enterprise',
      });
      storeKeys({ providerId: 'openrouter', isEnabled: true });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

      const response = await transcribe();

      expect(response.status).toBe(200);
      expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1]).toMatchObject({
        user_byok: true,
        inference_region: null,
      });
    });

    it.each([false, true])(
      'does not exempt Kilo’s route when the key is disabled (falling back %s)',
      async fallback => {
        setOrganizationMemberAuth(new Set(['openai']));
        mockedGetBalanceAndOrgSettings.mockResolvedValue({
          balance: 1000,
          settings: {
            disable_openrouter: true,
            byok_kilo_credits_fallback: fallback,
          } satisfies OrganizationSettings,
          plan: 'enterprise',
        });
        storeKeys({ providerId: 'openrouter', isEnabled: false });

        const response = await transcribe();

        expect(response.status).toBe(404);
        expect(mockedFetch).not.toHaveBeenCalled();
      }
    );

    describe('when the key cannot serve', () => {
      it.each([false, true])(
        'transcribes a personal request on Kilo’s account when the key is disabled (falling back %s)',
        async fallback => {
          setUserAuth(fallback);
          storeKeys({ providerId: 'openrouter', isEnabled: false });
          mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

          const response = await transcribe();

          expect(response.status).toBe(200);
          const headers = mockedFetch.mock.calls[0]?.[1]?.headers as Headers;
          expect(headers.get('Authorization')).not.toBe('Bearer sk-openrouter');
          expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1]).toMatchObject({
            user_byok: false,
          });
        }
      );

      it.each([
        ['unset', {}],
        ['off', { byok_kilo_credits_fallback: false }],
        ['on', { byok_kilo_credits_fallback: true }],
      ] satisfies [string, OrganizationSettings][])(
        'transcribes an organization request on Kilo’s account when the key is disabled and the setting is %s',
        async (_label, settings) => {
          setOrganizationMemberAuth(new Set(['openai']));
          mockedGetBalanceAndOrgSettings.mockResolvedValue({
            balance: 1000,
            settings,
            plan: 'enterprise',
          });
          storeKeys({ providerId: 'openrouter', isEnabled: false });
          mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

          expect((await transcribe()).status).toBe(200);
          expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1]).toMatchObject({
            user_byok: false,
          });
        }
      );

      it('names the setting when the key cannot be decrypted and falling back is off', async () => {
        setUserAuth(false);
        mockedGetStoredByokKeys.mockResolvedValue({
          keys: [{ providerId: 'openrouter', isEnabled: true, serveCatalogModels: false }],
          decrypt: async () => ({ kind: 'unreadable' }),
        });

        const response = await transcribe();

        expect(response.status).toBe(503);
        expect((await response.json()).message).toContain('Falling back to Kilo credits is off');
        expect(mockedFetch).not.toHaveBeenCalled();
      });

      it('transcribes on Kilo’s account when the key cannot be decrypted and falling back is on', async () => {
        setUserAuth(true);
        mockedGetStoredByokKeys.mockResolvedValue({
          keys: [{ providerId: 'openrouter', isEnabled: true, serveCatalogModels: false }],
          decrypt: async () => ({ kind: 'unreadable' }),
        });
        mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

        expect((await transcribe()).status).toBe(200);
        expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1]).toMatchObject({
          user_byok: false,
        });
      });

      it('is unaffected without an OpenRouter key', async () => {
        setUserAuth(false);
        storeKeys({ providerId: 'openai', isEnabled: false });
        mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

        expect((await transcribe()).status).toBe(200);
      });
    });

    it('is not used for a free model', async () => {
      setUserAuth();
      mockedIsFreeModel.mockResolvedValue(true);
      storeKeys({ providerId: 'openrouter', isEnabled: true });
      mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

      const response = await transcribe();

      expect(response.status).toBe(200);
      expect(mockedGetStoredByokKeys).not.toHaveBeenCalled();
      expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1]).toMatchObject({
        user_byok: false,
      });
    });
  });

  it('never forwards a custom LLM id to a transcription upstream', async () => {
    setUserAuth();
    await insertCustomLlmForTest('acme/transcribe-custom-model');
    try {
      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const response = await handleAudioTranscriptionsRequest(
        makeRequest({
          model: 'acme/transcribe-custom-model',
          input_audio: { data: 'UklGRiQA', format: 'wav' },
        }) as never
      );

      expect(response.status).toBe(404);
      expect(mockedFetch).not.toHaveBeenCalled();
    } finally {
      await deleteCustomLlmForTest('acme/transcribe-custom-model');
    }
  });

  it('answers anonymous callers the same for a custom LLM as for an unknown id', async () => {
    const unauthorized = new Response('unauthorized', { status: 401 });
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: unauthorized,
      organizationId: undefined,
    } as unknown as Awaited<ReturnType<typeof getUserFromAuth>>);
    await insertCustomLlmForTest('acme/transcribe-custom-model');
    try {
      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const [customResponse, unknownResponse] = await Promise.all(
        ['acme/transcribe-custom-model', 'acme/transcribe-unknown-model'].map(model =>
          handleAudioTranscriptionsRequest(
            makeRequest({ model, input_audio: { data: 'UklGRiQA', format: 'wav' } }) as never
          )
        )
      );

      expect(customResponse).toBe(unauthorized);
      expect(unknownResponse).toBe(unauthorized);
      expect(mockedFetch).not.toHaveBeenCalled();
    } finally {
      await deleteCustomLlmForTest('acme/transcribe-custom-model');
    }
  });

  it('fails with a retryable 503 instead of using Kilo’s account when the OpenRouter key cannot be decrypted', async () => {
    setUserAuth();
    mockedGetStoredByokKeys.mockResolvedValue({
      keys: [{ providerId: 'openrouter', isEnabled: true, serveCatalogModels: false }],
      decrypt: async () => ({ kind: 'unreadable' }),
    });

    const response = await transcribe();

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(await response.json()).toMatchObject({ error_type: 'temporarily_unavailable' });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('proxies transcription requests to OpenRouter', async () => {
    setUserAuth();
    const upstreamResponse = makeUpstreamResponse({
      text: 'hello world',
      model: 'openai/gpt-4o-mini-transcribe',
      usage: { cost: 0.00002, is_byok: false, input_tokens: 10, output_tokens: 4 },
    });
    const cloneSpy = jest.spyOn(upstreamResponse, 'clone');
    mockedFetch.mockResolvedValue(upstreamResponse);

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
        language: 'en',
      }) as never
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      text: 'hello world',
      model: 'openai/gpt-4o-mini-transcribe',
      usage: { cost: 0.00002, is_byok: false, input_tokens: 10, output_tokens: 4 },
    });
    expect(mockedFetch).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/audio/transcriptions',
      expect.objectContaining({ method: 'POST' })
    );
    expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[3]).toBe(OPENROUTER);

    const [, init] = mockedFetch.mock.calls[0];
    const headers = init?.headers as Headers;
    const upstream = JSON.parse(init?.body as string);
    expect(headers.get('Authorization')).toMatch(/^Bearer /);
    expect(headers.get('HTTP-Referer')).toBe('https://kilocode.ai');
    expect(upstream.model).toBe('openai/gpt-4o-mini-transcribe');
    expect(upstream.input_audio).toEqual({ data: 'UklGRiQA', format: 'wav' });
    expect(upstream.safety_identifier).toBeTruthy();
    expect(upstream.user).toBe(upstream.safety_identifier);
    expect(cloneSpy).toHaveBeenCalledTimes(1);
    expect(countAndStoreTranscriptionUsage).toHaveBeenCalledTimes(1);
    expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[0]).toBe(
      cloneSpy.mock.results[0]?.value
    );
    expect(mockedEmitApiMetricsForResponse).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 200 }),
      expect.any(Promise),
      expect.any(Number)
    );
    expect(emitGatewayApiMetrics).not.toHaveBeenCalled();
    expect(mockedEmitApiMetricsForResponse.mock.calls[0]?.[0]).not.toMatchObject({
      feature: 'vscode-extension',
    });
  });

  it('strips caller-supplied plugin and tool fields from the upstream request', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(
      makeUpstreamResponse({
        text: 'hello world',
        model: 'openai/gpt-4o-mini-transcribe',
        usage: { cost: 0.00002, is_byok: false, input_tokens: 10, output_tokens: 4 },
      })
    );

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
        language: 'en',
        temperature: 0,
        models: ['openai/gpt-4o'],
        fallbacks: [{ model: 'openai/gpt-4o' }],
        plugins: [{ id: 'web' }],
        tools: [{ type: 'web_search' }],
        tool_choice: 'auto',
      }) as never
    );

    expect(response.status).toBe(200);
    const [, init] = mockedFetch.mock.calls[0];
    const upstream = JSON.parse(init?.body as string);
    expect(upstream).not.toHaveProperty('models');
    expect(upstream).not.toHaveProperty('fallbacks');
    expect(upstream).not.toHaveProperty('plugins');
    expect(upstream).not.toHaveProperty('tools');
    expect(upstream).not.toHaveProperty('tool_choice');
    expect(upstream).toMatchObject({
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
      language: 'en',
      temperature: 0,
    });
  });

  it('reports the requested model and the billed cost, as chat does', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(
      makeUpstreamResponse({
        text: 'hello world',
        model: 'openai/gpt-4o-mini-transcribe-20250101',
        usage: { cost: 0.00002, input_tokens: 10, output_tokens: 4, seconds: 3 },
      })
    );

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    // The upstream reports no `is_byok`, so the paid cost is left as reported.
    await expect(response.json()).resolves.toEqual({
      text: 'hello world',
      model: 'openai/gpt-4o-mini-transcribe',
      usage: { cost: 0.00002, input_tokens: 10, output_tokens: 4, seconds: 3 },
    });
  });

  it('reports no cost for a free model', async () => {
    setUserAuth();
    mockedIsFreeModel.mockResolvedValue(true);
    mockedFetch.mockResolvedValue(
      makeUpstreamResponse({
        text: 'hello world',
        model: 'upstream/transcribe-20250101',
        usage: { cost: 0.00002, input_tokens: 10, output_tokens: 4 },
      })
    );

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'vendor/free-transcribe:free',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    await expect(response.json()).resolves.toMatchObject({
      model: 'vendor/free-transcribe:free',
      usage: { cost: 0 },
    });
  });

  describe('response id', () => {
    const upstreamBody = {
      id: 'gen-transcription-upstream',
      text: 'hello world',
      model: 'openai/gpt-4o-mini-transcribe-20250101',
      usage: { cost: 0.00002, input_tokens: 10, output_tokens: 4 },
    };

    beforeEach(() => {
      setUserAuth();
      jest.replaceProperty(process, 'env', { ...process.env, ...upstreamIdArchiveEnv() });
      fakeR2.objects.clear();
      jest.spyOn(fakeR2, 'send');
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    /** The usage id the accounting records: its context is the one request's only usage context. */
    function accountedUsageId() {
      expect(countAndStoreTranscriptionUsage).toHaveBeenCalledTimes(1);
      return jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1].usageId;
    }

    async function transcribeWith(upstream: Response, headers: Record<string, string> = {}) {
      mockedFetch.mockResolvedValue(upstream);
      const response = await transcribe(headers);
      const text = await response.text();
      await runAfterCallbacks(jest.mocked(after).mock.calls);
      return { response, text };
    }

    it('archives the x-vercel-id of the request next to the upstream id', async () => {
      await transcribeWith(makeUpstreamResponse(upstreamBody), {
        'x-vercel-id': 'fra1::sfo1::transcription-request-id',
      });

      expect(archivedUpstreamIdRecord(fakeR2, accountedUsageId() ?? '')?.kilo).toEqual({
        upstream_id: upstreamBody.id,
        vercel_request_id: 'fra1::sfo1::transcription-request-id',
      });
    });

    it('answers with the usage id the accounting records and archives the upstream id', async () => {
      const { text } = await transcribeWith(makeUpstreamResponse(upstreamBody));

      const usageId = accountedUsageId();
      expect(usageId).toMatch(USAGE_ID_PATTERN);
      expect(JSON.parse(text)).toMatchObject({ id: usageId, text: 'hello world' });
      expect(fakeR2.send).toHaveBeenCalledTimes(1);
      expect(fakeR2.send).toHaveBeenCalledWith(expect.any(PutObjectCommand));
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toEqual({
        schema_version: 1,
        usage_id: usageId,
        created_at: expect.any(String),
        kilo: { upstream_id: upstreamBody.id },
      });
    });

    it('answers normally when the archive upload fails', async () => {
      jest.spyOn(fakeR2, 'send').mockRejectedValue(new Error('R2 is down'));

      const { response, text } = await transcribeWith(makeUpstreamResponse(upstreamBody));

      expect(response.status).toBe(200);
      expect(JSON.parse(text).id).toBe(accountedUsageId());
      expect(fakeR2.send).toHaveBeenCalledTimes(1);
      expect(fakeR2.objects.size).toBe(0);
    });

    it('archives the header id of a body that has none, without adding or forwarding an id', async () => {
      const { id: _id, ...bodyWithoutId } = upstreamBody;
      const upstream = makeUpstreamResponse(bodyWithoutId);
      upstream.headers.set('x-generation-id', 'gen-from-header');

      const { response, text } = await transcribeWith(upstream);

      expect(JSON.parse(text)).not.toHaveProperty('id');
      expect(response.headers.has('x-generation-id')).toBe(false);
      expect(archivedUpstreamIdRecord(fakeR2, accountedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-from-header' },
      });
    });

    it('archives the id accounting read for a body that is not JSON', async () => {
      jest.mocked(countAndStoreTranscriptionUsage).mockReturnValue({
        statsPromise: Promise.resolve({
          messageId: 'gen-from-accounting',
        } as MicrodollarUsageStats),
        usagePromise: Promise.resolve(null),
      });
      const upstream = new Response('<html>not json</html>', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

      const { text } = await transcribeWith(upstream);

      expect(text).toBe('<html>not json</html>');
      expect(archivedUpstreamIdRecord(fakeR2, accountedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-from-accounting' },
      });
    });

    it('keeps the id the rewrite captured over the one accounting read', async () => {
      jest.mocked(countAndStoreTranscriptionUsage).mockReturnValue({
        statsPromise: Promise.resolve({
          messageId: 'gen-from-accounting',
        } as MicrodollarUsageStats),
        usagePromise: Promise.resolve(null),
      });

      await transcribeWith(makeUpstreamResponse(upstreamBody));

      expect(archivedUpstreamIdRecord(fakeR2, accountedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: upstreamBody.id },
      });
    });

    it('prefers the body id over the header id', async () => {
      const upstream = makeUpstreamResponse(upstreamBody);
      upstream.headers.set('x-generation-id', 'gen-from-header');

      await transcribeWith(upstream);

      expect(archivedUpstreamIdRecord(fakeR2, accountedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: upstreamBody.id },
      });
    });

    it('passes a plain-text body through and archives its header id', async () => {
      const upstream = new Response('hello world', {
        status: 200,
        headers: { 'content-type': 'text/plain', 'x-generation-id': 'gen-plain-text' },
      });

      const { response, text } = await transcribeWith(upstream);

      expect(response.status).toBe(200);
      expect(text).toBe('hello world');
      expect(archivedUpstreamIdRecord(fakeR2, accountedUsageId() ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-plain-text' },
      });
    });

    it('gives a body without an id none and archives nothing without a header id', async () => {
      const { id: _id, ...bodyWithoutId } = upstreamBody;

      const { text } = await transcribeWith(makeUpstreamResponse(bodyWithoutId));

      expect(JSON.parse(text)).not.toHaveProperty('id');
      expect(fakeR2.send).not.toHaveBeenCalled();
    });

    it('answers an upstream error with the usage id and archives its id', async () => {
      const { response, text } = await transcribeWith(
        makeUpstreamResponse({ id: 'gen-failed', error: { message: 'bad audio' } }, 422)
      );

      const usageId = accountedUsageId();
      expect(response.status).toBe(422);
      expect(usageId).toMatch(USAGE_ID_PATTERN);
      expect(JSON.parse(text)).toEqual({ id: usageId, error: { message: 'bad audio' } });
      expect(archivedUpstreamIdRecord(fakeR2, usageId ?? '')).toMatchObject({
        kilo: { upstream_id: 'gen-failed' },
      });
    });

    it('passes a non-JSON upstream error through unchanged', async () => {
      const { response, text } = await transcribeWith(
        new Response('upstream exploded', {
          status: 502,
          headers: { 'content-type': 'text/plain', 'x-generation-id': 'gen-failed' },
        })
      );

      expect(response.status).toBe(502);
      expect(text).toBe('upstream exploded');
      expect(fakeR2.send).not.toHaveBeenCalled();
    });
  });

  it('rewrites the response of a multipart request', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(
      makeUpstreamResponse({
        text: 'hi',
        model: 'upstream/transcribe-20250101',
        usage: { cost: 0.00001 },
      })
    );

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model: 'openai/gpt-4o-mini-transcribe' },
        { blob: new Blob(['audio']), filename: 'clip.wav' }
      ) as never
    );

    await expect(response.json()).resolves.toMatchObject({
      model: 'openai/gpt-4o-mini-transcribe',
      usage: { cost: 0.00001 },
    });
  });

  it('emits gateway metrics before accounting a platform-funded upstream error', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ error: 'Upstream request failed' }, 402));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(503);
    expect(countAndStoreTranscriptionUsage).not.toHaveBeenCalled();
    expect(mockedEmitApiMetricsForResponse).not.toHaveBeenCalled();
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
    setUserAuth();
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hi' }, testCase.upstreamStatus));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    await handleAudioTranscriptionsRequest(
      makeRequest(
        {
          model: 'openai/gpt-4o-mini-transcribe',
          input_audio: { data: 'UklGRiQA', format: 'wav' },
        },
        { 'x-kilocode-mode': 'code' }
      ) as never
    );

    expect(testCase.metricsParams()).toMatchObject({ mode: 'code' });
  });

  it('records the time to the upstream response headers on the usage context, as embeddings does', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hi' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(jest.mocked(countAndStoreTranscriptionUsage).mock.calls[0]?.[1].ttfb_ms).toEqual(
      expect.any(Number)
    );
  });

  it('forwards the organization data collection policy on JSON requests', async () => {
    setUserAuth();
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 1000,
      settings: {
        provider_allow_list: ['openai'],
        model_deny_list: [],
        data_collection: 'allow',
      } satisfies OrganizationSettings,
      plan: 'enterprise',
    });
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(200);

    const [, init] = mockedFetch.mock.calls[0];
    const upstream = JSON.parse(init?.body as string);
    expect(upstream.provider).toEqual({ data_collection: 'allow' });
  });

  it('applies a denied organization policy over the request provider preferences', async () => {
    setUserAuth();
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 1000,
      settings: {
        provider_allow_list: ['openai'],
        model_deny_list: [],
        data_collection: 'deny',
      } satisfies OrganizationSettings,
      plan: 'enterprise',
    });
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
        provider: { data_collection: 'allow', zdr: true, options: { order: ['openai'] } },
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    const [, init] = mockedFetch.mock.calls[0];
    const upstream = JSON.parse(init?.body as string);
    expect(upstream.provider).toEqual({
      data_collection: 'deny',
      zdr: true,
      options: { order: ['openai'] },
    });
  });

  it('limits a JSON request to the organization member provider routes', async () => {
    setOrganizationMemberAuth(new Set(['openai', 'virtual']));
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
        provider: { only: ['openai', 'azure'], zdr: true },
      }) as never
    );

    expect(response.status).toBe(200);
    const [, init] = mockedFetch.mock.calls[0];
    expect(JSON.parse(init?.body as string).provider).toEqual({
      only: ['openai'],
      data_collection: 'deny',
      zdr: true,
    });
  });

  it.each([{ provider: { only: ['azure'], zdr: true } }, { provider: { ignore: ['openai'] } }])(
    'rejects a request whose providers the member routes exclude: %j',
    async ({ provider }) => {
      setOrganizationMemberAuth(new Set(['openai']));

      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const response = await handleAudioTranscriptionsRequest(
        makeRequest({
          model: 'openai/gpt-4o-mini-transcribe',
          input_audio: { data: 'UklGRiQA', format: 'wav' },
          provider,
        }) as never
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error_type: ProxyErrorType.model_not_allowed,
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    }
  );

  it('limits a multipart request to the organization member provider routes', async () => {
    setOrganizationMemberAuth(new Set(['openai']));
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model: 'openai/gpt-4o-mini-transcribe' },
        { blob: new Blob(['UklGRiQA'], { type: 'audio/wav' }), filename: 'speech.wav' }
      ) as never
    );

    expect(response.status).toBe(200);
    const [, init] = mockedFetch.mock.calls[0];
    const upstreamForm = init?.body as FormData;
    expect(JSON.parse(upstreamForm.get('provider') as string)).toEqual({
      only: ['openai'],
      data_collection: 'deny',
    });
  });

  it.each([[[]], [['virtual']]])(
    'rejects organization member routes without a real provider: %j',
    async routes => {
      setOrganizationMemberAuth(new Set(routes));

      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const response = await handleAudioTranscriptionsRequest(
        makeRequest({
          model: 'openai/gpt-4o-mini-transcribe',
          input_audio: { data: 'UklGRiQA', format: 'wav' },
        }) as never
      );

      expect(response.status).toBe(404);
      expect(mockedFetch).not.toHaveBeenCalled();
    }
  );

  it.each([{ data_collection: 'invalid' }, { only: [['openai']] }, { ignore: 'azure' }])(
    'rejects malformed request provider preferences on JSON requests before reading the balance: %j',
    async provider => {
      setUserAuth();
      mockedGetBalanceAndOrgSettings.mockResolvedValue({
        balance: 1000,
        settings: {
          provider_allow_list: ['openai'],
          model_deny_list: [],
          data_collection: 'allow',
        } satisfies OrganizationSettings,
        plan: 'enterprise',
      });

      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const response = await handleAudioTranscriptionsRequest(
        makeRequest({
          model: 'openai/gpt-4o-mini-transcribe',
          input_audio: { data: 'UklGRiQA', format: 'wav' },
          provider,
        }) as never
      );

      expect(response.status).toBe(400);
      // Counted rather than matched: a failure would print the database client argument.
      expect(mockedGetBalanceAndOrgSettings.mock.calls.length).toBe(0);
      expect(mockedFetch).not.toHaveBeenCalled();
    }
  );

  it('rejects malformed transcription bodies before proxying without reporting to Sentry', async () => {
    setUserAuth();

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({ model: 'openai/gpt-4o-mini-transcribe' }) as never
    );

    expect(response.status).toBe(400);
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  it('rejects non-JSON transcription bodies without reporting to Sentry', async () => {
    setUserAuth();

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const request = new Request('http://localhost:3000/api/gateway/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
      body: 'not json',
    });
    const response = await handleAudioTranscriptionsRequest(request as never);

    expect(response.status).toBe(400);
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  it('requires authentication for transcription requests', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response('Unauthorized', { status: 401 }) as never,
      organizationId: undefined,
    });

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(401);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('answers a rejected credential with INVALID_TOKEN', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response('Invalid API token', { status: 401 }) as never,
      credentialsRejected: true,
    });

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer error="invalid_token"');
    await expect(response.json()).resolves.toMatchObject({ error: { code: INVALID_TOKEN_CODE } });
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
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

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response).toBe(authFailedResponse);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Access denied (R1)',
    });
    expect(mockedGetBalanceAndOrgSettings).not.toHaveBeenCalled();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('lets a zero balance through for a free model', async () => {
    setUserAuth();
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 0,
      settings: undefined,
      plan: undefined,
    });
    mockedIsFreeModel.mockResolvedValue(true);
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'fake-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(200);
    expect(mockedIsFreeModel).toHaveBeenCalledWith('fake-transcribe');
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('blocks a zero balance for a paid model before proxying', async () => {
    setUserAuth();
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 0,
      settings: undefined,
      plan: undefined,
    });
    mockedIsFreeModel.mockResolvedValue(false);

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(402);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('returns a retryable response when a zero balance is blocked during an in-flight auto top-up', async () => {
    setUserAuth();
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 0,
      settings: undefined,
      plan: undefined,
    });
    mockedIsFreeModel.mockResolvedValue(false);
    mockedIsAutoTopUpInFlight.mockResolvedValue(true);

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    const body = (await response.json()) as { error_type?: string; message?: string };
    expect(body.error_type).toBe('top_up_in_progress');
    expect(body.message).not.toMatch(/credit|payment|balance|quota/i);
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedIsAutoTopUpInFlight).toHaveBeenCalledWith({
      userId: 'user-123',
      organizationId: undefined,
    });
  });

  it('proxies multipart transcription requests with the model and file fields', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model: 'openai/gpt-4o-mini-transcribe', language: 'en' },
        { blob: new Blob(['UklGRiQA'], { type: 'audio/wav' }), filename: 'speech.wav' }
      ) as never
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: 'hello world' });
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    const [, init] = mockedFetch.mock.calls[0];
    const headers = init?.headers as Headers;
    expect(headers.get('Authorization')).toMatch(/^Bearer /);
    expect(headers.get('HTTP-Referer')).toBe('https://kilocode.ai');
    // No explicit Content-Type: fetch sets multipart/form-data with the boundary.
    expect(headers.get('Content-Type')).toBeNull();

    const upstreamForm = init?.body as FormData;
    expect(upstreamForm).toBeInstanceOf(FormData);
    expect(upstreamForm.get('model')).toBe('openai/gpt-4o-mini-transcribe');
    expect(upstreamForm.get('language')).toBe('en');
    const upstreamFile = upstreamForm.get('file') as File;
    expect(upstreamFile.name).toBe('speech.wav');
    expect(upstreamFile.size).toBe(8);
  });

  it('applies the model restriction before serializing multipart provider preferences', async () => {
    setUserAuth();
    jest.mocked(withOpenRouterTrainingPolicy).mockResolvedValueOnce({ data_collection: 'deny' });
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));
    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const model = 'openai/gpt-4o-mini-transcribe';
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model },
        { blob: new Blob(['UklGRiQA'], { type: 'audio/wav' }), filename: 'speech.wav' }
      ) as never
    );
    expect(response.status).toBe(200);
    expect(withOpenRouterTrainingPolicy).toHaveBeenCalledWith(
      'openrouter',
      model,
      undefined,
      undefined
    );
    const form = mockedFetch.mock.calls[0][1]?.body as FormData;
    expect(form.get('provider')).toBe(JSON.stringify({ data_collection: 'deny' }));
  });

  it('forwards the organization data collection policy on multipart requests', async () => {
    setUserAuth();
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 1000,
      settings: {
        provider_allow_list: ['openai'],
        model_deny_list: [],
        data_collection: 'deny',
      } satisfies OrganizationSettings,
      plan: 'enterprise',
    });
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model: 'openai/gpt-4o-mini-transcribe' },
        { blob: new Blob(['UklGRiQA'], { type: 'audio/wav' }), filename: 'speech.wav' }
      ) as never
    );

    expect(response.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    const [, init] = mockedFetch.mock.calls[0];
    const upstreamForm = init?.body as FormData;
    expect(upstreamForm.get('provider')).toBe(JSON.stringify({ data_collection: 'deny' }));
  });

  it('does not add provider preferences without an organization policy', async () => {
    setUserAuth();
    mockedGetBalanceAndOrgSettings.mockResolvedValue({
      balance: 1000,
      settings: {
        provider_allow_list: ['openai'],
        model_deny_list: [],
      } satisfies OrganizationSettings,
      plan: 'enterprise',
    });
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model: 'openai/gpt-4o-mini-transcribe' },
        { blob: new Blob(['UklGRiQA'], { type: 'audio/wav' }), filename: 'speech.wav' }
      ) as never
    );

    expect(response.status).toBe(200);

    const [, init] = mockedFetch.mock.calls[0];
    const upstreamForm = init?.body as FormData;
    expect(upstreamForm.has('provider')).toBe(false);
  });

  it('attaches the safety identifier to multipart upstream requests', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello world' }));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model: 'openai/gpt-4o-mini-transcribe' },
        { blob: new Blob(['UklGRiQA'], { type: 'audio/wav' }), filename: 'speech.wav' }
      ) as never
    );

    expect(response.status).toBe(200);

    const [, init] = mockedFetch.mock.calls[0];
    const upstreamForm = init?.body as FormData;
    const safetyIdentifier = upstreamForm.get('safety_identifier');
    expect(safetyIdentifier).toBeTruthy();
    expect(upstreamForm.get('user')).toBe(safetyIdentifier);
  });

  it('rejects multipart requests without a model field', async () => {
    setUserAuth();

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest({}, { blob: new Blob(['UklGRiQA']), filename: 'speech.wav' }) as never
    );

    expect(response.status).toBe(400);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('rejects multipart requests without a file part', async () => {
    setUserAuth();

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest({ model: 'openai/gpt-4o-mini-transcribe' }, null) as never
    );

    expect(response.status).toBe(400);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it.each(['application/json', 'multipart/form-data; boundary=x'])(
    'refuses an oversized %s body before proxying it',
    async contentType => {
      setUserAuth();

      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const response = await handleAudioTranscriptionsRequest(
        makeRequest(
          {},
          { 'Content-Type': contentType, 'content-length': String(1024 * 1024 * 1024) }
        ) as never
      );

      expect(response.status).toBe(413);
      expect(mockedFetch).not.toHaveBeenCalled();
    }
  );

  it('rejects a malformed multipart body with a controlled 400', async () => {
    setUserAuth();

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    // The content type claims multipart/form-data, but the boundary cannot be
    // parsed. `request.formData()` rejects; the route must still answer 400.
    const request = new Request('http://localhost:3000/api/gateway/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data',
        'x-forwarded-for': '127.0.0.1',
      },
      body: 'not a multipart body',
    });
    const response = await handleAudioTranscriptionsRequest(request as never);

    expect(response.status).toBe(400);
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  it('explains an OpenRouter refusal for lack of an allowed provider', async () => {
    setOrganizationMemberAuth(new Set(['azure']));
    mockedFetch.mockResolvedValue(
      makeUpstreamResponse(
        {
          error: {
            message: 'No allowed providers are available for the selected model.',
            code: 404,
            metadata: { available_providers: ['openai'], requested_providers: ['azure'] },
          },
        },
        404
      )
    );

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeRequest({
        model: 'openai/gpt-4o-mini-transcribe',
        input_audio: { data: 'UklGRiQA', format: 'wav' },
      }) as never
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: 'No eligible provider can serve the selected model.',
      error_type: ProxyErrorType.provider_not_allowed,
    });
  });

  it('passes an upstream 404 through for multipart requests', async () => {
    setUserAuth();
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ error: 'model not found' }, 404));

    const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
    const response = await handleAudioTranscriptionsRequest(
      makeMultipartRequest(
        { model: 'openai/gpt-4o-mini-transcribe' },
        { blob: new Blob(['UklGRiQA']), filename: 'speech.wav' }
      ) as never
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'model not found' });
  });

  it('starts the bouncer decision before the organization model-policy lookup resolves', async () => {
    setOrganizationMemberAuth(new Set(['openrouter']));
    let releasePolicy!: () => void;
    const policyGate = new Promise<void>(resolve => {
      releasePolicy = resolve;
    });
    mockedResolveModelDecision.mockImplementation(async () => {
      await policyGate;
      return {
        policy: {} as never,
        decision: { allowed: true, eligibleProviderRoutes: new Set(['openrouter']) },
      };
    });
    mockedDecide.mockResolvedValue(null);
    mockedFetch.mockResolvedValue(makeUpstreamResponse({ text: 'hello' }));

    const requestPromise = transcribe();
    await new Promise(resolve => setImmediate(resolve));
    const decidedWhilePolicyPending = mockedDecide.mock.calls.length;

    releasePolicy();
    const response = await requestPromise;

    expect(response.status).toBe(200);
    expect(decidedWhilePolicyPending).toBe(1);
    expect(mockedDecide).toHaveBeenCalledTimes(1);
  });

  describe('upstream fetch failures', () => {
    const transcriptionBody = {
      model: 'openai/gpt-4o-mini-transcribe',
      input_audio: { data: 'UklGRiQA', format: 'wav' },
    };

    function expectFailureMetrics(statusCode: number) {
      expect(countAndStoreTranscriptionUsage).not.toHaveBeenCalled();
      expect(mockedEmitApiMetricsForResponse).not.toHaveBeenCalled();
      expect(emitGatewayApiMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode, completeRequestMs: expect.any(Number) })
      );
    }

    it.each([
      ['JSON', () => makeRequest(transcriptionBody)],
      [
        'multipart',
        () =>
          makeMultipartRequest(
            { model: 'openai/gpt-4o-mini-transcribe' },
            { blob: new Blob(['UklGRiQA']), filename: 'speech.wav' }
          ),
      ],
    ])('answers a network failure of a %s request with a classified 503', async (_kind, build) => {
      setUserAuth();
      mockedFetch.mockRejectedValue(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        })
      );

      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const response = await handleAudioTranscriptionsRequest(build() as never);

      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error_type: 'upstream_disconnect',
        message: 'The upstream provider closed the connection before sending a response.',
      });
      expect(mockedCaptureException).toHaveBeenCalledWith(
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

    it('stops the upstream call within the route duration and answers a classified 503', async () => {
      setUserAuth();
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
        const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
        const response = await handleAudioTranscriptionsRequest(
          makeRequest(transcriptionBody) as never
        );

        expect(timeoutSpy).toHaveBeenCalledWith(UPSTREAM_DURATION_BUDGET_MS);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          error_type: 'upstream_disconnect',
          message:
            'The upstream provider did not send response headers before the gateway timeout.',
        });
        expectFailureMetrics(503);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it('answers 499 without reporting an upstream failure when the client leaves', async () => {
      setUserAuth();
      const controller = new AbortController();
      mockedFetch.mockImplementation(async () => {
        controller.abort();
        throw new DOMException('This operation was aborted', 'AbortError');
      });

      const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
      const response = await handleAudioTranscriptionsRequest(
        new Request('http://localhost:3000/api/gateway/v1/audio/transcriptions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
          body: JSON.stringify(transcriptionBody),
          signal: controller.signal,
        }) as never
      );

      expect(response.status).toBe(499);
      expect(await response.json()).toMatchObject({ error_type: 'client_disconnect' });
      expect(mockedCaptureException).not.toHaveBeenCalled();
      expectFailureMetrics(499);
    });

    describe('client disconnect reported by Next.js', () => {
      class ResponseAborted extends Error {
        override readonly name = 'ResponseAborted';
      }

      it('answers 499 when the request signal aborts with ResponseAborted', async () => {
        setUserAuth();
        const controller = new AbortController();
        mockedFetch.mockImplementation(
          (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              const signal = init?.signal;
              signal?.addEventListener('abort', () => reject(signal.reason));
              controller.abort(new ResponseAborted());
            })
        );

        const { handleAudioTranscriptionsRequest } = await import('./audio-transcriptions');
        const response = await handleAudioTranscriptionsRequest(
          new Request('http://localhost:3000/api/gateway/v1/audio/transcriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
            body: JSON.stringify(transcriptionBody),
            signal: controller.signal,
          }) as never
        );

        expect(response.status).toBe(499);
        expect(await response.json()).toMatchObject({ error_type: 'client_disconnect' });
        expect(mockedCaptureException).not.toHaveBeenCalled();
        expectFailureMetrics(499);
      });
    });
  });
});
