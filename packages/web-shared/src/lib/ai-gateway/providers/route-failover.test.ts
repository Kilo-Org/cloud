jest.mock('./upstream-attempt', () => ({
  sendUpstreamAttempt: jest.fn(),
}));
jest.mock('./upstream-request', () => ({
  ...jest.requireActual('./upstream-request'),
  upstreamRequest: jest.fn(),
}));
jest.mock('./apply-provider-specific-logic', () => ({ applyProviderSpecificLogic: jest.fn() }));
jest.mock('./vercel', () => ({
  ...jest.requireActual('./vercel'),
  isValidVercelModelId: jest.fn(async () => true),
}));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { NextResponse } from 'next/server';
import { claude_billing_connections } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getClaudeBillingConnection } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import type { ProviderRoute } from './get-provider';
import type { UserByokProviderId } from './openrouter/inference-provider-id';
import type { GatewayRequest } from './openrouter/types';
import { GatewayRoutingConfigUnavailableError } from './routing-config';
import type { RouteFailoverAttempt } from './routing-decision';
import type { Provider, ProviderType } from './types';
import { sendUpstreamWithFailover } from './route-failover';
import type * as upstreamAttemptModule from './upstream-attempt';
import {
  sendUpstreamAttempt,
  type SendUpstreamAttemptInput,
  type SendUpstreamAttemptResult,
} from './upstream-attempt';
import { UPSTREAM_DURATION_BUDGET_MS, upstreamRequest } from './upstream-request';

const mockedSendUpstreamAttempt = jest.mocked(sendUpstreamAttempt);

function route(
  apiKey: string,
  providerId: UserByokProviderId = 'openai',
  type: ProviderType = 'direct-byok'
): ProviderRoute {
  return {
    provider: { type, apiKey } as Provider,
    userByok: [{ decryptedAPIKey: apiKey, providerId }],
    isFree: false,
    bypassAccessCheck: false,
  };
}

function failedAttempt(status: number) {
  return {
    type: 'error' as const,
    response: NextResponse.json({ error: 'failed' }, { status }),
  };
}

function upstreamFailure(status: number, body: BodyInit | null): SendUpstreamAttemptResult {
  return {
    type: 'success',
    response: new Response(body, { status }),
    toolsAvailable: [],
    toolsUsed: [],
  };
}

function upstreamJsonFailure(status: number, body: unknown) {
  return upstreamFailure(status, JSON.stringify(body));
}

function servedAttempt(): SendUpstreamAttemptResult {
  return {
    type: 'success',
    response: new Response(JSON.stringify({ id: 'chatcmpl-1', choices: [] }), { status: 200 }),
    toolsAvailable: [],
    toolsUsed: [],
  };
}

/** Failover routes resolving to the given routes in order; null stands for a route that cannot serve. */
function failoverTo(...routes: (ProviderRoute | null)[]) {
  return routes.map(next => jest.fn(async (): Promise<ProviderRoute | null> => next));
}

async function failoverAttemptsOf(result: {
  failoverAttempts: Promise<RouteFailoverAttempt[]> | null;
}): Promise<RouteFailoverAttempt[]> {
  if (!result.failoverAttempts) throw new Error('Expected failover attempts');
  return result.failoverAttempts;
}

function input(
  providerContext: ProviderRoute
): Omit<SendUpstreamAttemptInput, 'upstreamDurationBudgetMs'> {
  return {
    providerContext,
    requestedModel: 'openai/gpt-4o',
    request: { kind: 'chat_completions', body: { model: 'openai/gpt-4o', messages: [] } },
    fraudHeaders: EmptyFraudDetectionHeaders,
    userId: 'user-1',
    organizationId: null,
    sessionId: null,
    taskId: null,
    isNonTrialEnterprise: false,
    search: '',
    method: 'POST',
    dataRegion: null,
  };
}

describe('sendUpstreamWithFailover upstream budget', () => {
  let now = 0;

  beforeEach(() => {
    jest.clearAllMocks();
    now = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('gives a failover attempt only what the earlier attempts left of the budget', async () => {
    const next = route('failover-key');
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      now += 120_000.4;
      return failedAttempt(503);
    });
    mockedSendUpstreamAttempt.mockResolvedValueOnce(failedAttempt(500));

    const result = await sendUpstreamWithFailover(input(route('primary-key')), failoverTo(next));

    expect(result.providerContext).toBe(next);
    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
    expect(mockedSendUpstreamAttempt.mock.calls[0]?.[0].upstreamDurationBudgetMs).toBe(
      UPSTREAM_DURATION_BUDGET_MS
    );
    expect(mockedSendUpstreamAttempt.mock.calls[1]?.[0].upstreamDurationBudgetMs).toBe(
      UPSTREAM_DURATION_BUDGET_MS - 120_001
    );
  });

  it('gives a route without failover keys the whole budget', async () => {
    mockedSendUpstreamAttempt.mockResolvedValueOnce(failedAttempt(503));

    await sendUpstreamWithFailover(input(route('primary-key')), []);

    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
    expect(mockedSendUpstreamAttempt.mock.calls[0]?.[0].upstreamDurationBudgetMs).toBe(
      UPSTREAM_DURATION_BUDGET_MS
    );
  });

  it('returns the failure without failing over when too little of the budget is left', async () => {
    const primary = route('primary-key');
    const [failover] = failoverTo(route('failover-key'));
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      now += UPSTREAM_DURATION_BUDGET_MS - 1_000;
      return failedAttempt(503);
    });

    const result = await sendUpstreamWithFailover(input(primary), [failover]);

    expect(result.providerContext).toBe(primary);
    expect(result.attempt.type === 'error' && result.attempt.response.status).toBe(503);
    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
    expect(failover).not.toHaveBeenCalled();
    expect(result.failoverAttempts).toBeNull();
  });

  it('returns the failure without failing over when resolving the next key leaves under 30s', async () => {
    const primary = route('primary-key');
    const failover = jest.fn(async () => {
      now = UPSTREAM_DURATION_BUDGET_MS - 29_000;
      return route('failover-key');
    });
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      now += 1_000;
      return failedAttempt(503);
    });

    const result = await sendUpstreamWithFailover(input(primary), [failover]);

    expect(failover).toHaveBeenCalledTimes(1);
    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
    expect(result.providerContext).toBe(primary);
    expect(result.attempt.type === 'error' && result.attempt.response.status).toBe(503);
    expect(result.failoverAttempts).toBeNull();
  });

  it('measures the failover attempt budget after resolving the next key', async () => {
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      now += 100_000;
      return failedAttempt(503);
    });
    mockedSendUpstreamAttempt.mockResolvedValueOnce(servedAttempt());
    const failover = jest.fn(async () => {
      now += 50_000;
      return route('failover-key');
    });

    await sendUpstreamWithFailover(input(route('primary-key')), [failover]);

    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
    expect(mockedSendUpstreamAttempt.mock.calls[1]?.[0].upstreamDurationBudgetMs).toBe(
      UPSTREAM_DURATION_BUDGET_MS - 150_000
    );
  });
});

describe('sendUpstreamWithFailover attempts', () => {
  let now = 0;

  beforeEach(() => {
    jest.clearAllMocks();
    now = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function answerAfter(durationMs: number, attempt: SendUpstreamAttemptResult) {
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      now += durationMs;
      return attempt;
    });
  }

  it('records every attempt of a failover with its status, error code, and duration', async () => {
    const anthropic = route('anthropic-key', 'anthropic', 'vercel');
    const bedrock = route('bedrock-key', 'bedrock', 'vercel');
    const openrouter = route('openrouter-key', 'openrouter', 'openrouter');
    answerAfter(
      1_200.4,
      upstreamJsonFailure(429, {
        error: {
          message: 'You exceeded your current quota, please check your plan and billing details.',
          type: 'insufficient_quota',
          param: null,
          code: 'insufficient_quota',
        },
      })
    );
    answerAfter(
      310.6,
      upstreamJsonFailure(429, {
        type: 'error',
        error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded.' },
      })
    );
    answerAfter(
      30_000,
      upstreamFailure(
        503,
        JSON.stringify({
          error: 'The upstream provider closed the connection before sending a response.',
          error_type: 'upstream_disconnect',
          message: 'The upstream provider closed the connection before sending a response.',
        })
      )
    );
    answerAfter(845.5, servedAttempt());

    const result = await sendUpstreamWithFailover(
      input(route('openai-key', 'openai', 'vercel')),
      failoverTo(anthropic, bedrock, openrouter)
    );

    expect(result.providerContext).toBe(openrouter);
    const failoverAttempts = await failoverAttemptsOf(result);
    expect(failoverAttempts).toEqual([
      {
        provider_type: 'vercel',
        byok_provider_ids: ['openai'],
        status: 429,
        error_code: 'insufficient_quota',
        duration_ms: 1_200,
        outcome: 'failed-over',
      },
      {
        provider_type: 'vercel',
        byok_provider_ids: ['anthropic'],
        status: 429,
        error_code: 'rate_limit_error',
        duration_ms: 311,
        outcome: 'failed-over',
      },
      {
        provider_type: 'vercel',
        byok_provider_ids: ['bedrock'],
        status: 503,
        error_code: 'upstream_disconnect',
        duration_ms: 30_000,
        outcome: 'failed-over',
      },
      {
        provider_type: 'openrouter',
        byok_provider_ids: ['openrouter'],
        status: 200,
        duration_ms: 846,
        outcome: 'served',
      },
    ]);
    expect(failoverAttempts.at(-1)).not.toHaveProperty('error_code');
    expect(JSON.stringify(failoverAttempts)).not.toMatch(/quota, please|request tokens|closed/);
  });

  describe('the Kilo-credits fallback route', () => {
    function kiloRoute(type: ProviderType = 'vercel'): ProviderRoute {
      return {
        provider: { type, apiKey: 'kilo-key' } as Provider,
        userByok: null,
        isFree: false,
        bypassAccessCheck: false,
        kiloCreditsFallback: true,
      };
    }

    describe('stream admission failures', () => {
      const realAttempt =
        jest.requireActual<typeof upstreamAttemptModule>('./upstream-attempt').sendUpstreamAttempt;
      const chatGpt = { ...route('chatgpt', 'openai', 'openai-chatgpt'), userByok: null };
      const requestInput = {
        ...input(chatGpt),
        request: {
          kind: 'responses',
          body: { model: 'openai/gpt-4o', input: 'Hello', stream: true },
        },
      } satisfies Omit<SendUpstreamAttemptInput, 'upstreamDurationBudgetMs'>;
      const snapshot = {
        id: 'resp_test',
        object: 'response',
        background: false,
        status: 'in_progress',
        output: [],
        usage: null,
        max_output_tokens: 4096,
        tools: [{ type: 'function', name: 'example' }],
        error: null,
        incomplete_details: null,
        tool_usage: {
          image_gen: { input_tokens: 0, output_tokens: 0 },
          web_search: { num_requests: 0 },
        },
      };
      const error = { type: 'tokens', code: 'rate_limit_exceeded', message: 'Token limit reached' };
      function frame(type: string, sequence_number: number, fields: object) {
        return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number, ...fields })}\n\n`;
      }
      const created = frame('response.created', 0, { response: snapshot });
      const progress = frame('response.in_progress', 1, { response: snapshot });
      const refusal = frame('error', 2, { error });
      const rejected = created + progress + refusal;
      function failed(fields: object) {
        return frame('response.failed', 3, {
          response: { ...snapshot, status: 'failed', error, ...fields },
        });
      }
      function streamAttempt(body: BodyInit) {
        const response = new Response(body, {
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
        jest.mocked(upstreamRequest).mockResolvedValueOnce({ type: 'success', response });
        mockedSendUpstreamAttempt.mockImplementationOnce(realAttempt);
        return response;
      }

      const encryptedRefusal = { code: 'invalid_encrypted_content', message: 'Rejected' };
      const encryptedInput = () =>
        ({
          ...input(route('primary')),
          request: {
            kind: 'responses',
            body: {
              model: 'openai/gpt-4o',
              stream: true,
              input: [
                { type: 'reasoning', id: 'rs_test', encrypted_content: 'opaque', summary: [] },
                { role: 'user', content: 'Hello' },
              ],
            },
          },
        }) satisfies Omit<SendUpstreamAttemptInput, 'upstreamDurationBudgetMs'>;

      it('repairs before switching credentials and carries the repair through subsequent failover', async () => {
        streamAttempt(
          created +
            progress +
            frame('response.failed', 2, {
              response: { ...snapshot, status: 'failed', error: encryptedRefusal },
            })
        );
        jest.mocked(upstreamRequest).mockResolvedValueOnce({
          type: 'success',
          response: new Response(null, { status: 429 }),
        });
        const final = streamAttempt('data: [DONE]\n\n');
        const second = route('second');
        const result = await sendUpstreamWithFailover(encryptedInput(), failoverTo(second));
        expect(result.providerContext).toBe(second);
        expect(upstreamRequest).toHaveBeenCalledTimes(3);
        const [[first], [retry], [fallback]] = jest.mocked(upstreamRequest).mock.calls;
        expect(retry.provider).toBe(first.provider);
        expect(fallback.provider).toBe(second.provider);
        for (const attempt of [retry, fallback]) {
          expect(attempt.request.body).toMatchObject({
            input: [{ role: 'user', content: 'Hello' }],
          });
        }
        expect(await final.text()).toBe('data: [DONE]\n\n');
      });

      it('does not retry or fail over if the final rejection reports usage', async () => {
        const body =
          created +
          progress +
          frame('error', 2, { error: encryptedRefusal }) +
          failed({
            error: encryptedRefusal,
            usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
          });
        const response = streamAttempt(body);
        const routes = failoverTo(route('second'));
        await sendUpstreamWithFailover(encryptedInput(), routes);
        expect(upstreamRequest).toHaveBeenCalledTimes(1);
        expect(routes[0]).not.toHaveBeenCalled();
        expect(await response.text()).toBe(body);
      });

      const chat = {
        kind: 'chat_completions',
        body: { model: 'openai/gpt-4o', messages: [], stream: true },
      } satisfies GatewayRequest;
      const messages = {
        kind: 'messages',
        body: { model: 'anthropic/claude', messages: [], max_tokens: 32, stream: true },
      } satisfies GatewayRequest;
      const chatRefusal = `data: ${JSON.stringify({ error })}\n\n`;
      const messagesRefusal =
        'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}\n\n';
      const chatError = (fields: object) =>
        `data: ${JSON.stringify({ error: { message: 'Rejected', ...fields } })}\n\n`;
      const messagesError = (type: string) => messagesRefusal.replace('rate_limit_error', type);
      const quota = { code: 'insufficient_quota', message: 'Rejected' };
      const quotaRefusal = created + progress + frame('error', 2, { error: quota });
      const dataOnly = quotaRefusal.replace(/^event: .*\n/gm, '');
      const zeroUsage = {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      };
      const withUsage = (usage: object) =>
        dataOnly.replaceAll('"usage":null', `"usage":${JSON.stringify(usage)}`);
      const done = 'data: [DONE]\n\n';
      const quotaFailure = frame('response.failed', 2, {
        response: { ...snapshot, status: 'failed', error: quota },
      });
      const sharingLimit = {
        type: 'invalid_request_error',
        param: null,
        code: 'subscription_sharing_usage_limit_exceeded',
        message: 'Plan limit reached',
      };
      const sharingRefusal = created + progress + frame('error', 2, { error: sharingLimit });

      it.each([
        sharingLimit.code,
        'subscription_sharing_workplace_individual_usage_limit_exceeded',
      ])('falls back from ChatGPT to Kilo credits on a wrapped %s', async code => {
        const body =
          sharingRefusal + failed({ error: { code: sharingLimit.code, message: 'Rejected' } });
        streamAttempt(body.replaceAll(sharingLimit.code, code));
        const kilo = kiloRoute();
        answerAfter(10, servedAttempt());
        const result = await sendUpstreamWithFailover(requestInput, failoverTo(kilo));
        expect(result.providerContext).toBe(kilo);
        expect(await failoverAttemptsOf(result)).toMatchObject([
          {
            provider_type: 'openai-chatgpt',
            status: 200,
            outcome: 'failed-over',
            error_code: code,
          },
          { outcome: 'served', kilo_credits_fallback: true },
        ]);
      });

      it('keeps the Claude billing refusal after Kilo serves the request', async () => {
        const user = await insertTestUser();
        const connectedAt = '2026-01-01T00:00:00Z';
        const profile = `uprof_${user.id}`;
        await db.insert(claude_billing_connections).values({
          kilo_user_id: user.id,
          user_profile_id: profile,
          created_by: user.id,
          status: 'connected',
          connected_at: connectedAt,
        });
        const primary = route('claude', 'anthropic', 'claude-billing');
        primary.provider.claudeBillingUserProfileId = profile;
        primary.provider.claudeBillingConnectedAt = connectedAt;
        streamAttempt(
          'event: error\ndata: {"type":"error","error":{"type":"billing_error","details":{"error_code":"linked_organization_spend_limit_reached"},"message":"Rejected"}}\n\n'
        );
        answerAfter(10, servedAttempt());
        const kilo = kiloRoute();
        const result = await sendUpstreamWithFailover(
          { ...input(primary), userId: user.id, request: messages },
          failoverTo(kilo)
        );
        expect(result.providerContext).toBe(kilo);
        expect(
          await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
        ).toMatchObject({
          status: 'connected',
          last_refusal_code: 'linked_organization_spend_limit_reached',
        });
      });

      it.each([
        ['Responses', requestInput.request, rejected, 'rate_limit_exceeded'],
        ['Responses data only', requestInput.request, dataOnly, 'insufficient_quota'],
        [
          'Responses zero usage',
          requestInput.request,
          withUsage(zeroUsage) + done,
          'insufficient_quota',
        ],
        ['Chat terminal sentinel', chat, chatError(quota) + done, 'insufficient_quota'],
        [
          'Responses quota',
          requestInput.request,
          quotaRefusal + failed({ error: quota }),
          'insufficient_quota',
        ],
        [
          'Responses failed snapshot',
          requestInput.request,
          created + progress + quotaFailure,
          'insufficient_quota',
        ],
        [
          'Responses native error',
          requestInput.request,
          frame('error', 0, { code: 'invalid_api_key', message: 'Rejected', param: null }),
          'invalid_api_key',
        ],
        [
          'Responses plan limit',
          requestInput.request,
          created +
            progress +
            frame('error', 2, {
              error: { type: 'usage_limit_reached', resets_in_seconds: 60, message: 'Rejected' },
            }),
          'usage_limit_reached',
        ],
        ['Chat Completions', chat, chatRefusal, 'rate_limit_exceeded'],
        [
          'Chat Completions with keep-alives',
          chat,
          ': OPENROUTER PROCESSING\n\n: ping\r\n\r\n' + chatRefusal,
          'rate_limit_exceeded',
        ],
        ['Messages', messages, messagesRefusal, 'rate_limit_error'],
        ['Messages with keep-alives', messages, ': ping\n\n' + messagesRefusal, 'rate_limit_error'],
        [
          'Messages authentication',
          messages,
          messagesError('authentication_error'),
          'authentication_error',
        ],
        ['Messages billing', messages, messagesError('billing_error'), 'billing_error'],
        [
          'Messages ramp limit',
          messages,
          'event: error\ndata: {"type":"error","request_id":null,"error":{"type":"rate_limit_error","details":{"error_code":"ramp_limit_exceeded"},"message":"Rejected"}}\n\n',
          'ramp_limit_exceeded',
        ],
        ['Messages capacity', messages, messagesError('overloaded_error'), 'overloaded_error'],
        [
          'OpenRouter credits',
          chat,
          ': OPENROUTER PROCESSING\n\ndata: {"error":{"code":402,"message":"Rejected","metadata":{"provider_name":null}},"user_id":"test"}\n\n',
          '402',
        ],
        [
          'Chat rejected key',
          chat,
          chatError({ type: 'invalid_request_error', code: 'invalid_api_key' }),
          'invalid_api_key',
        ],
        [
          'Chat unavailable model',
          chat,
          chatError({ type: 'invalid_request_error', code: 'model_not_found', param: 'model' }),
          'model_not_found',
        ],
        [
          'Chat quota',
          chat,
          chatError({ type: 'insufficient_quota', code: 'insufficient_quota' }),
          'insufficient_quota',
        ],
        [
          'Chat spending limit',
          chat,
          chatError({ code: 'billing_hard_limit_reached' }),
          'billing_hard_limit_reached',
        ],
      ] as const)(
        'uses the next configured key on a %s admission refusal outside ChatGPT',
        async (_, request, body, code) => {
          const primary = route(
            'primary-key',
            request.kind === 'messages' ? 'anthropic' : 'openai'
          );
          const key = route('next-key', 'openrouter', 'openrouter');
          streamAttempt(body);
          answerAfter(10, servedAttempt());
          const result = await sendUpstreamWithFailover(
            { ...input(primary), request },
            failoverTo(key)
          );
          expect(result.providerContext).toBe(key);
          expect(await failoverAttemptsOf(result)).toMatchObject([
            { status: 200, outcome: 'failed-over', error_code: code },
            { outcome: 'served' },
          ]);
        }
      );

      it.each([
        [chat, 'data: {"choices":[{"delta":{"content":"x"}}]}\n\n' + chatRefusal],
        [chat, ': ping\ndata: {"usage":{"prompt_tokens":1}}\n\n' + chatRefusal],
        [chat, chatRefusal + 'data: {"usage":{"prompt_tokens":1}}\n\n'],
        [chat, chatRefusal.replace('{"error":', '{"usage":{"prompt_tokens":1},"error":')],
        [
          messages,
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n' +
            messagesRefusal,
        ],
        [
          messages,
          messagesRefusal.replace('"type":"error"', '"type":"error","usage":{"input_tokens":1}'),
        ],
        [messages, messagesError('api_error')],
        [messages, messagesError('timeout_error')],
        [messages, messagesError('permission_error')],
        [
          messages,
          'event: message_start\ndata: {"type":"message_start"}\n\n' +
            messagesError('overloaded_error'),
        ],
        [chat, chatError({ code: 403 })],
        [chat, chatError({ code: 500 })],
        [chat, chatError({ type: 'invalid_request_error', code: null })],
        [chat, chatError({ type: 'tokens', code: null })],
        [chat, chatError({ code: 'invalid_api_key', param: 'model' })],
        [chat, chatError({ code: 402, metadata: { usage: { prompt_tokens: 2 } } })],
        [chat, chatError({ type: 'invalid_request_error', code: 'context_length_exceeded' })],
        [chat, chatError({ type: 'insufficient_quota', code: 'content_policy_violation' })],
        [chat, chatError({ type: 'server_error', code: 'invalid_api_key' })],
        [chat, chatError({ type: 'billing_error', usage: { input_tokens: 1 } })],
        [chat, chatError({ code: 'server_error', message: 'insufficient_quota' })],
        [chat, chatError(quota) + chatError(quota)],
        [chat, done + chatError(quota)],
        [chat, chatError(quota) + done + done],
        [chat, chatError(quota) + done + 'data: {"usage":{"prompt_tokens":1}}\n\n'],
        [messages, chatRefusal],
        [chat, messagesRefusal],
      ] as const)(
        'rejects usage, extra frames and mismatched wire formats (case %#)',
        async (request, body) => {
          const response = streamAttempt(body);
          const routes = failoverTo(kiloRoute());
          await sendUpstreamWithFailover({ ...input(route('primary')), request }, routes);
          expect(routes[0]).not.toHaveBeenCalled();
          expect(await response.text()).toBe(body);
        }
      );

      it('records a streamed refusal on an intermediate key even if no later route can serve', async () => {
        answerAfter(10, failedAttempt(503));
        const response = streamAttempt(rejected);
        const key = route('second');
        const result = await sendUpstreamWithFailover(requestInput, failoverTo(key, null));
        expect(result.providerContext).toBe(key);
        expect(await failoverAttemptsOf(result)).toMatchObject([
          { status: 503, outcome: 'failed-over' },
          {
            status: 200,
            outcome: 'failed',
            error_code: 'rate_limit_exceeded',
            stop_reason: 'no-keys-left',
          },
        ]);
        expect(await response.text()).toBe(rejected);
      });

      it('keeps the original attempt if the body is already locked', async () => {
        const response = streamAttempt(rejected);
        const reader = response.body?.getReader();
        const routes = failoverTo(kiloRoute());
        const result = await sendUpstreamWithFailover(requestInput, routes);
        expect(result.providerContext).toBe(chatGpt);
        expect(routes[0]).not.toHaveBeenCalled();
        reader?.releaseLock();
        expect(await response.text()).toBe(rejected);
      });

      it('does not probe the final route or carry forward the previous rate limit', async () => {
        streamAttempt(rejected);
        const response = streamAttempt('data: ok\n\n');
        const clone = jest.spyOn(response, 'clone');
        const result = await sendUpstreamWithFailover(requestInput, failoverTo(kiloRoute()));
        expect(clone).not.toHaveBeenCalled();
        const attempts = await failoverAttemptsOf(result);
        expect(attempts[1].outcome).toBe('served');
        expect(attempts[1]).not.toHaveProperty('error_code');
      });

      it.each([rejected, (rejected + failed({})).replaceAll('\n', '\r\n')])(
        'fails over on a complete token refusal, preserving HTTP status and error code (case %#)',
        async body => {
          const bytes = new TextEncoder().encode(body);
          streamAttempt(
            new ReadableStream({
              start(controller) {
                for (let i = 0; i < bytes.length; i += 17)
                  controller.enqueue(bytes.slice(i, i + 17));
                controller.close();
              },
            })
          );
          const kilo = kiloRoute();
          const served = servedAttempt();
          answerAfter(10, served);
          const result = await sendUpstreamWithFailover(requestInput, failoverTo(kilo));
          expect(result.attempt).toBe(served);
          expect(result.providerContext).toBe(kilo);
          expect(await failoverAttemptsOf(result)).toMatchObject([
            { status: 200, outcome: 'failed-over', error_code: 'rate_limit_exceeded' },
            { outcome: 'served', kilo_credits_fallback: true },
          ]);
        }
      );

      it.each([
        ['progress without an error', created + progress],
        [
          'sharing limit with billed usage',
          sharingRefusal +
            failed({
              error: sharingLimit,
              usage: { ...zeroUsage, input_tokens: 1, total_tokens: 1 },
            }),
        ],
        [
          'sharing limit with a partial final snapshot',
          sharingRefusal + failed({ error: sharingLimit }).slice(0, -8),
        ],
        [
          'unrelated invalid request',
          sharingRefusal.replace(sharingLimit.code, 'rate_limit_exceeded'),
        ],
        [
          'disagreeing event name',
          quotaRefusal.replace('event: error', 'event: response.completed'),
        ],
        ['missing totals', withUsage({ input_tokens: 0, output_tokens: 0 })],
        [
          'cached input despite zero totals',
          withUsage({ ...zeroUsage, input_tokens_details: { cached_tokens: 1 } }),
        ],
        [
          'hidden reasoning despite zero totals',
          withUsage({ ...zeroUsage, output_tokens_details: { reasoning_tokens: 1 } }),
        ],
        [
          'data after sentinel',
          dataOnly + done + failed({ error: quota, usage: { input_tokens: 1 } }),
        ],
        [
          'nonfinite reset delay',
          quotaRefusal.replace(
            '"code":"insufficient_quota"',
            '"code":"insufficient_quota","resets_in_seconds":1e999'
          ),
        ],
        [
          'quota with trailing usage',
          quotaRefusal + failed({ error: quota, usage: { input_tokens: 1 } }),
        ],
        [
          'quota with trailing output',
          quotaRefusal + failed({ error: quota, output: [{ type: 'reasoning' }] }),
        ],
        [
          'mismatched refusal code',
          quotaRefusal + failed({ error: { code: 'invalid_api_key', message: 'Rejected' } }),
        ],
        ['second failed snapshot', created + progress + quotaFailure + failed({ error: quota })],
        ['error followed by progress', frame('error', 0, quota) + progress + refusal],
        [
          'standalone error with usage',
          frame('error', 0, { ...quota, usage: { input_tokens: 1 } }),
        ],
        ['nonzero standalone sequence', frame('error', 1, quota)],
        [
          'generic server failure',
          frame('error', 0, { code: 'server_error', message: 'Rejected' }),
        ],
        ['input usage', rejected + failed({ usage: { input_tokens: 1, output_tokens: 0 } })],
        [
          'cache usage',
          rejected + failed({ usage: { input_tokens_details: { cached_tokens: 1 } } }),
        ],
        [
          'reasoning usage',
          rejected + failed({ usage: { output_tokens_details: { reasoning_tokens: 1 } } }),
        ],
        ['output usage', rejected + failed({ usage: { output_tokens: 1 } })],
        ['tool usage', rejected + failed({ tool_usage: { image_gen: { input_tokens: 1 } } })],
        ['output item', rejected + failed({ output: [{ type: 'function_call' }] })],
        ['unexpected output field', rejected + failed({ output_text: 'hello' })],
        ['unexpected token counter', rejected + failed({ input_tokens: 1 })],
        ['early usage', rejected.replace('"usage":null', '"usage":{"input_tokens":1}')],
        ['missing usage', rejected.replace('"usage":null,', '')],
        [
          'text',
          created + progress + frame('response.output_text.delta', 2, { delta: 'a' }) + refusal,
        ],
        [
          'tool call',
          created +
            progress +
            frame('response.function_call_arguments.delta', 2, { delta: '{' }) +
            refusal,
        ],
        [
          'reasoning',
          created +
            progress +
            frame('response.output_item.added', 2, { item: { type: 'reasoning' } }) +
            refusal,
        ],
        ['unrecognized event', created + frame('other', 1, {}) + progress + refusal],
        ['other error', rejected.replace('rate_limit_exceeded', 'server_error')],
        ['sequence gap', rejected.replace('"sequence_number":2', '"sequence_number":3')],
        ['mismatched response', rejected + failed({ id: 'different' })],
        ['partial trailing frame', rejected + failed({}).slice(0, -1)],
        ['malformed data', rejected + 'event: response.failed\ndata: {\n\n'],
        ['oversized snapshot', rejected.replaceAll('resp_test', 'a'.repeat(66 * 1024))],
      ])('passes through %s byte-for-byte without another attempt', async (_, body) => {
        const response = streamAttempt(body);
        const routes = failoverTo(kiloRoute());
        const result = await sendUpstreamWithFailover(requestInput, routes);
        expect(result.providerContext).toBe(chatGpt);
        expect(routes[0]).not.toHaveBeenCalled();
        expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
        expect(await response.text()).toBe(body);
      });

      it('does not inspect or retry a quota refusal when fallback is disabled', async () => {
        const response = streamAttempt(quotaRefusal);
        const clone = jest.spyOn(response, 'clone');
        const result = await sendUpstreamWithFailover(requestInput, []);
        expect(result.providerContext).toBe(chatGpt);
        expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
        expect(clone).not.toHaveBeenCalled();
        expect(await response.text()).toBe(quotaRefusal);
      });

      it('preserves the original rejection if the next route is unavailable', async () => {
        const response = streamAttempt(rejected);
        const result = await sendUpstreamWithFailover(requestInput, failoverTo(null));
        expect(result.providerContext).toBe(chatGpt);
        expect(await response.text()).toBe(rejected);
      });

      it('does not retry when the client disconnects while resolving the next route', async () => {
        const controller = new AbortController();
        streamAttempt(rejected);
        const next = jest.fn(async () => {
          controller.abort();
          return kiloRoute();
        });
        const result = await sendUpstreamWithFailover(
          { ...requestInput, signal: controller.signal },
          [next]
        );
        expect(next).toHaveBeenCalledTimes(1);
        expect(result.providerContext).toBe(chatGpt);
        expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
      });

      it('hands off a live stream immediately on output, without waiting for EOF', async () => {
        jest.useFakeTimers({ doNotFake: ['performance'] });
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        const writer = writable.getWriter();
        const response = streamAttempt(readable);
        const routes = failoverTo(kiloRoute());
        const pending = sendUpstreamWithFailover(requestInput, routes);
        const prefix = created + progress + frame('response.output_text.delta', 2, { delta: 'a' });
        await writer.write(new TextEncoder().encode(prefix));
        expect((await pending).providerContext).toBe(chatGpt);
        const body = response.text();
        await writer.write(new TextEncoder().encode(refusal));
        await writer.close();
        expect(await body).toBe(prefix + refusal);
        expect(routes[0]).not.toHaveBeenCalled();
      });

      const openCodeGo = route('go-key', 'opencode-go');
      const zaiCoding = route('plan-key', 'zai-coding');
      const managedMiniMax = {
        ...route('managed', 'minimax', 'vercel'),
        userByok: [{ providerId: 'minimax', decryptedAPIKey: 'managed', managedCodingPlan: true }],
      } satisfies ProviderRoute;
      it.each([
        ['ChatGPT', chatGpt, frame('error', 2, { error: sharingLimit })],
        ['OpenCode Go', openCodeGo, refusal],
        ['Z.ai Coding Plan', zaiCoding, refusal],
        ['managed MiniMax', managedMiniMax, refusal],
      ] as const)(
        'falls back on a delayed %s refusal after empty progress',
        async (_, primary, errorFrame) => {
          jest.useFakeTimers({ doNotFake: ['performance'] });
          const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
          const writer = writable.getWriter();
          streamAttempt(readable);
          const kilo = kiloRoute();
          answerAfter(10, servedAttempt());
          const pending = sendUpstreamWithFailover(
            { ...requestInput, providerContext: primary },
            failoverTo(kilo)
          );
          await writer.write(new TextEncoder().encode(created + progress));
          await jest.advanceTimersByTimeAsync(1_999);
          await writer.write(new TextEncoder().encode(errorFrame));
          await writer.close();
          expect((await pending).providerContext).toBe(kilo);
        }
      );

      it.each([
        ['ChatGPT', chatGpt, created + progress, 2_000],
        ['OpenCode Go', openCodeGo, rejected, 2_000],
        ['Z.ai Coding Plan', zaiCoding, rejected, 2_000],
        ['Z.ai pay-as-you-go', route('key', 'zai', 'vercel'), rejected, 250],
        ['personal MiniMax key', route('key', 'minimax', 'vercel'), rejected, 250],
        ['ordinary BYOK', route('key'), created + progress, 250],
        ['ordinary BYOK without EOF', route('key'), rejected, 250],
      ] as const)(
        'releases a slow %s stream within its deadline',
        async (_, primary, prefix, deadline) => {
          jest.useFakeTimers({ doNotFake: ['performance'] });
          const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
          const writer = writable.getWriter();
          const response = streamAttempt(readable);
          const routes = failoverTo(kiloRoute());
          const pending = sendUpstreamWithFailover(
            { ...requestInput, providerContext: primary },
            routes
          );
          await writer.write(new TextEncoder().encode(prefix));
          await jest.advanceTimersByTimeAsync(deadline);
          expect((await pending).providerContext).toBe(primary);
          expect(routes[0]).not.toHaveBeenCalled();
          await writer.close();
          expect(await response.text()).toBe(prefix);
        }
      );
    });

    it('flags the Kilo attempt that follows failed BYOK attempts, leaving the key attempts unflagged', async () => {
      const kilo = kiloRoute();
      answerAfter(100, upstreamJsonFailure(429, { error: { code: 'insufficient_quota' } }));
      answerAfter(200, upstreamJsonFailure(401, { error: { code: 'invalid_api_key' } }));
      answerAfter(300, servedAttempt());

      const result = await sendUpstreamWithFailover(
        input(route('openai-key', 'openai', 'vercel')),
        failoverTo(route('anthropic-key', 'anthropic', 'vercel'), kilo)
      );

      expect(result.providerContext).toBe(kilo);
      expect(await failoverAttemptsOf(result)).toEqual([
        {
          provider_type: 'vercel',
          byok_provider_ids: ['openai'],
          status: 429,
          error_code: 'insufficient_quota',
          duration_ms: 100,
          outcome: 'failed-over',
        },
        {
          provider_type: 'vercel',
          byok_provider_ids: ['anthropic'],
          status: 401,
          error_code: 'invalid_api_key',
          duration_ms: 200,
          outcome: 'failed-over',
        },
        {
          provider_type: 'vercel',
          byok_provider_ids: [],
          status: 200,
          duration_ms: 300,
          outcome: 'served',
          kilo_credits_fallback: true,
        },
      ]);
    });

    it('records the flag on a Kilo attempt that fails too', async () => {
      answerAfter(100, upstreamJsonFailure(503, { error: { code: 'unavailable' } }));
      answerAfter(100, upstreamJsonFailure(502, { error: { code: 'bad_gateway' } }));

      const result = await sendUpstreamWithFailover(
        input(route('openai-key', 'openai', 'vercel')),
        failoverTo(kiloRoute('openrouter'))
      );

      const attempts = await failoverAttemptsOf(result);
      expect(attempts.at(-1)).toEqual({
        provider_type: 'openrouter',
        byok_provider_ids: [],
        status: 502,
        error_code: 'bad_gateway',
        duration_ms: 100,
        outcome: 'failed',
        stop_reason: 'no-keys-left',
        kilo_credits_fallback: true,
      });
      expect(attempts[0]).not.toHaveProperty('kilo_credits_fallback');
    });

    it('does not record the flag when the key serves, and never resolves the Kilo route', async () => {
      answerAfter(100, servedAttempt());
      const failoverRoutes = failoverTo(kiloRoute());

      const result = await sendUpstreamWithFailover(
        input(route('openai-key', 'openai', 'vercel')),
        failoverRoutes
      );

      expect(result.failoverAttempts).toBeNull();
      expect(failoverRoutes[0]).not.toHaveBeenCalled();
    });

    it('stops at the last BYOK failure without the route, as when falling back is off', async () => {
      answerAfter(100, upstreamJsonFailure(429, { error: { code: 'insufficient_quota' } }));
      answerAfter(100, upstreamJsonFailure(429, { error: { code: 'rate_limit_error' } }));

      const result = await sendUpstreamWithFailover(
        input(route('openai-key', 'openai', 'vercel')),
        failoverTo(route('anthropic-key', 'anthropic', 'vercel'))
      );

      const attempts = await failoverAttemptsOf(result);
      expect(attempts).toHaveLength(2);
      expect(JSON.stringify(attempts)).not.toContain('kilo_credits_fallback');
      expect(attempts.at(-1)).toMatchObject({ outcome: 'failed', stop_reason: 'no-keys-left' });
    });

    it('fails over from the ChatGPT connection to the owner’s key before Kilo’s route', async () => {
      answerAfter(100, upstreamJsonFailure(429, { error: { code: 'usage_limit_reached' } }));
      answerAfter(200, servedAttempt());
      const chatGpt: ProviderRoute = {
        provider: { type: 'openai-chatgpt' } as Provider,
        userByok: null,
        isFree: false,
        bypassAccessCheck: false,
        skipBalanceCheck: true,
      };
      const key = route('openrouter-key', 'openrouter', 'openrouter');
      const failoverRoutes = failoverTo(key, kiloRoute());

      const result = await sendUpstreamWithFailover(input(chatGpt), failoverRoutes);

      expect(result.providerContext).toBe(key);
      expect(failoverRoutes[0]).toHaveBeenCalledTimes(1);
      expect(failoverRoutes[1]).not.toHaveBeenCalled();
      expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
      expect(await failoverAttemptsOf(result)).toEqual([
        {
          provider_type: 'openai-chatgpt',
          byok_provider_ids: [],
          status: 429,
          error_code: 'usage_limit_reached',
          duration_ms: 100,
          outcome: 'failed-over',
        },
        {
          provider_type: 'openrouter',
          byok_provider_ids: ['openrouter'],
          status: 200,
          duration_ms: 200,
          outcome: 'served',
        },
      ]);
    });

    it('reaches Kilo’s route last when the connection and the owner’s key both fail', async () => {
      answerAfter(100, upstreamJsonFailure(429, { error: { code: 'usage_limit_reached' } }));
      answerAfter(100, upstreamJsonFailure(401, { error: { code: 'invalid_api_key' } }));
      answerAfter(100, servedAttempt());
      const chatGpt: ProviderRoute = {
        provider: { type: 'openai-chatgpt' } as Provider,
        userByok: null,
        isFree: false,
        bypassAccessCheck: false,
        skipBalanceCheck: true,
      };
      const kilo = kiloRoute();

      const result = await sendUpstreamWithFailover(
        input(chatGpt),
        failoverTo(route('openrouter-key', 'openrouter', 'openrouter'), kilo)
      );

      expect(result.providerContext).toBe(kilo);
      const attempts = await failoverAttemptsOf(result);
      expect(attempts.map(attempt => attempt.byok_provider_ids)).toEqual([[], ['openrouter'], []]);
      expect(attempts.map(attempt => attempt.kilo_credits_fallback)).toEqual([
        undefined,
        undefined,
        true,
      ]);
    });

    it('flags a Kilo route that follows a single BYOK route, such as the ChatGPT connection', async () => {
      answerAfter(100, upstreamJsonFailure(429, { error: { code: 'usage_limit_reached' } }));
      answerAfter(100, servedAttempt());
      const chatGpt: ProviderRoute = {
        provider: { type: 'openai-chatgpt' } as Provider,
        userByok: null,
        isFree: false,
        bypassAccessCheck: false,
        skipBalanceCheck: true,
      };

      const result = await sendUpstreamWithFailover(input(chatGpt), failoverTo(kiloRoute()));

      expect(await failoverAttemptsOf(result)).toEqual([
        {
          provider_type: 'openai-chatgpt',
          byok_provider_ids: [],
          status: 429,
          error_code: 'usage_limit_reached',
          duration_ms: 100,
          outcome: 'failed-over',
        },
        {
          provider_type: 'vercel',
          byok_provider_ids: [],
          status: 200,
          duration_ms: 100,
          outcome: 'served',
          kilo_credits_fallback: true,
        },
      ]);
    });
  });

  it('records a gateway error response from the upstream request itself', async () => {
    answerAfter(40, {
      type: 'error',
      response: NextResponse.json(
        { error: 'The upstream provider did not respond.', error_type: 'upstream_disconnect' },
        { status: 503 }
      ),
    });
    answerAfter(60, servedAttempt());

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic'))
    );

    expect(
      (await failoverAttemptsOf(result)).map(({ status, error_code }) => ({ status, error_code }))
    ).toEqual([{ status: 503, error_code: 'upstream_disconnect' }, { status: 200 }]);
  });

  it('records a final failure with its code and leaves its body readable', async () => {
    const lastBody = {
      error: {
        message: 'Rate limit reached for requests',
        type: 'requests',
        code: 'rate_limit_exceeded',
      },
    };
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    answerAfter(200, upstreamJsonFailure(429, lastBody));

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic', 'vercel'))
    );

    expect(await failoverAttemptsOf(result)).toEqual([
      {
        provider_type: 'direct-byok',
        byok_provider_ids: ['openai'],
        status: 500,
        error_code: 'server_error',
        duration_ms: 100,
        outcome: 'failed-over',
      },
      {
        provider_type: 'vercel',
        byok_provider_ids: ['anthropic'],
        status: 429,
        error_code: 'rate_limit_exceeded',
        duration_ms: 200,
        outcome: 'failed',
        stop_reason: 'no-keys-left',
      },
    ]);
    if (result.attempt.type === 'unknown-gateway-model') throw new Error('Expected a response');
    expect(result.attempt.response.bodyUsed).toBe(false);
    expect(await result.attempt.response.json()).toEqual(lastBody);
  });

  it('records a final upstream request failure and leaves its body readable', async () => {
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    answerAfter(5, {
      type: 'error',
      response: NextResponse.json(
        { error: 'unreachable', error_type: 'upstream_disconnect' },
        { status: 503 }
      ),
    });

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic'))
    );

    expect((await failoverAttemptsOf(result)).at(-1)).toMatchObject({
      status: 503,
      error_code: 'upstream_disconnect',
      outcome: 'failed',
    });
    if (result.attempt.type === 'unknown-gateway-model') throw new Error('Expected a response');
    expect(await result.attempt.response.json()).toEqual({
      error: 'unreachable',
      error_type: 'upstream_disconnect',
    });
  });

  it('records a final model OpenRouter does not list as a failed 404', async () => {
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    answerAfter(5, { type: 'unknown-gateway-model' });
    const [failover, third] = failoverTo(
      route('failover-key', 'openrouter', 'openrouter'),
      route('third-key', 'anthropic')
    );

    const result = await sendUpstreamWithFailover(input(route('primary-key')), [failover, third]);

    expect(failover).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();

    expect((await failoverAttemptsOf(result)).at(-1)).toEqual({
      provider_type: 'openrouter',
      byok_provider_ids: ['openrouter'],
      status: 404,
      duration_ms: 5,
      outcome: 'failed',
      stop_reason: 'model-unavailable',
    });
  });

  it('records that failover stopped when the budget ran out with keys left', async () => {
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    answerAfter(
      UPSTREAM_DURATION_BUDGET_MS - 10_000,
      upstreamJsonFailure(503, { error_type: 'upstream_disconnect' })
    );
    const [failover, third] = failoverTo(
      route('failover-key', 'anthropic'),
      route('third-key', 'openrouter', 'openrouter')
    );

    const result = await sendUpstreamWithFailover(input(route('primary-key')), [failover, third]);

    expect(failover).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    expect((await failoverAttemptsOf(result)).at(-1)).toMatchObject({
      byok_provider_ids: ['anthropic'],
      outcome: 'failed',
      stop_reason: 'budget-exhausted',
    });
  });

  it('records that failover stopped when the client disconnected', async () => {
    const controller = new AbortController();
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      controller.abort();
      return upstreamJsonFailure(500, { error: { code: 'server_error' } });
    });
    const [failover, third] = failoverTo(
      route('failover-key', 'anthropic'),
      route('third-key', 'openrouter', 'openrouter')
    );

    const result = await sendUpstreamWithFailover(
      { ...input(route('primary-key')), signal: controller.signal },
      [failover, third]
    );

    expect(failover).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    expect((await failoverAttemptsOf(result)).at(-1)).toMatchObject({
      outcome: 'failed',
      stop_reason: 'client-disconnected',
    });
  });

  it('reports each failed upstream to its route, even when no failover route can serve', async () => {
    const onPrimaryFailure = jest.fn();
    const onFailoverFailure = jest.fn();
    answerAfter(100, upstreamJsonFailure(503, {}));
    answerAfter(100, failedAttempt(500));

    await sendUpstreamWithFailover(
      input({ ...route('primary-key'), onUpstreamFailure: onPrimaryFailure }),
      failoverTo(
        { ...route('failover-key', 'anthropic'), onUpstreamFailure: onFailoverFailure },
        null
      )
    );

    expect(onPrimaryFailure).toHaveBeenCalledTimes(1);
    expect(onFailoverFailure).toHaveBeenCalledTimes(1);
  });

  it('does not report a failure to a route that served or whose client disconnected', async () => {
    const onServed = jest.fn();
    answerAfter(100, servedAttempt());
    await sendUpstreamWithFailover(
      input({ ...route('primary-key'), onUpstreamFailure: onServed }),
      failoverTo(route('failover-key', 'anthropic'))
    );
    expect(onServed).not.toHaveBeenCalled();

    const onDisconnected = jest.fn();
    const controller = new AbortController();
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      controller.abort();
      return upstreamJsonFailure(500, {});
    });
    await sendUpstreamWithFailover(
      {
        ...input({ ...route('primary-key'), onUpstreamFailure: onDisconnected }),
        signal: controller.signal,
      },
      failoverTo(route('failover-key', 'anthropic'))
    );
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('records nothing when the first key serves the request', async () => {
    answerAfter(100, servedAttempt());
    const failoverRoutes = failoverTo(route('failover-key', 'anthropic'));

    const result = await sendUpstreamWithFailover(input(route('primary-key')), failoverRoutes);

    expect(result.failoverAttempts).toBeNull();
    expect(failoverRoutes[0]).not.toHaveBeenCalled();
  });

  it('records nothing when no failover route can serve the request', async () => {
    answerAfter(100, upstreamJsonFailure(429, { error: { code: 'insufficient_quota' } }));
    const failoverRoutes = failoverTo(null, null);

    const result = await sendUpstreamWithFailover(input(route('primary-key')), failoverRoutes);

    expect(result.failoverAttempts).toBeNull();
    expect(failoverRoutes[0]).toHaveBeenCalledTimes(1);
    expect(failoverRoutes[1]).toHaveBeenCalledTimes(1);
    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
    if (result.attempt.type === 'unknown-gateway-model') throw new Error('Expected a response');
    expect(await result.attempt.response.json()).toEqual({
      error: { code: 'insufficient_quota' },
    });
  });

  it('records nothing for a route without failover keys', async () => {
    answerAfter(100, upstreamJsonFailure(429, { error: { code: 'insufficient_quota' } }));

    const result = await sendUpstreamWithFailover(input(route('primary-key')), []);

    expect(result.failoverAttempts).toBeNull();
  });

  it('skips failover routes that cannot serve the request', async () => {
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    answerAfter(200, servedAttempt());
    const anthropic = route('anthropic-key', 'anthropic', 'vercel');
    const failoverRoutes = failoverTo(null, anthropic, route('third-key', 'openrouter'));

    const result = await sendUpstreamWithFailover(input(route('primary-key')), failoverRoutes);

    expect(result.providerContext).toBe(anthropic);
    expect(mockedSendUpstreamAttempt.mock.calls[1]?.[0].providerContext).toBe(anthropic);
    expect(failoverRoutes.map(resolveRoute => resolveRoute.mock.calls.length)).toEqual([1, 1, 0]);
    expect(
      (await failoverAttemptsOf(result)).map(({ byok_provider_ids, outcome }) => ({
        byok_provider_ids,
        outcome,
      }))
    ).toEqual([
      { byok_provider_ids: ['openai'], outcome: 'failed-over' },
      { byok_provider_ids: ['anthropic'], outcome: 'served' },
    ]);
  });

  it('stops with no keys left when only routes that cannot serve remain', async () => {
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    answerAfter(200, upstreamJsonFailure(429, { error: { code: 'rate_limit_exceeded' } }));
    const anthropic = route('anthropic-key', 'anthropic', 'vercel');
    const failoverRoutes = failoverTo(anthropic, null, null);

    const result = await sendUpstreamWithFailover(input(route('primary-key')), failoverRoutes);

    expect(result.providerContext).toBe(anthropic);
    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
    expect(failoverRoutes.map(resolveRoute => resolveRoute.mock.calls.length)).toEqual([1, 1, 1]);
    expect((await failoverAttemptsOf(result)).at(-1)).toMatchObject({
      byok_provider_ids: ['anthropic'],
      status: 429,
      outcome: 'failed',
      stop_reason: 'no-keys-left',
    });
  });

  it.each([
    { name: 'a code with spaces', body: '{"error":{"code":"quota exceeded for org-123"}}' },
    {
      name: 'a code over 64 characters',
      body: JSON.stringify({ error: { code: 'x'.repeat(65) } }),
    },
    { name: 'an empty code', body: '{"error":{"code":""}}' },
    { name: 'a numeric code', body: '{"error":{"code":429,"message":"Too many requests"}}' },
    { name: 'a string error', body: '{"error":"rate limited"}' },
    { name: 'a JSON array', body: '[{"code":"rate_limit"}]' },
    { name: 'a non-JSON body', body: 'upstream exploded: insufficient_quota' },
    { name: 'an empty body', body: '' },
    { name: 'no body', body: null },
  ])('records no error code for $name', async ({ body }) => {
    answerAfter(100, upstreamFailure(429, body));
    answerAfter(100, servedAttempt());

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic'))
    );

    const [failed, served] = await failoverAttemptsOf(result);
    expect(failed).toMatchObject({ status: 429, outcome: 'failed-over' });
    expect(failed).not.toHaveProperty('error_code');
    expect(served).toMatchObject({ status: 200, outcome: 'served' });
  });

  it.each([
    {
      name: 'the gateway error type over the provider code',
      body: { error: { code: 'provider_code' }, error_type: 'context_length_exceeded' },
      code: 'context_length_exceeded',
    },
    {
      name: 'the provider code over its type',
      body: { error: { code: 'rate_limit_exceeded', type: 'requests' } },
      code: 'rate_limit_exceeded',
    },
    {
      name: 'the provider type when its code is not a string',
      body: { error: { code: 429, type: 'rate_limit_error' } },
      code: 'rate_limit_error',
    },
    {
      name: 'a top-level code',
      body: { code: 'model_not_found', message: 'Model not found' },
      code: 'model_not_found',
    },
    {
      name: 'an identifier with dots, colons, and dashes',
      body: { error: { code: 'Throttling.Exception:v2-rate' } },
      code: 'Throttling.Exception:v2-rate',
    },
  ])('records $name', async ({ body, code }) => {
    answerAfter(100, upstreamJsonFailure(429, body));
    answerAfter(100, servedAttempt());

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic'))
    );

    const [failed] = await failoverAttemptsOf(result);
    expect(failed?.error_code).toBe(code);
  });

  it('records no error code for an error body over 16k characters', async () => {
    const body = JSON.stringify({
      error: { code: 'insufficient_quota', message: 'x'.repeat(16 * 1024) },
    });
    answerAfter(100, upstreamFailure(429, body));
    answerAfter(100, servedAttempt());

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic'))
    );

    const [failed] = await failoverAttemptsOf(result);
    expect(failed).toMatchObject({ status: 429, outcome: 'failed-over' });
    expect(failed).not.toHaveProperty('error_code');
  });

  it('stops reading an error body that does not finish within a second', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] });
    const cancel = jest.fn();
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":{"code":"insufficient_quota"'));
      },
      cancel,
    });
    answerAfter(100, upstreamFailure(429, stalled));
    answerAfter(100, servedAttempt());

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic'))
    );
    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();

    let attemptsSettled = false;
    const attemptsRead = failoverAttemptsOf(result).finally(() => {
      attemptsSettled = true;
    });
    await jest.advanceTimersByTimeAsync(999);
    expect(attemptsSettled).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    expect(cancel).toHaveBeenCalled();
    const [failed, served] = await attemptsRead;
    expect(failed).toMatchObject({ status: 429, outcome: 'failed-over' });
    expect(failed).not.toHaveProperty('error_code');
    expect(served?.outcome).toBe('served');
  });

  it('sends the next attempt before a slow failed error body finishes', async () => {
    let bodyFinished = false;
    let finishBody: () => void = () => {};
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller) {
        finishBody = () => {
          controller.enqueue(new TextEncoder().encode('{"error":{"code":"insufficient_quota"}}'));
          controller.close();
          bodyFinished = true;
        };
      },
    });
    let bodyFinishedAtNextAttempt: boolean | undefined;
    answerAfter(100, upstreamFailure(429, slowBody));
    mockedSendUpstreamAttempt.mockImplementationOnce(async () => {
      bodyFinishedAtNextAttempt = bodyFinished;
      return servedAttempt();
    });

    const result = await sendUpstreamWithFailover(
      input(route('primary-key')),
      failoverTo(route('failover-key', 'anthropic'))
    );

    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
    expect(bodyFinishedAtNextAttempt).toBe(false);
    finishBody();
    const [failed] = await failoverAttemptsOf(result);
    expect(failed).toMatchObject({
      status: 429,
      error_code: 'insufficient_quota',
      outcome: 'failed-over',
    });
  });

  it('measures each attempt only until its upstream answered', async () => {
    answerAfter(250.2, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    answerAfter(750.7, servedAttempt());
    const failover = jest.fn(async () => {
      now += 5_000;
      return route('failover-key', 'anthropic');
    });

    const result = await sendUpstreamWithFailover(input(route('primary-key')), [failover]);

    expect((await failoverAttemptsOf(result)).map(attempt => attempt.duration_ms)).toEqual([
      250, 751,
    ]);
  });

  it('returns retryable 503 without duplicating failover telemetry when lazy Kilo failover fails closed on cold routing config', async () => {
    answerAfter(100, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    const failover = jest.fn(async () => {
      throw new GatewayRoutingConfigUnavailableError('gatewayModels[vercel]');
    });

    const result = await sendUpstreamWithFailover(input(route('primary-key')), [failover]);

    expect(result.attempt.type).toBe('error');
    if (result.attempt.type === 'error') {
      expect(result.attempt.response.status).toBe(503);
      expect(result.attempt.notInvoked).toBeUndefined();
    }
    expect(result.failoverAttempts).toBeNull();
    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
  });

  it('preserves the last invoked route status in failover telemetry when a later lazy Kilo failover throws cold-config 503', async () => {
    answerAfter(100, upstreamJsonFailure(429, { error: { code: 'rate_limit' } }));
    answerAfter(150, upstreamJsonFailure(500, { error: { code: 'server_error' } }));
    const failover = jest.fn(async () => {
      throw new GatewayRoutingConfigUnavailableError('gatewayModels[vercel]');
    });

    const result = await sendUpstreamWithFailover(input(route('primary-key')), [
      async () => route('second-key', 'anthropic'),
      failover,
    ]);

    expect(result.attempt.type).toBe('error');
    if (result.attempt.type === 'error') {
      expect(result.attempt.response.status).toBe(503);
    }
    const attempts = await failoverAttemptsOf(result);
    expect(attempts.map(a => ({ status: a.status, code: a.error_code }))).toEqual([
      { status: 429, code: 'rate_limit' },
      { status: 500, code: 'server_error' },
    ]);
  });
});

describe('sendUpstreamWithFailover lazy request clones', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not deep-clone or rebuild the request on the happy path', async () => {
    mockedSendUpstreamAttempt.mockResolvedValueOnce(servedAttempt());
    const cloneRequest = jest.fn(() => ({
      kind: 'chat_completions' as const,
      body: { model: 'openai/gpt-4o', messages: [] },
    }));
    const cloneSpy = jest.spyOn(globalThis, 'structuredClone');

    const result = await sendUpstreamWithFailover(
      { ...input(route('primary-key')), cloneRequest },
      failoverTo(route('failover-key'))
    );

    expect(result.attempt.type).toBe('success');
    expect(cloneRequest).not.toHaveBeenCalled();
    expect(cloneSpy).not.toHaveBeenCalled();
  });

  it('uses a fresh cloneRequest copy for each failover attempt', async () => {
    const cloneRequest = jest.fn(() => ({
      kind: 'chat_completions' as const,
      body: { model: 'openai/gpt-4o', messages: [] },
    }));
    mockedSendUpstreamAttempt.mockImplementationOnce(async ({ request }) => {
      (request.body as unknown as { model: string }).model = 'mutated-by-provider';
      return failedAttempt(503);
    });
    mockedSendUpstreamAttempt.mockResolvedValueOnce(servedAttempt());

    const result = await sendUpstreamWithFailover(
      { ...input(route('primary-key')), cloneRequest },
      failoverTo(route('failover-key'))
    );

    expect(result.attempt.type).toBe('success');
    expect(cloneRequest).toHaveBeenCalledTimes(1);
    expect(mockedSendUpstreamAttempt.mock.calls[1]?.[0].request.body.model).toBe('openai/gpt-4o');
  });

  it('strips encrypted reasoning from lazily cloned failover attempts', async () => {
    const cloneRequest = jest.fn(
      () =>
        ({
          kind: 'responses' as const,
          body: {
            model: 'openai/gpt-4o',
            input: [
              { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] },
              { role: 'user', content: 'Hello' },
            ],
          },
        }) satisfies GatewayRequest
    );
    mockedSendUpstreamAttempt.mockImplementationOnce(async ({ onEncryptedReasoningStripped }) => {
      onEncryptedReasoningStripped?.();
      return failedAttempt(503);
    });
    mockedSendUpstreamAttempt.mockResolvedValueOnce(servedAttempt());

    await sendUpstreamWithFailover(
      { ...input(route('primary-key')), cloneRequest },
      failoverTo(route('failover-key'))
    );

    expect(cloneRequest).toHaveBeenCalledTimes(1);
    expect(mockedSendUpstreamAttempt.mock.calls[1]?.[0].request.body).toMatchObject({
      input: [{ role: 'user', content: 'Hello' }],
    });
  });
});

describe('sendUpstreamWithFailover trace context', () => {
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const tracestate = 'congo=t61rcWkgMzE';
  const traceContext = { traceparent, tracestate, traceId };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(performance, 'now').mockImplementation(() => 0);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function warningMetadata() {
    return jest.mocked(console.warn).mock.calls.map(call => call[1]);
  }

  it('logs traceId on each failover warning and propagates trace context to every attempt', async () => {
    mockedSendUpstreamAttempt
      .mockResolvedValueOnce(failedAttempt(503))
      .mockResolvedValueOnce(failedAttempt(502))
      .mockResolvedValueOnce(servedAttempt());

    await sendUpstreamWithFailover(
      { ...input(route('primary-secret-key')), traceContext },
      failoverTo(route('second-secret-key'), route('third-secret-key'))
    );

    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(3);
    for (const [attemptInput] of mockedSendUpstreamAttempt.mock.calls) {
      expect(attemptInput.traceContext).toEqual(traceContext);
    }
    expect(warningMetadata()).toHaveLength(2);
    for (const metadata of warningMetadata()) {
      expect(metadata).toMatchObject({ traceId });
      expect(JSON.stringify(metadata)).not.toMatch(/traceparent|tracestate|secret-key/);
    }
  });

  it('propagates trace context when there are no failover routes', async () => {
    mockedSendUpstreamAttempt.mockResolvedValueOnce(servedAttempt());

    await sendUpstreamWithFailover({ ...input(route('primary-key')), traceContext }, []);

    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(1);
    expect(mockedSendUpstreamAttempt.mock.calls[0]?.[0].traceContext).toEqual(traceContext);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('logs traceId with the error code for streamed admission refusals and retries with trace context', async () => {
    mockedSendUpstreamAttempt
      .mockResolvedValueOnce({
        type: 'success',
        response: new Response('', { status: 200 }),
        streamErrorCode: 'rate_limit_exceeded',
        toolsAvailable: [],
        toolsUsed: [],
      })
      .mockResolvedValueOnce(servedAttempt());

    await sendUpstreamWithFailover(
      { ...input(route('primary-secret-key')), traceContext },
      failoverTo(route('failover-key'))
    );

    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
    expect(mockedSendUpstreamAttempt.mock.calls[1]?.[0].traceContext).toEqual(traceContext);
    expect(warningMetadata()).toEqual([
      expect.objectContaining({ errorCode: 'rate_limit_exceeded', traceId }),
    ]);
  });

  it('omits traceId from failover warnings and leaves attempts without trace context when absent', async () => {
    mockedSendUpstreamAttempt
      .mockResolvedValueOnce(failedAttempt(503))
      .mockResolvedValueOnce(servedAttempt());

    await sendUpstreamWithFailover(input(route('primary-key')), failoverTo(route('failover-key')));

    expect(mockedSendUpstreamAttempt).toHaveBeenCalledTimes(2);
    for (const [attemptInput] of mockedSendUpstreamAttempt.mock.calls) {
      expect('traceContext' in attemptInput).toBe(false);
    }
    expect(warningMetadata()).toHaveLength(1);
    expect(warningMetadata()[0]).not.toHaveProperty('traceId');
  });
});
