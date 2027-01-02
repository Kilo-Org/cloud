jest.mock('next/server', () => ({ ...jest.requireActual('next/server'), after: jest.fn() }));
jest.mock('./upstream-request', () => ({
  ...jest.requireActual('./upstream-request'),
  upstreamRequest: jest.fn(),
}));
jest.mock('./apply-provider-specific-logic', () => ({
  applyProviderSpecificLogic: jest.fn(),
}));
jest.mock('./gateway-models-cache', () => ({
  ...jest.requireActual('./gateway-models-cache'),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
  getOpenRouterChatModelIdsFromDatabase: jest.fn(),
  getVercelModelsMetadataFromDatabase: jest.fn(),
  isValidOpenRouterModelId: jest.fn(),
}));
jest.mock('./openrouter', () => ({
  ...jest.requireActual('./openrouter'),
  getRawOpenRouterModels: jest.fn(),
}));
jest.mock('./vercel', () => ({
  ...jest.requireActual('./vercel'),
  isValidVercelModelId: jest.fn(),
}));
jest.mock('./vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual('./vercel/mapModelIdToVercel'),
  getVercelModelIdOverrides: jest.fn(),
}));
jest.mock('./preferred-provider-order-config', () => ({
  getPreferredProviderOrderConfig: jest.fn(),
}));
jest.mock('./free-model-upstream-error-cache', () => ({
  ...jest.requireActual('./free-model-upstream-error-cache'),
  isFreeModelUpstreamCoolingDown: jest.fn(async () => false),
  recordFreeModelUpstream503: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/store', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/ai-gateway/claude-billing/store');
  return {
    ...actual,
    clearClaudeBillingRefusal: jest.fn(actual.clearClaudeBillingRefusal),
  };
});

import { beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import { claude_billing_connections, openai_chatgpt_connections } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { GatewayRoutingConfigUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import type { BYOKResult, Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { GatewayRequest } from './openrouter/types';
import { useFakeByokKms } from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/eligibility';
import { OPENAI_CHATGPT_RECONNECT_MESSAGE } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/refresh';
import { OPENAI_ON_BEHALF_OF_TOKEN_HEADER } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { AUTO_SMALL_FREE_MODEL_UPSTREAM_ID } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import {
  getOpenAiChatGptStoredConnection,
  readOpenAiChatGptStoredConnection,
  readOpenAiChatGptUsageLimit,
  saveOpenAiChatGptConnection,
  type OpenAiChatGptOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { applyProviderSpecificLogic } from './apply-provider-specific-logic';
import { OPENROUTER } from './definitions/openrouter';
import { VERCEL_AI_GATEWAY } from './definitions/vercel';
import {
  getOpenRouterChatModelIdsFromDatabase,
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
  isValidOpenRouterModelId,
} from './gateway-models-cache';
import { getRawOpenRouterModels } from './openrouter';
import { getPreferredProviderOrderConfig } from './preferred-provider-order-config';
import { isValidVercelModelId } from './vercel';
import { getVercelModelIdOverrides } from './vercel/mapModelIdToVercel';
import { upstreamRequest, type UpstreamFetchResult } from './upstream-request';
import { sendUpstreamAttempt } from './upstream-attempt';
import {
  isFreeModelUpstreamCoolingDown,
  recordFreeModelUpstream503,
} from './free-model-upstream-error-cache';
import * as claudeBillingStore from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';

const ACCESS_TOKEN = 'delegated-access-token';
const upstreamDurationBudgetMs = 123_000;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
describe('bounded spending provider enforcement', () => {
  const model: GatewayModelWithEndpoints = {
    id: 'test/preferred',
    name: 'Preferred model',
    endpoints: [
      { tag: 'preferred-route', pricing: { prompt: '0.0000001', completion: '0.0000002' } },
      { tag: 'expensive-route', pricing: { prompt: '0.000002', completion: '0.000004' } },
    ],
  };
  const catalogEntry: OpenRouterCatalogModel = {
    id: model.id,
    name: model.name,
    created: 0,
    description: '',
    architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'Other' },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0.0000001', completion: '0.0000002' },
    context_length: 128_000,
  };

  beforeEach(() => {
    jest.mocked(applyProviderSpecificLogic).mockResolvedValue(undefined);
    jest.mocked(upstreamRequest).mockClear();
    jest.mocked(isFreeModelUpstreamCoolingDown).mockReset().mockResolvedValue(false);
    jest.mocked(recordFreeModelUpstream503).mockReset();
    jest.mocked(isValidOpenRouterModelId).mockResolvedValue(true);
    jest.mocked(isValidVercelModelId).mockResolvedValue(true);
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({ [model.id]: model });
    jest.mocked(getOpenRouterChatModelIdsFromDatabase).mockResolvedValue(new Set([model.id]));
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({});
    jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
    jest.mocked(getRawOpenRouterModels).mockResolvedValue({ data: [catalogEntry] });
    jest.mocked(getPreferredProviderOrderConfig).mockResolvedValue({
      rules: [{ includes: ['test/'], providers: ['preferred-route'] }],
    });
  });

  function attempt(
    providerId: string,
    userByok: BYOKResult[] | null,
    availableBalanceMicrodollars = 2_000_000,
    isFree = false,
    providerFields: Partial<Provider> = {},
    upstreamResult?: UpstreamFetchResult,
    requestProvider: Record<string, unknown> | null = { only: ['expensive-route'] },
    freeModelCoolingDown?: boolean
  ) {
    jest.mocked(upstreamRequest).mockResolvedValue(
      (upstreamResult ?? {
        type: 'success',
        response: jsonResponse(200, { ok: true }),
      }) as never
    );
    return sendUpstreamAttempt({
      dataRegion: null,
      upstreamDurationBudgetMs,
      providerContext: {
        provider: { type: providerId, ...providerFields },
        userByok,
        isFree,
        ...(freeModelCoolingDown === undefined ? {} : { freeModelCoolingDown }),
      } as never,
      requestedModel: model.id,
      request: {
        kind: 'chat_completions',
        body: {
          model: model.id,
          messages: [{ role: 'user', content: 'Evidence' }],
          max_tokens: 64,
          stream: false,
          ...(requestProvider ? { provider: requestProvider } : {}),
        },
      } as never,
      fraudHeaders: {} as never,
      userId: 'test-user',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
      costLimit: { maximumMicrodollars: '500', availableBalanceMicrodollars },
    });
  }

  it('skips clearing a Claude refusal on success when routing read no stored refusal', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-06-01T00:00:00Z';
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: profileId,
      created_by: user.id,
      status: 'connected',
      connected_at: connectedAt,
    });
    const rowVersion = async () => {
      const { rows } = await db.execute<{ xmin: string }>(sql`
        SELECT xmin::text AS xmin
        FROM claude_billing_connections
        WHERE user_profile_id = ${profileId}
      `);
      return rows[0]?.xmin;
    };
    const before = await rowVersion();
    const clear = jest.mocked(claudeBillingStore.clearClaudeBillingRefusal);
    clear.mockClear();
    jest.mocked(after).mockClear();
    const result = await attempt('claude-billing', null, 0, false, {
      claudeBillingUserProfileId: profileId,
      claudeBillingConnectedAt: connectedAt,
      claudeBillingHasRefusal: false,
    });
    expect(result.type).toBe('success');
    const task = jest.mocked(after).mock.calls[0]?.[0];
    if (typeof task !== 'function') throw new Error('Missing deferred connection update');
    await task();
    expect(clear).not.toHaveBeenCalled();
    expect(await rowVersion()).toBe(before);
  });

  it('clears a recorded Claude refusal on success and preserves updated_at', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-06-01T00:00:00Z';
    const [inserted] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: user.id,
        user_profile_id: profileId,
        created_by: user.id,
        status: 'connected',
        connected_at: connectedAt,
        last_refusal_code: 'permission_error',
        last_refusal_at: '2026-06-01T00:00:00Z',
      })
      .returning({ updated_at: claude_billing_connections.updated_at });
    const clear = jest.mocked(claudeBillingStore.clearClaudeBillingRefusal);
    clear.mockClear();
    jest.mocked(after).mockClear();
    const result = await attempt('claude-billing', null, 0, false, {
      claudeBillingUserProfileId: profileId,
      claudeBillingConnectedAt: connectedAt,
      claudeBillingHasRefusal: true,
    });
    expect(result.type).toBe('success');
    const task = jest.mocked(after).mock.calls[0]?.[0];
    if (typeof task !== 'function') throw new Error('Missing deferred connection update');
    await task();
    expect(clear).toHaveBeenCalledTimes(1);
    const [row] = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.user_profile_id, profileId));
    expect(row).toMatchObject({
      last_refusal_code: null,
      last_refusal_at: null,
      updated_at: inserted.updated_at,
    });
  });

  it('serves a connected customer without applying a Kilo debit limit to the external bill', async () => {
    jest
      .mocked(applyProviderSpecificLogic)
      .mockImplementationOnce(async ({ requestToMutate: request }) => {
        Object.assign(request.body, {
          billing_policy: { type: 'billing_policy', bill_to: 'user_profile' },
        });
      });
    const result = await attempt('claude-billing', null, 0);
    expect(result.type).toBe('success');
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
  });

  it('refuses a managed Vercel route the quoted ceiling cannot cover', async () => {
    const result = await attempt('vercel', null);

    expect(result.type).toBe('error');
    if (result.type === 'error') {
      expect(result.response.status).toBe(402);
      await expect(result.response.json()).resolves.toEqual({
        error: 'Bounded spending requires a provider that can enforce it',
      });
    }
    expect(upstreamRequest).not.toHaveBeenCalled();
  });

  it('applies no debit limit to a free route, which Kilo never debits', async () => {
    const result = await attempt('vercel', null, 0, true);

    expect(result.type).toBe('success');
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
  });

  it('fails a cooled free gateway route fast without calling upstream', async () => {
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValueOnce(true);

    const result = await attempt('openrouter', null, 0, true);

    expect(isFreeModelUpstreamCoolingDown).toHaveBeenCalledWith(model.id, 'openrouter');
    expect(upstreamRequest).not.toHaveBeenCalled();
    expect(recordFreeModelUpstream503).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'error', notInvoked: true });
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
  });

  it('skips the Redis cooldown read when routing already found the free route healthy', async () => {
    const result = await attempt('vercel', null, 0, true, {}, undefined, null, false);

    expect(result.type).toBe('success');
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
  });

  it('fails fast when routing already found the free route cooling without another Redis read', async () => {
    const result = await attempt('vercel', null, 0, true, {}, undefined, null, true);

    expect(result).toMatchObject({ type: 'error', notInvoked: true });
    if (result.type !== 'error') throw new Error('expected an error result');
    expect(result.response.status).toBe(503);
    expect(upstreamRequest).not.toHaveBeenCalled();
    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
  });

  const nonFreeRows: ReadonlyArray<[string, string, BYOKResult[] | null, boolean]> = [
    ['paid', 'openrouter', null, false],
    ['BYOK', 'openrouter', [{ decryptedAPIKey: 'key', providerId: 'openrouter' }], true],
  ];
  it.each(nonFreeRows)(
    'does not consult or update the free cooldown for a %s route',
    async (_, providerId, userByok, isFree) => {
      const result = await attempt(providerId, userByok, 2_000_000, isFree, {}, undefined, null);

      expect(result.type).toBe('success');
      expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
      expect(recordFreeModelUpstream503).not.toHaveBeenCalled();
      expect(upstreamRequest).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['openrouter', 'vercel'] as const)(
    'records an upstream 503 strike for a free Kilo %s gateway route',
    async providerId => {
      const result = await attempt(
        providerId,
        null,
        0,
        true,
        {},
        {
          type: 'success',
          response: jsonResponse(503, { error: { message: 'No available provider' } }),
        },
        null
      );

      expect(result.type).toBe('success');
      expect(recordFreeModelUpstream503).toHaveBeenCalledWith(model.id, providerId);
    }
  );

  const callerRestrictionRows: ReadonlyArray<[string, Record<string, unknown>]> = [
    ['only', { only: ['caller-provider'] }],
    ['ignore', { ignore: ['caller-provider'] }],
    ['zdr', { zdr: true }],
    ['data_collection deny', { data_collection: 'deny' }],
    ['allow_fallbacks false', { allow_fallbacks: false }],
    ['require_parameters', { require_parameters: true }],
    ['max_price', { max_price: { prompt: 0.1 } }],
    ['quantizations', { quantizations: ['fp8'] }],
  ];
  it.each(callerRestrictionRows)(
    'does not record a strike for a 503 with caller provider %s restriction',
    async (_, providerConfig) => {
      const result = await attempt(
        'openrouter',
        null,
        0,
        true,
        {},
        {
          type: 'success',
          response: jsonResponse(503, { error: { message: 'No available provider' } }),
        },
        providerConfig
      );

      expect(result.type).toBe('success');
      expect(recordFreeModelUpstream503).not.toHaveBeenCalled();
    }
  );

  it('still records a strike when provider carries only permissive default values', async () => {
    const result = await attempt(
      'openrouter',
      null,
      0,
      true,
      {},
      {
        type: 'success',
        response: jsonResponse(503, { error: { message: 'Service unavailable' } }),
      },
      {
        data_collection: 'allow',
        zdr: false,
        allow_fallbacks: true,
        require_parameters: false,
        only: [],
        ignore: [],
      }
    );

    expect(result.type).toBe('success');
    expect(recordFreeModelUpstream503).toHaveBeenCalledWith(model.id, 'openrouter');
  });

  it('does not record a strike for a gateway-generated fetch failure 503', async () => {
    const result = await attempt(
      'openrouter',
      null,
      0,
      true,
      {},
      {
        type: 'error',
        response: jsonResponse(503, { error: 'upstream unreachable' }) as never,
        fetchFailure: { timedOut: true },
      },
      null
    );

    expect(result.type).toBe('error');
    expect(recordFreeModelUpstream503).not.toHaveBeenCalled();
  });

  it('does not record a global strike for a region-pinned free Vercel 503', async () => {
    jest.mocked(upstreamRequest).mockResolvedValueOnce({
      type: 'success',
      response: jsonResponse(503, { error: { message: 'Regional capacity exhausted' } }),
    });

    const result = await sendUpstreamAttempt({
      upstreamDurationBudgetMs,
      providerContext: {
        provider: { type: 'vercel' },
        userByok: null,
        isFree: true,
      } as never,
      requestedModel: 'vendor/model:free',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'vendor/model:free',
          messages: [{ role: 'user', content: 'Hi' }],
          stream: false,
        },
      } as never,
      fraudHeaders: {} as never,
      userId: 'test-user',
      organizationId: 'org-eu',
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
      dataRegion: 'eu',
    });

    expect(result.type).toBe('success');
    expect(recordFreeModelUpstream503).not.toHaveBeenCalled();
  });

  const paidRows: ReadonlyArray<[string, string, BYOKResult[] | null, boolean]> = [
    ['paid', 'openrouter', null, false],
    ['BYOK', 'vercel', [{ decryptedAPIKey: 'key', providerId: 'openrouter' }], true],
  ];
  it.each(paidRows)(
    'does not record an upstream 503 for a %s route',
    async (_, providerId, userByok, isFree) => {
      const result = await attempt(
        providerId,
        userByok,
        2_000_000,
        isFree,
        {},
        {
          type: 'success',
          response: jsonResponse(503, { error: { message: 'No available provider' } }),
        },
        null
      );

      expect(result.type).toBe('success');
      expect(recordFreeModelUpstream503).not.toHaveBeenCalled();
    }
  );

  it('caps an OpenRouter attempt at the cheaper picker route price', async () => {
    const request = {
      kind: 'chat_completions' as const,
      body: {
        model: model.id,
        messages: [{ role: 'user', content: 'Evidence' }],
        max_tokens: 64,
        stream: false,
        provider: { only: ['expensive-route'] },
      },
    };
    jest.mocked(upstreamRequest).mockResolvedValue({
      type: 'success',
      response: jsonResponse(200, { ok: true }),
    } as never);

    const result = await sendUpstreamAttempt({
      dataRegion: null,
      upstreamDurationBudgetMs,
      providerContext: { provider: { type: 'openrouter' }, userByok: null } as never,
      requestedModel: model.id,
      request: request as never,
      fraudHeaders: {} as never,
      userId: 'test-user',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
      costLimit: { maximumMicrodollars: '500', availableBalanceMicrodollars: 2_000_000 },
    });

    expect(result.type).toBe('success');
    expect(request.body.provider).toEqual({
      only: ['expensive-route'],
      max_price: { prompt: 0.1, completion: 0.2, request: 0 },
    });
  });
});
describe('encrypted reasoning recovery', () => {
  const model = 'openai/gpt-6-luna';
  const encrypted = { type: 'reasoning.encrypted', format: 'openai-responses-v1', data: 'opaque' };
  const summary = { type: 'reasoning.summary', summary: 'summary' };
  const rejection = {
    id: 'gen-test',
    object: 'chat.completion.chunk',
    created: 123,
    model: 'unknown',
    provider: 'Google',
    choices: [],
    error: {
      code: 400,
      message: 'Could not decrypt',
      metadata: { error_type: 'invalid_request', provider_code: 'invalid_encrypted_content' },
    },
  };
  const frame = `data: ${JSON.stringify(rejection)}\n\n`;
  function stream(body: BodyInit) {
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }
  function chatRequest(): GatewayRequest {
    const assistant = {
      role: 'assistant' as const,
      content: 'answer',
      reasoning_details: [summary, encrypted],
    };
    const earlier = {
      role: 'assistant' as const,
      content: 'earlier',
      reasoning_details: [encrypted],
    };
    return {
      kind: 'chat_completions',
      body: {
        model,
        messages: [earlier, assistant, { role: 'user', content: 'continue' }],
        stream: true,
      },
    };
  }

  function attempt(
    response: Response,
    retry?: Response,
    {
      signal,
      budget = upstreamDurationBudgetMs,
      request = chatRequest(),
      provider = OPENROUTER,
    }: {
      signal?: AbortSignal;
      budget?: number;
      request?: GatewayRequest;
      provider?: Provider;
    } = {}
  ) {
    jest.mocked(isValidOpenRouterModelId).mockResolvedValue(true);
    jest.mocked(isValidVercelModelId).mockResolvedValue(true);
    jest.mocked(applyProviderSpecificLogic).mockReset();
    jest.mocked(upstreamRequest).mockReset().mockResolvedValueOnce({ type: 'success', response });
    if (retry)
      jest.mocked(upstreamRequest).mockResolvedValueOnce({ type: 'success', response: retry });
    return sendUpstreamAttempt({
      providerContext: {
        provider,
        userByok: null,
        isFree: false,
        bypassAccessCheck: false,
      },
      requestedModel: request.body.model ?? model,
      request,
      dataRegion: null,
      upstreamDurationBudgetMs: budget,
      fraudHeaders: EmptyFraudDetectionHeaders,
      userId: 'test-user',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
      signal,
    });
  }

  it('retries on the same route after processing comments, preserving summaries and the shared deadline', async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const success = stream('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    try {
      const pending = attempt(stream(readable), success);
      await writer.write(new TextEncoder().encode(': OPENROUTER PROCESSING\n\n'));
      await jest.advanceTimersByTimeAsync(19_999);
      await writer.write(new TextEncoder().encode(frame));
      await writer.close();
      const result = await pending;
      if (result.type !== 'success') throw new Error('Expected retry response');
      expect(result.response).toBe(success);
    } finally {
      jest.useRealTimers();
    }
    expect(applyProviderSpecificLogic).toHaveBeenCalledTimes(1);
    expect(upstreamRequest).toHaveBeenCalledTimes(2);
    const [[first], [retry]] = jest.mocked(upstreamRequest).mock.calls;
    expect(retry.provider).toBe(first.provider);
    expect(retry.durationBudgetMs).toBe(upstreamDurationBudgetMs - 19_999);
    expect(retry.request.body).toEqual({
      model,
      stream: true,
      messages: [
        { role: 'assistant', content: 'earlier' },
        { role: 'assistant', content: 'answer', reasoning_details: [summary] },
        { role: 'user', content: 'continue' },
      ],
    });
  });

  it('returns a second rejection without retrying again', async () => {
    const second = stream(frame);
    const result = await attempt(jsonResponse(400, { error: rejection.error }), second);
    if (result.type !== 'success') throw new Error('Expected retry response');
    expect(result.response).toBe(second);
    expect(upstreamRequest).toHaveBeenCalledTimes(2);
  });

  it('does not resend when the client disconnects during processing', async () => {
    const abort = new AbortController();
    const pending = attempt(
      stream(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(': OPENROUTER PROCESSING\n\n'));
            setImmediate(() => {
              abort.abort();
              controller.enqueue(new TextEncoder().encode(frame));
              controller.close();
            });
          },
        })
      ),
      undefined,
      { signal: abort.signal }
    );
    await pending;
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
  });

  const nativeError = {
    code: 'invalid_encrypted_content',
    type: 'invalid_request_error',
    param: 'input[1]',
    message: 'untrusted upstream text',
  };
  const bedrockError = {
    ...nativeError,
    code: 'validation_error',
    message: 'invalid encrypted reasoning',
    param: null,
  };
  function wrappedError(error: typeof nativeError | typeof bedrockError, status = 400) {
    const raw = JSON.stringify({ error });
    const message = 'Provider returned error';
    const provider_name = error.code === 'validation_error' ? 'Amazon Bedrock' : 'Google';
    return {
      user_id: 'test',
      error: {
        code: status,
        message,
        metadata: {
          provider_name,
          is_byok: false,
          provider_error_code: status === 404 ? '404' : error.code,
          raw: status === 404 ? JSON.stringify({ error: { code: 404, status: 'NOT_FOUND' } }) : raw,
          previous_errors: [{ code: 400, message, provider_name, raw }],
        },
      },
    };
  }

  const earlierFailure = { code: 503, message: 'Unavailable', provider_name: 'Other', raw: '' };
  const afterFallback = wrappedError(nativeError);
  afterFallback.error.metadata.previous_errors.unshift(earlierFailure);
  const mixedLookup = wrappedError(nativeError, 404);
  mixedLookup.error.metadata.previous_errors.unshift(earlierFailure);

  it.each([
    ['provider_error_code', wrappedError(nativeError)],
    [
      'native error with extra diagnostics',
      { error: { ...nativeError, request_id: 'req', details: { region: 'test' } } },
    ],
    [
      'router error without incidental provider fields',
      {
        error: {
          code: 400,
          request_id: 'req',
          metadata: { provider_code: nativeError.code, routing: { attempt: 1 } },
        },
      },
    ],
    [
      'masked rejection with extra diagnostics on each attempt',
      {
        error: {
          code: 404,
          metadata: {
            provider_error_code: '404',
            trace_id: 'trace',
            previous_errors: [
              {
                code: 400,
                attempt: 1,
                raw: JSON.stringify({ error: { ...bedrockError, region: 'test' } }),
              },
            ],
          },
        },
      },
    ],
    ['a rejection following an unrelated provider failure', afterFallback],
    [
      'a specific provider_code alongside a generic provider_error_code',
      {
        error: {
          code: 400,
          message: 'Provider returned error',
          metadata: { provider_code: nativeError.code, provider_error_code: 'validation_error' },
        },
      },
    ],
    ['Bedrock validation diagnostic', wrappedError(bedrockError)],
    ['previous rejection masked by a lookup failure', wrappedError(nativeError, 404)],
  ] as const)('repairs image history after %s', async (_, body) => {
    const image = {
      type: 'image_url' as const,
      image_url: { url: 'https://example.org/image.png' },
    };
    const request = chatRequest();
    if (request.kind !== 'chat_completions') throw new Error('Expected chat request');
    request.body.messages.unshift({ role: 'user', content: [image] });
    const success = stream('data: [DONE]\n\n');
    const result = await attempt(jsonResponse(body.error.code === 404 ? 404 : 400, body), success, {
      request,
    });
    if (result.type !== 'success') throw new Error('Expected retry response');
    expect(upstreamRequest).toHaveBeenCalledTimes(2);
    expect(result.response).toBe(success);
    expect(request.body.messages[0]).toEqual({ role: 'user', content: [image] });
    expect(request.body.messages[1]).not.toHaveProperty('reasoning_details');
  });

  it.each([
    mixedLookup,
    {
      error: {
        code: 400,
        message: 'Rejected',
        metadata: { provider_code: nativeError.code, cost: 0.01 },
      },
    },
    {
      error: {
        code: 404,
        metadata: {
          provider_error_code: '404',
          previous_errors: [
            { code: 400, raw: JSON.stringify({ error: nativeError, usage: { input_tokens: 1 } }) },
          ],
        },
      },
    },
    wrappedError({ ...bedrockError, message: 'invalid input' }),
    wrappedError({ ...bedrockError, message: 'invalid input' }, 404),
    {
      error: {
        code: 404,
        message: 'No model',
        metadata: { provider_error_code: '404', previous_errors: [] },
      },
    },
    {
      error: {
        code: 400,
        message: 'invalid encrypted reasoning',
        metadata: { provider_error_code: 'other' },
      },
    },
  ])('preserves unrelated validation and lookup errors (case %#)', async body => {
    const response = jsonResponse(body.error.code, body);
    await attempt(response);
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual(body);
  });

  it('keeps the known error when too little time remains to retry', async () => {
    const response = jsonResponse(400, wrappedError(nativeError));
    await attempt(response, undefined, { budget: 500 });
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual(wrappedError(nativeError));
  });
  const compact = { type: 'compaction' as const, encrypted_content: 'preserve', id: 'compact' };
  const prompt = { role: 'user', content: 'private input' } as const;
  const tool = {
    type: 'function_call',
    call_id: 'call',
    name: 'example',
    arguments: '{}',
  } as const;
  const output = { type: 'function_call_output', call_id: 'call', output: 'result' } as const;
  function responsesRequest(): GatewayRequest {
    return {
      kind: 'responses',
      body: {
        model: 'custom/alias',
        stream: true,
        input: [
          compact,
          prompt,
          { type: 'reasoning', id: 'rs_test', encrypted_content: 'opaque', summary: [] },
          tool,
          output,
        ],
      },
    };
  }

  it.each([
    ['Vercel HTTP 400', VERCEL_AI_GATEWAY, () => jsonResponse(400, { error: nativeError })],
    [
      'native validation failure',
      VERCEL_AI_GATEWAY,
      () => jsonResponse(400, { error: bedrockError }),
    ],
    ['wrapped validation failure', OPENROUTER, () => jsonResponse(400, wrappedError(bedrockError))],
    ['masked rejection', OPENROUTER, () => jsonResponse(404, wrappedError(nativeError, 404))],
    [
      'unsequenced gateway SSE',
      OPENROUTER,
      () =>
        stream(
          `event: error\ndata: ${JSON.stringify({ error: rejection.error })}\n\ndata: [DONE]\n\n`
        ),
    ],
    [
      'direct SSE',
      { ...OPENROUTER, type: 'direct-byok' },
      () =>
        stream(
          `event: error\ndata: ${JSON.stringify({ type: 'error', sequence_number: 0, code: nativeError.code, param: nativeError.param, message: nativeError.message })}\n\n`
        ),
    ],
    [
      'ChatGPT SSE',
      { ...OPENROUTER, type: 'openai-chatgpt' },
      () =>
        stream(
          `data: ${JSON.stringify({ type: 'error', sequence_number: 0, error: { ...nativeError, request_id: 'req' } })}\n\n`
        ),
    ],
  ] as const)(
    'recovers Responses on %s and logs only safe metadata',
    async (_, provider, reject) => {
      const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const success = stream('data: [DONE]\n\n');
        const result = await attempt(reject(), success, { request: responsesRequest(), provider });
        if (result.type !== 'success') throw new Error('Expected retry response');
        expect(result.response).toBe(success);
        expect(jest.mocked(upstreamRequest).mock.calls[1][0].request.body).toMatchObject({
          input: [compact, prompt, tool, output],
        });
        expect(log).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Stripped'), {
          providerType: provider.type,
          apiKind: 'responses',
          code: nativeError.code,
          removed: 1,
          vercelRequestId: undefined,
        });
      } finally {
        log.mockRestore();
      }
    }
  );

  it('handles native chat errors on other providers without a model or format label', async () => {
    const assistant = {
      role: 'assistant' as const,
      content: 'kept',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }],
    };
    const request = {
      kind: 'chat_completions',
      body: { model: 'custom/alias', messages: [assistant, prompt] },
    } satisfies GatewayRequest;
    await attempt(jsonResponse(400, { error: nativeError }), jsonResponse(200, {}), {
      request,
      provider: VERCEL_AI_GATEWAY,
    });
    expect(upstreamRequest).toHaveBeenCalledTimes(2);
    expect(request.body.messages).toEqual([{ role: 'assistant', content: 'kept' }, prompt]);
  });

  it('does not retry for a compaction item without encrypted reasoning', async () => {
    const request = {
      kind: 'responses',
      body: { model, input: [compact, prompt] },
    } satisfies GatewayRequest;
    const response = jsonResponse(400, { error: nativeError });
    await attempt(response, undefined, { request });
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
    expect(request.body.input).toEqual([compact, prompt]);
    expect(await response.json()).toEqual({ error: nativeError });
  });

  it('hands off the first output immediately without waiting for the rest of the stream', async () => {
    const output = 'data: {"type":"response.output_item.added"}\n\n';
    const body = new TransformStream<Uint8Array, Uint8Array>();
    const writer = body.writable.getWriter();
    const response = stream(body.readable);
    const pending = attempt(response, undefined, { request: responsesRequest() });
    await writer.write(new TextEncoder().encode(output));
    const result = await pending;
    if (result.type !== 'success') throw new Error('Expected original response');
    expect(result.response).toBe(response);
    await writer.close();
    expect(await response.text()).toBe(output);
  });

  it.each([
    'data: {"choices":[{"delta":{"content":"started"}}]}\n\n' + frame,
    frame + 'data: {"usage":{"prompt_tokens":1}}\n\n',
    `data: ${JSON.stringify({ ...rejection, usage: { prompt_tokens: 1 } })}\n\n`,
    `data: ${JSON.stringify({ error: { ...nativeError, details: { usage: { input_tokens: 1 } } } })}\n\n`,
    `data: ${JSON.stringify({ error: { ...nativeError, output: ['generated'] } })}\n\n`,
    `data: ${JSON.stringify({ ...rejection, unexpected: 'unknown stream field' })}\n\n`,
    `data: ${JSON.stringify({ type: 'error', code: nativeError.code, message: 'Rejected', usage: {} })}\n\n`,
    frame.replace('invalid_encrypted_content', 'context_length_exceeded'),
  ])('preserves unrelated or possibly billable streams (case %#)', async body => {
    const result = await attempt(stream(body));
    expect(upstreamRequest).toHaveBeenCalledTimes(1);
    if (result.type !== 'success') throw new Error('Expected upstream response');
    expect(await result.response.text()).toBe(body);
  });
});

describe('upstream model catalog validation', () => {
  type AttemptInput = Parameters<typeof sendUpstreamAttempt>[0];
  const canonicalModels = new Set([
    'qwen/qwen3-coder',
    'z-ai/glm-5',
    'mistralai/mistral-small',
    'x-ai/grok-4',
    'bytedance-seed/seed-2.0',
    'openai/gpt-4o',
    '~deepseek/deepseek-pro-latest',
  ]);
  const vercelModels = new Set([...canonicalModels, 'qwen/qwen3.5-flash']);
  vercelModels.delete('openai/gpt-4o');

  function catalogCheck(providerId: 'openrouter' | 'vercel') {
    return jest.mocked(providerId === 'vercel' ? isValidVercelModelId : isValidOpenRouterModelId);
  }

  beforeEach(() => {
    jest.mocked(isValidOpenRouterModelId).mockReset();
    jest
      .mocked(isValidOpenRouterModelId)
      .mockImplementation(async model => canonicalModels.has(model));
    jest.mocked(isValidVercelModelId).mockReset();
    jest.mocked(isValidVercelModelId).mockImplementation(async model => vercelModels.has(model));
    jest.mocked(applyProviderSpecificLogic).mockReset();
    jest.mocked(upstreamRequest).mockReset();
    jest.mocked(upstreamRequest).mockResolvedValue({
      type: 'success',
      response: jsonResponse(200, { ok: true }),
    });
  });

  function attempt({
    providerId = 'vercel',
    requestedModel,
    wireModel,
    kind = 'chat_completions',
    userByok = null,
  }: {
    providerId?: AttemptInput['providerContext']['provider']['type'];
    requestedModel: string;
    wireModel: string;
    kind?: Exclude<AttemptInput['request']['kind'], 'generate_content'>;
    userByok?: BYOKResult[] | null;
  }) {
    const request: AttemptInput['request'] =
      kind === 'responses'
        ? { kind, body: { model: requestedModel, input: 'Evidence' } }
        : {
            kind,
            body: {
              model: requestedModel,
              messages: [{ role: 'user', content: 'Evidence' }],
              max_tokens: 64,
            },
          };
    jest
      .mocked(applyProviderSpecificLogic)
      .mockImplementation(async ({ requestToMutate: request }) => {
        request.body.model = wireModel;
      });
    return sendUpstreamAttempt({
      dataRegion: null,
      upstreamDurationBudgetMs,
      providerContext: {
        provider: { type: providerId },
        userByok,
      } as AttemptInput['providerContext'],
      requestedModel,
      request,
      fraudHeaders: EmptyFraudDetectionHeaders,
      userId: 'test-user',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
    });
  }

  describe.each(['chat_completions', 'responses', 'messages'] as const)('%s', kind => {
    describe.each(['openrouter', 'vercel'] as const)('%s', providerId => {
      const byokProviderId = providerId === 'vercel' ? 'vercel-ai-gateway' : providerId;

      const otherProviderId = providerId === 'vercel' ? 'openrouter' : 'vercel';

      it.each([false, true])('blocks a model its gateway does not list (BYOK: %s)', async byok => {
        const result = await attempt({
          providerId,
          requestedModel: 'qwen/not-in-catalog',
          wireModel: 'openai/gpt-4o',
          kind,
          userByok: byok ? [{ providerId: byokProviderId, decryptedAPIKey: 'test-key' }] : null,
        });

        expect(result).toEqual({ type: 'unknown-gateway-model' });
        expect(catalogCheck(providerId).mock.calls).toEqual([['qwen/not-in-catalog']]);
        expect(catalogCheck(otherProviderId)).not.toHaveBeenCalled();
        expect(applyProviderSpecificLogic).not.toHaveBeenCalled();
        expect(upstreamRequest).not.toHaveBeenCalled();
      });

      it.each([false, true])('sends a model its gateway lists (BYOK: %s)', async byok => {
        const result = await attempt({
          providerId,
          requestedModel: 'qwen/qwen3-coder',
          wireModel: 'alibaba/qwen3-coder',
          kind,
          userByok: byok ? [{ providerId: byokProviderId, decryptedAPIKey: 'test-key' }] : null,
        });

        expect(result.type).toBe('success');
        expect(catalogCheck(providerId).mock.calls).toEqual([['qwen/qwen3-coder']]);
        expect(catalogCheck(otherProviderId)).not.toHaveBeenCalled();
        expect(upstreamRequest).toHaveBeenCalledTimes(1);
        expect(upstreamRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            request: expect.objectContaining({
              kind,
              body: expect.objectContaining({
                model: 'alibaba/qwen3-coder',
              }),
            }),
          })
        );
      });
    });
  });

  it.each(['openrouter', 'vercel'] as const)(
    '%s awaits ID validation before transforming the request',
    async providerId => {
      const validity = Promise.withResolvers<boolean>();
      catalogCheck(providerId).mockReturnValueOnce(validity.promise);

      const result = attempt({
        providerId,
        requestedModel: 'qwen/qwen3-coder',
        wireModel: 'alibaba/qwen3-coder',
      });

      expect(applyProviderSpecificLogic).not.toHaveBeenCalled();
      validity.resolve(true);

      expect((await result).type).toBe('success');
      expect(applyProviderSpecificLogic).toHaveBeenCalledTimes(1);
      expect(upstreamRequest).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['z-ai/glm-5', 'zai/glm-5'],
    ['mistralai/mistral-small', 'mistral/mistral-small'],
    ['x-ai/grok-4', 'spacexai/grok-4'],
    ['bytedance-seed/seed-2.0', 'bytedance/seed-2.0'],
    ['openai/gpt-4o', 'override/custom-deployment'],
    ['~deepseek/deepseek-pro-latest', 'deepseek/deepseek-v4-pro-0813'],
  ])(
    'checks %s against the Vercel catalog before sending wire ID %s',
    async (requestedModel, wireModel) => {
      vercelModels.add('openai/gpt-4o');
      const result = await attempt({ requestedModel, wireModel });
      vercelModels.delete('openai/gpt-4o');

      expect(result.type).toBe('success');
      expect(jest.mocked(isValidVercelModelId).mock.calls).toEqual([[requestedModel]]);
      expect(isValidOpenRouterModelId).not.toHaveBeenCalled();
      expect(upstreamRequest).toHaveBeenCalledTimes(1);
      expect(upstreamRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({
            body: expect.objectContaining({ model: wireModel }),
          }),
          durationBudgetMs: upstreamDurationBudgetMs,
        })
      );
    }
  );

  it.each(['openrouter', 'vercel'] as const)(
    '%s skips catalog validation for the auto small free model',
    async providerId => {
      jest.mocked(isValidOpenRouterModelId).mockResolvedValue(false);
      jest.mocked(isValidVercelModelId).mockResolvedValue(false);
      const result = await attempt({
        providerId,
        requestedModel: AUTO_SMALL_TARGET_MODELS.free,
        wireModel: AUTO_SMALL_FREE_MODEL_UPSTREAM_ID,
      });

      expect(result.type).toBe('success');
      expect(isValidOpenRouterModelId).not.toHaveBeenCalled();
      expect(isValidVercelModelId).not.toHaveBeenCalled();
      expect(upstreamRequest).toHaveBeenCalledTimes(1);
      expect(upstreamRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({
            body: expect.objectContaining({ model: AUTO_SMALL_FREE_MODEL_UPSTREAM_ID }),
          }),
        })
      );
    }
  );

  it.each([
    ['qwen/qwen3.5-flash', 'vercel', 'success'],
    ['qwen/qwen3.5-flash', 'openrouter', 'unknown-gateway-model'],
    ['openai/gpt-4o', 'openrouter', 'success'],
    ['openai/gpt-4o', 'vercel', 'unknown-gateway-model'],
  ] as const)('checks %s against the %s catalog only', async (requestedModel, providerId, type) => {
    const result = await attempt({ providerId, requestedModel, wireModel: requestedModel });

    expect(result.type).toBe(type);
  });

  it.each(['direct-byok', 'custom', 'custom-public', 'partner', 'dev-tools'] as const)(
    'does not validate %s models against a gateway catalog',
    async providerId => {
      const result = await attempt({
        providerId,
        requestedModel: 'not-in-catalog',
        wireModel: 'provider-specific-model',
      });

      expect(result.type).toBe('success');
      expect(isValidOpenRouterModelId).not.toHaveBeenCalled();
      expect(isValidVercelModelId).not.toHaveBeenCalled();
      expect(upstreamRequest).toHaveBeenCalledTimes(1);
    }
  );
});
describe('sendUpstreamAttempt with a ChatGPT connection (real database)', () => {
  let owner: OpenAiChatGptOwner;
  let credentialKeyId: string;
  const kms = useFakeByokKms();

  beforeEach(async () => {
    const user = await insertTestUser({
      google_user_email: `upstream-attempt-${randomUUID()}@example.com`,
    });
    owner = { kiloUserId: user.id, organizationId: null };
    ({ credentialKeyId } = await saveOpenAiChatGptConnection(
      owner,
      {
        access_token: ACCESS_TOKEN,
        refresh_token: 'refresh',
        expires_at: 1_800_000_000,
        issuer: 'https://auth.openai.com',
        client_id: 'client-id',
        subject: 'subject',
        connected_at: '2026-10-05T00:00:00.000Z',
        status: 'connected',
      },
      user.id
    ));
    // The real transform puts the delegated token in this header.
    jest.mocked(applyProviderSpecificLogic).mockImplementation(async ({ extraHeaders }) => {
      extraHeaders[OPENAI_ON_BEHALF_OF_TOKEN_HEADER] = ACCESS_TOKEN;
    });
  });

  async function send(
    response: Response,
    {
      stream = false,
      hasFailoverRoute = stream,
      budget = upstreamDurationBudgetMs,
      input = [],
    }: {
      stream?: boolean;
      hasFailoverRoute?: boolean;
      budget?: number;
      input?: Extract<GatewayRequest, { kind: 'responses' }>['body']['input'];
    } = {}
  ) {
    jest.mocked(upstreamRequest).mockResolvedValue({ type: 'success', response } as never);
    return sendUpstreamAttempt({
      dataRegion: null,
      upstreamDurationBudgetMs: budget,
      hasFailoverRoute,
      providerContext: {
        provider: {
          type: 'openai-chatgpt',
          chatGptOwner: owner,
          chatGptCredentialKeyId: credentialKeyId,
        },
        userByok: null,
      } as never,
      requestedModel: 'openai/gpt-6.1-sol',
      request: { kind: 'responses', body: { model: 'gpt-6.1-sol', stream, input } },
      fraudHeaders: {} as never,
      userId: owner.kiloUserId as string,
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
    });
  }

  it('marks the connection errored when OpenAI refuses the account, and passes the 403 on', async () => {
    const result = await send(
      jsonResponse(403, {
        error: {
          message: 'The ChatGPT user is not eligible for subscription sharing.',
          code: 'subscription_sharing_user_not_eligible',
        },
      })
    );

    expect(result.type === 'success' && result.response.status).toBe(403);
    const stored = await getOpenAiChatGptStoredConnection(owner);
    expect(stored?.isEnabled).toBe(true);
    expect(stored?.connection).toMatchObject({
      status: 'error',
      error_message: OPENAI_CHATGPT_NOT_ELIGIBLE_MESSAGE,
    });
  });

  it('passes the 403 on and still clears the refused credential when the KMS service cannot create a data key', async () => {
    kms.fail('/data-key');

    const result = await send(
      jsonResponse(403, {
        error: {
          message: 'The ChatGPT user is not eligible for subscription sharing.',
          code: 'subscription_sharing_user_not_eligible',
        },
      })
    );

    expect(result.type === 'success' && result.response.status).toBe(403);
    // The refusal cannot be sealed, so the refused credential is cleared. The row stays enabled,
    // so routing refuses it as not connected instead of reading no connection at all.
    const rows = await db
      .select({
        isEnabled: openai_chatgpt_connections.is_enabled,
        envelope: openai_chatgpt_connections.encrypted_connection_envelope,
      })
      .from(openai_chatgpt_connections)
      .where(eq(openai_chatgpt_connections.kilo_user_id, owner.kiloUserId as string));
    expect(rows).toEqual([{ isEnabled: true, envelope: null }]);
    await expect(getOpenAiChatGptStoredConnection(owner)).resolves.toBeNull();
    await expect(readOpenAiChatGptStoredConnection(owner)).resolves.toEqual({ kind: 'invalid' });
  });

  it('clears the refused credential by its key id when the KMS service cannot open it', async () => {
    kms.fail('/decrypt');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await send(
      jsonResponse(403, {
        error: {
          message: 'The ChatGPT user is not eligible for subscription sharing.',
          code: 'subscription_sharing_user_not_eligible',
        },
      })
    ).finally(() => consoleError.mockRestore());

    expect(result.type === 'success' && result.response.status).toBe(403);
    const rows = await db
      .select({
        isEnabled: openai_chatgpt_connections.is_enabled,
        envelope: openai_chatgpt_connections.encrypted_connection_envelope,
      })
      .from(openai_chatgpt_connections)
      .where(eq(openai_chatgpt_connections.kilo_user_id, owner.kiloUserId as string));
    expect(rows).toEqual([{ isEnabled: true, envelope: null }]);
  });

  it('keeps the connection on another 403', async () => {
    await send(jsonResponse(403, { error: { code: 'subscription_sharing_route_not_supported' } }));

    const stored = await getOpenAiChatGptStoredConnection(owner);
    expect(stored?.isEnabled).toBe(true);
    expect(stored?.connection.status).toBe('connected');
  });

  const RECONNECTED_TOKEN = 'reconnected-access-token';

  // OpenAI's body for an invalidated delegated token, served as text/plain.
  function tokenRevokedResponse(): Response {
    return new Response(
      JSON.stringify({
        error: {
          message: 'Encountered invalidated oauth token for user, failing request',
          type: null,
          code: 'token_revoked',
          param: null,
        },
        status: 401,
      }),
      { status: 401, headers: { 'content-type': 'text/plain' } }
    );
  }

  it('drops the revoked token set and asks for a reconnect when OpenAI revokes the token, and passes the 401 on', async () => {
    const result = await send(tokenRevokedResponse());

    expect(result.type === 'success' && result.response.status).toBe(401);
    const stored = await getOpenAiChatGptStoredConnection(owner);
    // The row stays enabled, so routing answers every later request with a reconnect
    // instead of sending the revoked token again.
    expect(stored?.isEnabled).toBe(true);
    expect(stored?.connection).toMatchObject({
      status: 'error',
      error_message: OPENAI_CHATGPT_RECONNECT_MESSAGE,
      access_token: '',
      expires_at: 0,
    });
    expect(stored?.connection.refresh_token).toBeUndefined();
  });

  it('leaves a refreshed credential alone when the revocation names the replaced one', async () => {
    // A refresh rotated the token while a request on the previous one was in flight.
    await saveOpenAiChatGptConnection(
      owner,
      {
        access_token: RECONNECTED_TOKEN,
        refresh_token: 'rotated-refresh',
        expires_at: 1_800_000_000,
        issuer: 'https://auth.openai.com',
        client_id: 'client-id',
        subject: 'subject',
        connected_at: '2026-10-05T00:00:00.000Z',
        status: 'connected',
      },
      owner.kiloUserId as string
    );

    await send(tokenRevokedResponse());

    const stored = await getOpenAiChatGptStoredConnection(owner);
    expect(stored?.connection).toMatchObject({
      status: 'connected',
      access_token: RECONNECTED_TOKEN,
      refresh_token: 'rotated-refresh',
    });
  });

  it.each([
    {
      name: 'a 401 with another code',
      response: () => jsonResponse(401, { error: { code: 'subscription_sharing_invalid_user' } }),
    },
    {
      name: 'a direct-admission 401 without an error code',
      response: () => jsonResponse(401, { detail: 'Signed identity was not accepted' }),
    },
    {
      name: 'a 500 that names token_revoked',
      response: () => jsonResponse(500, { error: { code: 'token_revoked' } }),
    },
  ])('keeps the connection on $name and passes it on', async ({ response }) => {
    const upstream = response();
    const result = await send(upstream);

    expect(result.type === 'success' && result.response.status).toBe(upstream.status);
    const stored = await getOpenAiChatGptStoredConnection(owner);
    expect(stored?.isEnabled).toBe(true);
    expect(stored?.connection).toMatchObject({ status: 'connected', access_token: ACCESS_TOKEN });
  });

  function usageLimitResponse(): Response {
    return jsonResponse(429, {
      error: {
        message: 'The app usage limit for this account was exceeded.',
        code: 'subscription_sharing_usage_limit_exceeded',
      },
    });
  }

  it('records a plan limit on the connection that served the request', async () => {
    const result = await send(usageLimitResponse());

    expect(result.type === 'success' && result.response.status).toBe(429);
    await expect(readOpenAiChatGptUsageLimit(owner)).resolves.toMatchObject({
      code: 'subscription_sharing_usage_limit_exceeded',
    });
  });

  it.each([
    { budget: 500, calls: 1 },
    { budget: upstreamDurationBudgetMs, calls: 2 },
  ])(
    'keeps the plan notice after an encrypted refusal with a $budget ms budget',
    async ({ budget, calls }) => {
      await send(usageLimitResponse());
      jest.mocked(after).mockClear();
      const body =
        'data: {"type":"error","sequence_number":0,"code":"invalid_encrypted_content","message":"Rejected"}\n\n';
      const refusal = () =>
        new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      jest
        .mocked(upstreamRequest)
        .mockClear()
        .mockResolvedValueOnce({ type: 'success', response: refusal() });
      const result = await send(refusal(), {
        stream: true,
        budget,
        input: [{ type: 'reasoning', id: 'rs_test', encrypted_content: 'opaque', summary: [] }],
      });
      expect(upstreamRequest).toHaveBeenCalledTimes(calls);
      expect(result).not.toHaveProperty('streamErrorCode');
      if (result.type !== 'success') throw new Error('Expected a stream');
      expect(await result.response.text()).toBe(body);
      const task = jest.mocked(after).mock.calls[0]?.[0];
      if (typeof task === 'function') await task();
      await expect(readOpenAiChatGptUsageLimit(owner)).resolves.toMatchObject({
        code: 'subscription_sharing_usage_limit_exceeded',
      });
    }
  );

  it('updates the notice without holding back a final stream or authorizing a retry', async () => {
    jest.mocked(after).mockClear();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const response = new Response(readable, { headers: { 'content-type': 'text/event-stream' } });
    const result = await send(response, { stream: true, hasFailoverRoute: false });
    expect(result).not.toHaveProperty('streamErrorCode');
    const original = response.text();
    const body =
      'event: error\ndata: {"type":"error","sequence_number":0,"code":"usage_limit_reached","message":"Rejected"}\n\n';
    const writer = writable.getWriter();
    await writer.write(new TextEncoder().encode(body));
    await writer.close();
    expect(await original).toBe(body);
    const task = jest.mocked(after).mock.calls[0]?.[0];
    if (typeof task !== 'function') throw new Error('Missing deferred connection update');
    await task();
    expect(await readOpenAiChatGptUsageLimit(owner)).toMatchObject({ code: 'usage_limit_reached' });
  });

  it('keeps the notice when the final stream reports a limit outside the retry probe', async () => {
    await send(usageLimitResponse());
    jest.mocked(after).mockClear();
    const code = 'subscription_sharing_usage_limit_exceeded';
    const body =
      'data: {"type":"response.output_text.delta","delta":"partial"}\n\n' +
      `data: ${JSON.stringify({ type: 'error', error: { code, message: 'Rejected' } })}\n\n`;
    const result = await send(
      new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      { stream: true }
    );
    if (result.type !== 'success') throw new Error('Expected a stream');
    expect(await result.response.text()).toBe(body);
    result.onUsageLimit?.(code);
    expect(result).not.toHaveProperty('streamErrorCode');
    const task = jest.mocked(after).mock.calls[0]?.[0];
    if (typeof task !== 'function') throw new Error('Missing deferred connection update');
    await task();
    expect(await readOpenAiChatGptUsageLimit(owner)).toMatchObject({ code });
  });

  it('records the plan limit and reset time before failing over from HTTP 200', async () => {
    const body =
      'event: error\ndata: {"type":"error","sequence_number":0,"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Rejected","resets_in_seconds":3600}}\n\n';
    const result = await send(
      new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      { stream: true }
    );
    expect(result).toMatchObject({
      type: 'success',
      streamErrorCode: 'subscription_sharing_usage_limit_exceeded',
    });
    const limit = await readOpenAiChatGptUsageLimit(owner);
    expect(limit?.code).toBe('subscription_sharing_usage_limit_exceeded');
    expect(limit?.resetsAt).toBeTruthy();
  });

  it('leaves a reconnected row without a limit that the replaced credential reported', async () => {
    // The person reconnects while a request on the previous credential is in
    // flight; the reply for that request arrives afterwards.
    await saveOpenAiChatGptConnection(
      owner,
      {
        access_token: RECONNECTED_TOKEN,
        refresh_token: 'refresh',
        expires_at: 1_800_000_000,
        issuer: 'https://auth.openai.com',
        client_id: 'client-id',
        subject: 'subject',
        connected_at: '2026-10-05T00:00:00.000Z',
        status: 'connected',
      },
      owner.kiloUserId as string
    );

    await send(usageLimitResponse());
    await expect(readOpenAiChatGptUsageLimit(owner)).resolves.toBeNull();

    // The credential the row holds now still records its own limit.
    jest.mocked(applyProviderSpecificLogic).mockImplementation(async ({ extraHeaders }) => {
      extraHeaders[OPENAI_ON_BEHALF_OF_TOKEN_HEADER] = RECONNECTED_TOKEN;
    });
    await send(usageLimitResponse());
    await expect(readOpenAiChatGptUsageLimit(owner)).resolves.toMatchObject({
      code: 'subscription_sharing_usage_limit_exceeded',
    });
  });
});

describe('Anthropic user profile header', () => {
  beforeEach(() => {
    jest.mocked(applyProviderSpecificLogic).mockResolvedValue(undefined);
    jest.mocked(upstreamRequest).mockClear();
    jest.mocked(isValidOpenRouterModelId).mockResolvedValue(true);
    jest.mocked(isValidVercelModelId).mockResolvedValue(true);
  });

  async function sentHeaders(params: {
    providerId: string;
    userByok?: BYOKResult[] | null;
    model?: string;
    anthropicUserProfileId?: string | null;
  }) {
    jest.mocked(upstreamRequest).mockResolvedValue({
      type: 'success',
      response: jsonResponse(200, { ok: true }),
    } as never);
    const model = params.model ?? 'anthropic/claude-sonnet-4.5';
    await sendUpstreamAttempt({
      dataRegion: null,
      upstreamDurationBudgetMs,
      providerContext: {
        provider: { type: params.providerId },
        userByok: params.userByok ?? null,
      } as never,
      requestedModel: model,
      request: {
        kind: 'chat_completions',
        body: { model, messages: [{ role: 'user', content: 'Hi' }], stream: false },
      } as never,
      fraudHeaders: {} as never,
      userId: 'test-user',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
      anthropicUserProfileId:
        params.anthropicUserProfileId === undefined ? 'uprof_kilo' : params.anthropicUserProfileId,
    });
    const [call] = jest.mocked(upstreamRequest).mock.calls;
    return call?.[0].extraHeaders ?? {};
  }

  it('sends the profile on Kilo-paid Claude requests, whatever the provider', async () => {
    for (const providerId of ['openrouter', 'vercel', 'custom']) {
      jest.mocked(upstreamRequest).mockClear();
      expect((await sentHeaders({ providerId }))['anthropic-user-profile-id']).toBe('uprof_kilo');
    }
  });

  it('omits the profile on BYOK, Claude billing and ChatGPT routes', async () => {
    const byok: BYOKResult[] = [{ decryptedAPIKey: 'key', providerId: 'anthropic' }];
    expect(
      (await sentHeaders({ providerId: 'vercel', userByok: byok }))['anthropic-user-profile-id']
    ).toBeUndefined();
    jest.mocked(upstreamRequest).mockClear();
    expect(
      (await sentHeaders({ providerId: 'claude-billing' }))['anthropic-user-profile-id']
    ).toBeUndefined();
    jest.mocked(upstreamRequest).mockClear();
    expect(
      (await sentHeaders({ providerId: 'openai-chatgpt' }))['anthropic-user-profile-id']
    ).toBeUndefined();
  });

  it('omits the profile for other models and when there is none', async () => {
    expect(
      (await sentHeaders({ providerId: 'openrouter', model: 'openai/gpt-5' }))[
        'anthropic-user-profile-id'
      ]
    ).toBeUndefined();
    jest.mocked(upstreamRequest).mockClear();
    expect(
      (await sentHeaders({ providerId: 'openrouter', anthropicUserProfileId: null }))[
        'anthropic-user-profile-id'
      ]
    ).toBeUndefined();
  });

  it('returns retryable 503 with notInvoked when routing config is unavailable on cold start', async () => {
    jest
      .mocked(applyProviderSpecificLogic)
      .mockRejectedValueOnce(
        new GatewayRoutingConfigUnavailableError('preferredProviderOrderConfig')
      );
    jest.mocked(upstreamRequest).mockClear();

    const result = await sendUpstreamAttempt({
      upstreamDurationBudgetMs,
      providerContext: { provider: { type: 'openrouter' }, userByok: null } as never,
      requestedModel: 'anthropic/claude-opus-5.5',
      request: {
        kind: 'chat_completions',
        body: {
          model: 'anthropic/claude-opus-5.5',
          messages: [{ role: 'user', content: 'Hi' }],
          stream: false,
        },
      } as never,
      fraudHeaders: {} as never,
      userId: 'test-user',
      organizationId: null,
      sessionId: null,
      taskId: null,
      isNonTrialEnterprise: false,
      search: '',
      method: 'POST',
      dataRegion: null,
    });

    expect(result.type).toBe('error');
    if (result.type === 'error') {
      expect(result.response.status).toBe(503);
      expect(result.notInvoked).toBe(true);
    }
    expect(upstreamRequest).not.toHaveBeenCalled();
  });
});
