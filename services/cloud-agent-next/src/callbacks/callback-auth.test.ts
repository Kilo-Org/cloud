import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CALLBACK_ROUTES,
  callbackAuth,
  callbackRouteOf,
  resolveCallbackDeliveryUrl,
  selectWebhookCallbackAuth,
  webhookCallbackSenderAuth,
} from './callback-auth.js';
import {
  CALLBACK_DELIVERY_ATTEMPT_HEADER,
  CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER,
} from '@kilocode/worker-utils/callback-delivery-attempt';
import { CALLBACK_DELIVERY_MAX_ATTEMPTS, deliverCallbackJob } from './delivery.js';
import type { ExecutionCallbackPayload } from './types.js';

/** The delivery counters every HTTP callback request carries. */
const deliveryHeaders = (attempt: number) => ({
  [CALLBACK_DELIVERY_ATTEMPT_HEADER]: String(attempt),
  [CALLBACK_DELIVERY_ATTEMPT_LIMIT_HEADER]: String(CALLBACK_DELIVERY_MAX_ATTEMPTS),
});

const MINTED = 'minted.callback.token';
const PRODUCTION = {
  ENVIRONMENT: 'production',
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
} as const;
const BOT_URL = 'https://app.kilo.ai/api/internal/bot-session-callback/bot-1?currentStep=2';
const SECURITY_URL = 'https://app.kilo.ai/api/internal/security-analysis-callback/finding-1';
const REVIEW_URL = 'https://app.kilo.ai/api/internal/code-review-status/review_1';
const WEBHOOK_URL = 'https://hooks.kilosessions.ai/api/callbacks/execution';
const WEBHOOK_CAPABILITY = 'c'.repeat(43);
const SAA_URL =
  'https://security-auto-analysis.kilosessions.ai/internal/security-analysis-callback/0f0e-1?attempt=a';
const WEB_REMEDIATION_URL =
  'https://app.kilo.ai/api/internal/security-remediation-callback/attempt-1?attempt=a';
const SAA_REMEDIATION_URL =
  'https://security-auto-analysis.kilosessions.ai/internal/security-remediation-callback/0f0e-1?attempt=a';

const payload: ExecutionCallbackPayload = {
  sessionId: 'session-1',
  cloudAgentSessionId: 'session-1',
  messageId: 'msg_callback',
  status: 'completed',
};

function issue(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: MINTED,
      jti: 'jti-callback',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function deny(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'denied' as const,
      audience,
      scope,
      reason: 'scope_not_allowed' as const,
    })),
  };
}

/** A fresh binding per case, so no case reads another's held token. */
function mintBinding(answer: (request: MintRequest) => MintResult = issue) {
  return { mintTokens: vi.fn(async (request: MintRequest) => answer(request)) };
}

afterEach(() => vi.unstubAllGlobals());

describe('callbackRouteOf', () => {
  it.each([
    [BOT_URL, 'web:bot-session.callback'],
    [SECURITY_URL, 'web:security-analysis.callback'],
    [REVIEW_URL, 'web:code-review.agent-callback'],
    [WEBHOOK_URL, 'webhook-agent-ingest:execution.callback'],
  ])('maps %s to %s', (url, scope) => {
    expect(callbackRouteOf(url)?.scope).toBe(scope);
  });

  it.each([
    'https://example.com/callback',
    'http://app.kilo.ai/api/internal/bot-session-callback/bot-1',
    'https://api.kilo.ai/api/internal/bot-session-callback/bot-1',
    'https://app.kilo.ai.evil.test/api/internal/bot-session-callback/bot-1',
    'https://user:pass@app.kilo.ai/api/internal/bot-session-callback/bot-1',
    'https://app.kilo.ai/api/internal/bot-session-callback/bot-1/extra',
    'https://app.kilo.ai/api/internal/usage/record',
    'https://hooks.kilosessions.ai/api/callbacks/execution/extra',
    'workspace:session-1',
    'not a url',
    // Security Auto Analysis callbacks go over the service binding, and the web app has no
    // remediation callback route.
    SAA_URL,
    SAA_REMEDIATION_URL,
    WEB_REMEDIATION_URL,
  ])('maps nothing for %s', url => {
    expect(callbackRouteOf(url)).toBeNull();
  });

  it('keeps every scope under its own audience', () => {
    for (const route of CALLBACK_ROUTES) {
      expect(route.scope.startsWith(`${route.audience}:`)).toBe(true);
    }
  });
});

describe('callbackAuth', () => {
  it.each([
    'https://example.com/api/internal/bot-session-callback/bot-1',
    'https://app.kilo.ai/api/internal/bot-session-callback/bot-1/extra',
    WEB_REMEDIATION_URL,
    SAA_URL.replace('https://', 'https://user@'),
    SAA_URL.replace('0f0e-1', '0f0e-1/extra'),
    'not a URL',
  ])('blocks unlisted production target %s before minting or sending', async url => {
    const STS = mintBinding();
    const headers = { Authorization: 'theirs', 'X-Bot-Callback-Proof': 'proof' };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      deliverCallbackJob({ url, headers }, payload, 1, { env: { STS, ...PRODUCTION } })
    ).resolves.toEqual({
      type: 'failed',
      error: 'callback credential unavailable: unlisted_callback_route',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await callbackAuth({ STS }, { url, headers })).toEqual({
      kind: 'unavailable',
      reason: 'unlisted_callback_route',
      terminal: true,
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', undefined],
    ['staging', 'staging'],
    ['preview', 'preview'],
    ['e2e', 'e2e'],
    ['test', 'test'],
  ])('refuses an unlisted target when ENVIRONMENT is %s', async (_label, environment) => {
    const STS = mintBinding();
    const env = {
      STS,
      ...(environment === undefined ? {} : { ENVIRONMENT: environment }),
    };
    const target = { url: 'https://example.com/callback', headers: { 'X-Callback': 'value' } };

    expect(await callbackAuth(env, target)).toEqual({
      kind: 'unavailable',
      reason: 'unlisted_callback_route',
      terminal: true,
    });
    expect(webhookCallbackSenderAuth(env)).toBe('sts');
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('keeps development backend and e2e self-callback targets working', async () => {
    const STS = mintBinding();
    const local = { url: 'https://example.com/callback', headers: { 'X-Callback': 'local' } };
    expect(
      await callbackAuth(
        {
          STS,
          ENVIRONMENT: 'development',
          KILOCODE_BACKEND_BASE_URL: 'https://example.com',
        },
        local
      )
    ).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', ...local.headers },
    });

    const callbackUrl =
      'https://worker.example.test/__e2e/callbacks/00000000-0000-4000-8000-000000000001';
    const e2eEnv = {
      STS,
      ENVIRONMENT: 'e2e',
      WORKER_URL: 'https://worker.example.test',
    };
    expect(await callbackAuth(e2eEnv, { url: callbackUrl })).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(resolveCallbackDeliveryUrl(e2eEnv, callbackUrl)?.href).toBe(callbackUrl);
    expect(resolveCallbackDeliveryUrl(e2eEnv, `${callbackUrl}?extra=1`)).toBeNull();
    expect(resolveCallbackDeliveryUrl(e2eEnv, `${callbackUrl}#fragment`)).toBeNull();
    expect(
      resolveCallbackDeliveryUrl({ ...e2eEnv, ENVIRONMENT: 'staging' }, callbackUrl)
    ).toBeNull();
    expect(
      resolveCallbackDeliveryUrl(
        { ...e2eEnv, WORKER_URL: 'http://worker.example.test' },
        callbackUrl
      )
    ).toBeNull();

    const developmentEnv = {
      STS,
      ENVIRONMENT: 'development',
      WORKER_URL: 'https://worker.example.test',
    };
    expect(await callbackAuth(developmentEnv, { url: callbackUrl })).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(resolveCallbackDeliveryUrl(developmentEnv, callbackUrl)?.href).toBe(callbackUrl);
    expect(resolveCallbackDeliveryUrl(developmentEnv, `${callbackUrl}?extra=1`)).toBeNull();
    expect(resolveCallbackDeliveryUrl(developmentEnv, `${callbackUrl}#fragment`)).toBeNull();
    expect(
      resolveCallbackDeliveryUrl(
        { ...developmentEnv, WORKER_URL: 'https://other.example.test' },
        callbackUrl
      )
    ).toBeNull();
    expect(resolveCallbackDeliveryUrl({ ENVIRONMENT: 'development' }, callbackUrl)).toBeNull();
  });

  it.each(['ftp://example.com/callback', 'http://example.com/callback'])(
    'rejects the disallowed callback URL %s in every environment',
    url => {
      const localEnv = {
        ENVIRONMENT: 'development',
        KILOCODE_BACKEND_BASE_URL: 'https://example.com',
      };
      expect(resolveCallbackDeliveryUrl(localEnv, url)).toBeNull();
      expect(resolveCallbackDeliveryUrl({ ENVIRONMENT: 'production' }, url)).toBeNull();
    }
  );

  it('rejects callback URLs carrying userinfo in every environment', () => {
    const url = new URL('https://example.com/callback');
    url.username = 'u';
    url.password = 'p';
    const localEnv = {
      ENVIRONMENT: 'development',
      KILOCODE_BACKEND_BASE_URL: 'https://example.com',
    };
    expect(resolveCallbackDeliveryUrl(localEnv, url.href)).toBeNull();
    expect(resolveCallbackDeliveryUrl({ ENVIRONMENT: 'production' }, url.href)).toBeNull();
  });

  it.each([SAA_URL, SAA_REMEDIATION_URL])(
    'keeps the stored headers of the retired Security Auto Analysis route %s',
    async url => {
      const STS = mintBinding();

      expect(
        await callbackAuth(
          { ...PRODUCTION, STS },
          { url, headers: { 'X-Callback-Token': 'derived' } }
        )
      ).toEqual({
        kind: 'headers',
        headers: { 'Content-Type': 'application/json', 'X-Callback-Token': 'derived' },
      });
      expect(STS.mintTokens).not.toHaveBeenCalled();
    }
  );

  it('keeps the receiver-issued token in local development', async () => {
    const STS = mintBinding();
    const target = { url: BOT_URL, headers: { 'X-Bot-Callback-Token': 'derived' } };

    expect(await callbackAuth({ STS, ENVIRONMENT: 'development' }, target)).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', 'X-Bot-Callback-Token': 'derived' },
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('pins a production webhook job with a live capability to STS', async () => {
    const STS = mintBinding();
    const target = {
      url: WEBHOOK_URL,
      headers: {
        'X-Callback-Token': 'derived',
        'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
        'X-Webhook-Callback-Capability-Expires-At': String(Date.now() + 60_000),
      },
    };
    const pinned = selectWebhookCallbackAuth(
      webhookCallbackSenderAuth({
        ENVIRONMENT: 'production',
      }),
      target
    );
    expect(pinned).toBe('sts');

    expect(await callbackAuth({ ...PRODUCTION, STS }, target, undefined, pinned)).toEqual({
      kind: 'headers',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
        Authorization: `Bearer ${MINTED}`,
      },
    });
    expect(STS.mintTokens).toHaveBeenCalledWith(
      {
        tokens: [
          {
            audience: 'webhook-agent-ingest',
            scope: 'webhook-agent-ingest:execution.callback',
          },
        ],
      },
      expect.any(String)
    );
  });

  it('delivers local webhook callbacks over HTTP without minting', async () => {
    const STS = mintBinding();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
    vi.stubGlobal('fetch', fetch);
    const target = {
      url: WEBHOOK_URL,
      headers: { 'X-Callback-Token': 'derived', 'x-webhook-request-id': 'request-1' },
    };

    expect(
      await deliverCallbackJob(target, payload, 1, {
        env: { STS, ENVIRONMENT: 'development' },
      })
    ).toEqual({ type: 'success' });
    expect(STS.mintTokens).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(WEBHOOK_URL, {
      method: 'POST',
      headers: expect.objectContaining({ 'Content-Type': 'application/json', ...target.headers }),
      body: JSON.stringify(payload),
      signal: expect.any(AbortSignal),
      redirect: 'manual',
    });
  });

  it('treats a legacy webhook job without its stored token as terminal', async () => {
    const STS = mintBinding();
    expect(
      await callbackAuth({ STS }, { url: WEBHOOK_URL, headers: {} }, undefined, 'legacy')
    ).toEqual({
      kind: 'unavailable',
      reason: 'webhook_callback_capability_unavailable',
      terminal: true,
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('sends the STS bearer and preserves the webhook execution capability', async () => {
    const STS = mintBinding();
    const target = {
      url: WEBHOOK_URL,
      headers: {
        'X-Callback-Token': 'derived',
        'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
        'X-Webhook-Callback-Capability-Expires-At': String(Date.now() + 60_000),
        authorization: 'stale',
        'x-webhook-namespace': 'ns',
        'x-webhook-trigger-id': 'trigger',
        'x-webhook-request-id': 'request',
      },
    };

    expect(
      await callbackAuth(
        { STS, ...PRODUCTION },
        target,
        undefined,
        selectWebhookCallbackAuth('sts', target)
      )
    ).toEqual({
      kind: 'headers',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
        'x-webhook-namespace': 'ns',
        'x-webhook-trigger-id': 'trigger',
        'x-webhook-request-id': 'request',
        Authorization: `Bearer ${MINTED}`,
      },
    });
    expect(STS.mintTokens).toHaveBeenCalledWith(
      {
        tokens: [
          {
            audience: 'webhook-agent-ingest',
            scope: 'webhook-agent-ingest:execution.callback',
          },
        ],
      },
      expect.any(String)
    );
  });

  it.each<[string, Record<string, string>]>([
    ['missing', {}],
    ['missing expiry', { 'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY }],
    [
      'invalid',
      {
        'X-Webhook-Callback-Capability': 'invalid',
        'X-Webhook-Callback-Capability-Expires-At': String(Date.now() + 60_000),
      },
    ],
    [
      'expired',
      {
        'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
        'X-Webhook-Callback-Capability-Expires-At': '1',
      },
    ],
  ])(
    'does not pin or deliver a production job when the capability is %s',
    async (_label, capabilityHeaders) => {
      const STS = mintBinding();
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const target = {
        url: WEBHOOK_URL,
        headers: { ...capabilityHeaders, 'X-Callback-Token': 'derived' },
      };
      const webhookAuth = selectWebhookCallbackAuth('sts', target);
      expect(webhookAuth).toBeUndefined();
      await expect(
        deliverCallbackJob(target, payload, 1, {
          env: { STS, ...PRODUCTION },
          webhookAuth,
        })
      ).resolves.toEqual({
        type: 'failed',
        error: 'callback credential unavailable: webhook_callback_capability_unavailable',
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(STS.mintTokens).not.toHaveBeenCalled();
    }
  );

  it('refuses a stored legacy pin in production but drains it locally', async () => {
    const STS = mintBinding();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
    vi.stubGlobal('fetch', fetch);
    const target = {
      url: WEBHOOK_URL,
      headers: { 'X-Callback-Token': 'derived', Authorization: 'stale' },
    };

    await expect(
      deliverCallbackJob(target, payload, 1, {
        env: { STS, ...PRODUCTION },
        webhookAuth: 'legacy',
      })
    ).resolves.toEqual({
      type: 'failed',
      error: 'callback credential unavailable: webhook_callback_capability_unavailable',
    });
    expect(fetch).not.toHaveBeenCalled();

    await expect(
      deliverCallbackJob(target, payload, 1, {
        env: { STS, ENVIRONMENT: 'development' },
        webhookAuth: 'legacy',
      })
    ).resolves.toEqual({ type: 'success' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1].headers).toEqual({
      'Content-Type': 'application/json',
      'X-Callback-Token': 'derived',
      ...deliveryHeaders(1),
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('does not send a legacy request after a mint denial for a live capability', async () => {
    const STS = mintBinding(deny);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(
      await deliverCallbackJob(
        {
          url: WEBHOOK_URL,
          headers: {
            'X-Callback-Token': 'derived',
            'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
            'X-Webhook-Callback-Capability-Expires-At': String(Date.now() + 60_000),
          },
        },
        payload,
        1,
        { env: { STS, ...PRODUCTION }, webhookAuth: 'sts' }
      )
    ).toMatchObject({ type: 'retry' });
    expect(STS.mintTokens).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('redelivers a pinned STS job without its HMAC after the capability expires', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const STS = mintBinding();
      const fetch = vi
        .fn(async (_url: string, _request: RequestInit) => new Response(null, { status: 403 }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));
      vi.stubGlobal('fetch', fetch);
      const target = {
        url: WEBHOOK_URL,
        headers: {
          'X-Callback-Token': 'derived',
          'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
          'X-Webhook-Callback-Capability-Expires-At': String(now + 60_000),
        },
      };
      const job = {
        target,
        payload,
        webhookAuth: selectWebhookCallbackAuth('sts', target),
      };
      const env = { STS, ...PRODUCTION };
      expect(
        await deliverCallbackJob(job.target, job.payload, 1, {
          env,
          webhookAuth: job.webhookAuth,
        })
      ).toMatchObject({ type: 'retry' });

      clock.mockReturnValue(now + 60_001);
      const redelivery = structuredClone(job);
      expect(
        await deliverCallbackJob(redelivery.target, redelivery.payload, 2, {
          env,
          webhookAuth: redelivery.webhookAuth,
        })
      ).toMatchObject({ type: 'failed' });
      expect(fetch.mock.calls.map(([, request]) => request.headers)).toEqual([
        {
          'Content-Type': 'application/json',
          'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
          Authorization: `Bearer ${MINTED}`,
          ...deliveryHeaders(1),
        },
        {
          'Content-Type': 'application/json',
          'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
          Authorization: `Bearer ${MINTED}`,
          ...deliveryHeaders(2),
        },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('retains the Code Review attempt proof in production', async () => {
    const STS = mintBinding();
    const headers = { 'X-Callback-Token': 'legacy', 'X-Code-Review-Attempt-Proof': 'proof' };
    const target = { url: REVIEW_URL, headers };
    expect(await callbackAuth({ STS, ENVIRONMENT: 'development' }, target)).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', ...headers },
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
    expect(await callbackAuth({ STS, ...PRODUCTION }, target)).toEqual({
      kind: 'headers',
      headers: {
        'Content-Type': 'application/json',
        'X-Code-Review-Attempt-Proof': 'proof',
        Authorization: `Bearer ${MINTED}`,
      },
    });
  });

  it.each([
    ['the configured origin', 'http://localhost:3000', 'http://localhost:3000'],
    [
      'a configured URL with a path',
      'https://backend.trycloudflare.com/base/',
      'https://backend.trycloudflare.com',
    ],
    [
      'loopback while a tunnel is configured',
      'https://backend.trycloudflare.com',
      'http://localhost:3000',
    ],
  ])('mints for %s only in development', async (_label, configured, origin) => {
    const STS = mintBinding();
    const env = {
      STS,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      KILOCODE_BACKEND_BASE_URL: configured,
    };
    const target = {
      url: `${origin}${new URL(REVIEW_URL).pathname}`,
      headers: { 'X-Code-Review-Attempt-Proof': 'proof' },
    };
    expect(await callbackAuth({ ...env, ENVIRONMENT: 'production' }, target)).toEqual({
      kind: 'unavailable',
      reason: 'unlisted_callback_route',
      terminal: true,
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
    expect(await callbackAuth({ ...env, ENVIRONMENT: 'development' }, target)).toEqual({
      kind: 'headers',
      headers: {
        'Content-Type': 'application/json',
        ...target.headers,
        Authorization: `Bearer ${MINTED}`,
      },
    });
  });

  it('mints nothing for another origin in development', async () => {
    const STS = mintBinding();
    const target = {
      url: `https://other.trycloudflare.com${new URL(REVIEW_URL).pathname}`,
      headers: { 'X-Code-Review-Attempt-Proof': 'proof' },
    };
    expect(
      await callbackAuth(
        {
          STS,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
          ENVIRONMENT: 'development',
          KILOCODE_BACKEND_BASE_URL: 'https://backend.trycloudflare.com',
        },
        target
      )
    ).toEqual({
      kind: 'unavailable',
      reason: 'unlisted_callback_route',
      terminal: true,
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('reports a missing binding and a denial without a token', async () => {
    expect(await callbackAuth(PRODUCTION, { url: REVIEW_URL })).toEqual({
      kind: 'unavailable',
      reason: 'sts_binding_missing',
    });
    expect(
      await callbackAuth({ STS: mintBinding(deny), ...PRODUCTION }, { url: REVIEW_URL })
    ).toEqual({
      kind: 'unavailable',
      reason: 'token_denied',
      deniedReason: 'scope_not_allowed',
    });
  });
});

const webCallbacks = [
  [BOT_URL, 'X-Bot-Callback-Token', 'X-BoT-Callback-Proof', 'web:bot-session.callback'],
  [
    SECURITY_URL,
    'X-Callback-Token',
    'X-Security-Analysis-Attempt-Proof',
    'web:security-analysis.callback',
  ],
] as const;

describe('deliverCallbackJob under sts', () => {
  it.each(webCallbacks)(
    'posts an STS bearer without the legacy header to %s',
    async (url, legacyHeader, proofHeader, scope) => {
      const STS = mintBinding();
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);

      const result = await deliverCallbackJob(
        {
          url,
          headers: { [legacyHeader]: 'derived', [proofHeader]: 'proof', authorization: 'stale' },
        },
        payload,
        1,
        {
          env: { STS, ...PRODUCTION },
          ctx: { waitUntil: vi.fn() },
        }
      );

      expect(result).toEqual({ type: 'success' });
      expect(STS.mintTokens).toHaveBeenCalledWith(
        { tokens: [{ audience: 'web', scope }] },
        expect.any(String)
      );
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        url,
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [proofHeader]: 'proof',
            Authorization: `Bearer ${MINTED}`,
            ...deliveryHeaders(1),
          },
        })
      );
    }
  );

  it.each(webCallbacks)(
    'sends nothing after an STS mint refusal for %s',
    async (url, legacyHeader, proofHeader) => {
      const STS = mintBinding(deny);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const result = await deliverCallbackJob(
        { url, headers: { [legacyHeader]: 'derived', [proofHeader]: 'proof' } },
        payload,
        1,
        { env: { STS, ...PRODUCTION } }
      );

      expect(result).toEqual({ type: 'retry', delaySeconds: 60 });
      expect(STS.mintTokens).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each(webCallbacks)(
    'fails a proofless %s delivery without sending or minting',
    async (url, legacyHeader, proofHeader) => {
      const STS = mintBinding();
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);

      const stored = { [legacyHeader]: 'derived', 'X-Callback-Context': 'context' };
      for (const headers of [stored, { ...stored, [proofHeader]: ' ' }]) {
        fetchMock.mockClear();
        const result = await deliverCallbackJob({ url, headers }, payload, 1, {
          env: { STS, ...PRODUCTION },
        });

        expect(result).toEqual({
          type: 'failed',
          error: 'callback credential unavailable: web_proof_unavailable',
        });
        expect(fetchMock).not.toHaveBeenCalled();
      }
      expect(STS.mintTokens).not.toHaveBeenCalled();
    }
  );

  it('fails an unpinned webhook job under sts without sending or reading the legacy token', async () => {
    const STS = mintBinding();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await deliverCallbackJob(
      {
        url: WEBHOOK_URL,
        headers: {
          'X-Callback-Token': 'derived',
          'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
          'X-Webhook-Callback-Capability-Expires-At': String(Date.now() + 60_000),
        },
      },
      payload,
      1,
      { env: { STS, ...PRODUCTION } }
    );

    expect(result).toEqual({
      type: 'failed',
      error: 'callback credential unavailable: webhook_callback_capability_unavailable',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('sends nothing and retries when there is no token', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await deliverCallbackJob({ url: REVIEW_URL }, payload, 1, {
      env: { STS: mintBinding(deny), ...PRODUCTION },
    });

    expect(result).toEqual({ type: 'retry', delaySeconds: 60 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('deliverCallbackJob responses', () => {
  const sender = { env: { ENVIRONMENT: 'development' } };

  it('never follows a redirect and fails the delivery on a 3xx', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await deliverCallbackJob({ url: BOT_URL }, payload, 1, sender);

    expect(fetchMock).toHaveBeenCalledWith(
      BOT_URL,
      expect.objectContaining({ redirect: 'manual' })
    );
    expect(result).toMatchObject({ type: 'failed' });
  });

  it.each([401, 403])('retries a %i that challenges the credential like a 5xx', async status => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(null, {
            status,
            headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
          })
      )
    );

    expect(await deliverCallbackJob({ url: REVIEW_URL }, payload, 1, sender)).toEqual({
      type: 'retry',
      delaySeconds: 60,
    });
  });

  it('drops a 403 without a challenge and a challenged refusal after the last attempt', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 }))
    );
    expect(await deliverCallbackJob({ url: REVIEW_URL }, payload, 1, sender)).toMatchObject({
      type: 'failed',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(null, { status: 403, headers: { 'www-authenticate': 'Bearer' } })
      )
    );
    expect(await deliverCallbackJob({ url: REVIEW_URL }, payload, 5, sender)).toMatchObject({
      type: 'failed',
    });
  });
});
