import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CALLBACK_ROUTES,
  callbackAuth,
  callbackRouteOf,
  selectWebhookCallbackAuth,
  webhookCallbackSenderAuth,
} from './callback-auth.js';
import { deliverCallbackJob } from './delivery.js';
import type { ExecutionCallbackPayload } from './types.js';

const MINTED = 'minted.callback.token';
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
  'https://security-auto-analysis.kilosessions.ai/internal/security-remediation-callback/attempt-1?attempt=a';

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
    [SAA_URL, 'security-auto-analysis:analysis.callback'],
    [SAA_REMEDIATION_URL, 'security-auto-analysis:remediation.callback'],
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
    // The web app has no remediation callback route; phase 4 adds the entry if one lands.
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
  ])('keeps the stored headers of unlisted target %s and never mints', async url => {
    const STS = mintBinding();
    const headers = { Authorization: 'theirs', 'X-Bot-Callback-Proof': 'proof' };

    expect(await callbackAuth({ STS, CALLBACK_SENDER_AUTH_WEB: 'sts' }, { url, headers })).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', ...headers },
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'legacy'])(
    'keeps the receiver-issued token and never mints when the switch is %j',
    async CALLBACK_SENDER_AUTH_WEB => {
      const STS = mintBinding();
      const target = { url: BOT_URL, headers: { 'X-Bot-Callback-Token': 'derived' } };

      expect(await callbackAuth({ STS, CALLBACK_SENDER_AUTH_WEB }, target)).toEqual({
        kind: 'headers',
        headers: { 'Content-Type': 'application/json', 'X-Bot-Callback-Token': 'derived' },
      });
      expect(STS.mintTokens).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, '', 'legacy'])(
    'pins production to STS under switch %j',
    async CALLBACK_SENDER_AUTH_WEB => {
      const STS = mintBinding();
      const target = {
        url: BOT_URL,
        headers: { 'X-Bot-Callback-Token': 'derived', 'X-Bot-Callback-Proof': 'proof' },
      };

      expect(
        await callbackAuth({ ENVIRONMENT: 'production', STS, CALLBACK_SENDER_AUTH_WEB }, target)
      ).toEqual({
        kind: 'headers',
        headers: {
          'Content-Type': 'application/json',
          'X-Bot-Callback-Proof': 'proof',
          Authorization: `Bearer ${MINTED}`,
        },
      });
      expect(STS.mintTokens).toHaveBeenCalledWith({
        tokens: [{ audience: 'web', scope: 'web:bot-session.callback' }],
      });
    }
  );

  it.each([undefined, 'legacy'])(
    'pins a production webhook job to STS under receiver switch %j',
    async CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST => {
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
          CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST,
        }),
        target
      );
      expect(pinned).toBe('sts');

      expect(
        await callbackAuth(
          { ENVIRONMENT: 'production', STS, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST },
          target,
          undefined,
          pinned
        )
      ).toEqual({
        kind: 'headers',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
          Authorization: `Bearer ${MINTED}`,
        },
      });
      expect(STS.mintTokens).toHaveBeenCalledWith({
        tokens: [
          {
            audience: 'webhook-agent-ingest',
            scope: 'webhook-agent-ingest:execution.callback',
          },
        ],
      });
    }
  );

  it('reads the webhook switch only outside production', () => {
    for (const value of [undefined, '', 'legacy', 'sts']) {
      expect(webhookCallbackSenderAuth({ CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: value })).toBe(
        value
      );
      expect(
        webhookCallbackSenderAuth({
          ENVIRONMENT: 'production',
          CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: value,
        })
      ).toBe('sts');
    }
    expect(webhookCallbackSenderAuth({})).toBeUndefined();
  });

  it('does not switch webhook delivery to STS with only the Web switch enabled', async () => {
    const STS = mintBinding();
    const headers = {
      'X-Callback-Token': 'derived',
      'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
    };

    expect(
      await callbackAuth({ STS, CALLBACK_SENDER_AUTH_WEB: 'sts' }, { url: WEBHOOK_URL, headers })
    ).toEqual({ kind: 'headers', headers: { 'Content-Type': 'application/json', ...headers } });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'legacy'])(
    'delivers the webhook callback over HTTP when its switch is %j',
    async CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST => {
      const STS = mintBinding();
      const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
      vi.stubGlobal('fetch', fetch);
      const target = {
        url: WEBHOOK_URL,
        headers: { 'X-Callback-Token': 'derived', 'x-webhook-request-id': 'request-1' },
      };

      expect(
        await deliverCallbackJob(target, payload, 1, {
          env: { STS, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST },
        })
      ).toEqual({ type: 'success' });
      expect(STS.mintTokens).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledWith(WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...target.headers },
        body: JSON.stringify(payload),
        signal: expect.any(AbortSignal),
        redirect: 'manual',
      });
    }
  );

  it('treats a legacy webhook job without its stored token as terminal', async () => {
    const STS = mintBinding();
    expect(
      await callbackAuth(
        { STS, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'legacy' },
        { url: WEBHOOK_URL, headers: {} },
        undefined,
        'legacy'
      )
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
        { STS, CALLBACK_SENDER_AUTH_WEB: 'sts', CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts' },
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
    expect(STS.mintTokens).toHaveBeenCalledWith({
      tokens: [
        {
          audience: 'webhook-agent-ingest',
          scope: 'webhook-agent-ingest:execution.callback',
        },
      ],
    });
  });

  it.each<[string, Record<string, string>]>([
    ['missing', {}],
    ['missing expiry', { 'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY }],
    [
      'expired',
      {
        'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
        'X-Webhook-Callback-Capability-Expires-At': '1',
      },
    ],
  ])('delivers by legacy HMAC when the capability is %s', async (_label, capabilityHeaders) => {
    const STS = mintBinding();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const target = {
        url: WEBHOOK_URL,
        headers: {
          ...capabilityHeaders,
          'X-Callback-Token': 'derived',
          Authorization: 'stale',
          'X-Webhook-Request-Id': 'request',
        },
      };
      expect(
        await deliverCallbackJob(target, payload, 1, {
          env: { STS, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts' },
          webhookAuth: selectWebhookCallbackAuth('sts', target),
        })
      ).toEqual({ type: 'success' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[1].headers).toEqual({
        'Content-Type': 'application/json',
        'X-Callback-Token': 'derived',
        'X-Webhook-Request-Id': 'request',
      });
      expect(STS.mintTokens).not.toHaveBeenCalled();
      const sends = log.mock.calls.filter(
        ([event]) => event === 'webhook_execution_callback_legacy_send'
      );
      expect(sends).toEqual([['webhook_execution_callback_legacy_send']]);
    } finally {
      log.mockRestore();
    }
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
        { env: { STS, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts' }, webhookAuth: 'sts' }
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
      const env = { STS, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts' };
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
        },
        {
          'Content-Type': 'application/json',
          'X-Webhook-Callback-Capability': WEBHOOK_CAPABILITY,
          Authorization: `Bearer ${MINTED}`,
        },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('applies each receiver switch only to its own routes', async () => {
    const STS = mintBinding();
    const env = {
      STS,
      CALLBACK_SENDER_AUTH_WEB: undefined,
      CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS: 'sts',
    };

    expect(
      await callbackAuth(env, { url: SECURITY_URL, headers: { 'X-Callback-Token': 'derived' } })
    ).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', 'X-Callback-Token': 'derived' },
    });
    expect(
      await callbackAuth(env, { url: SAA_URL, headers: { 'X-Callback-Token': 'derived' } })
    ).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MINTED}` },
    });
    expect(STS.mintTokens).toHaveBeenCalledTimes(1);
  });

  it('switches Code Review independently and retains its private attempt proof', async () => {
    const STS = mintBinding();
    const headers = { 'X-Callback-Token': 'legacy', 'X-Code-Review-Attempt-Proof': 'proof' };
    const target = { url: REVIEW_URL, headers };
    expect(await callbackAuth({ STS, CALLBACK_SENDER_AUTH_WEB: 'sts' }, target)).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', ...headers },
    });
    expect(STS.mintTokens).not.toHaveBeenCalled();
    expect(await callbackAuth({ STS, CALLBACK_SENDER_AUTH_CODE_REVIEW: 'sts' }, target)).toEqual({
      kind: 'headers',
      headers: {
        'Content-Type': 'application/json',
        'X-Code-Review-Attempt-Proof': 'proof',
        Authorization: `Bearer ${MINTED}`,
      },
    });
  });

  it('refuses an unknown switch value for a listed route', async () => {
    const STS = mintBinding();

    expect(
      await callbackAuth({ STS, CALLBACK_SENDER_AUTH_CODE_REVIEW: 'both' }, { url: REVIEW_URL })
    ).toEqual({ kind: 'unavailable', reason: 'invalid_auth' });
    expect(STS.mintTokens).not.toHaveBeenCalled();
  });

  it('reports a missing binding and a denial without a token', async () => {
    expect(
      await callbackAuth({ CALLBACK_SENDER_AUTH_CODE_REVIEW: 'sts' }, { url: REVIEW_URL })
    ).toEqual({ kind: 'unavailable', reason: 'sts_binding_missing' });
    expect(
      await callbackAuth(
        { STS: mintBinding(deny), CALLBACK_SENDER_AUTH_CODE_REVIEW: 'sts' },
        { url: REVIEW_URL }
      )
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
          env: { STS, CALLBACK_SENDER_AUTH_WEB: 'sts' },
          ctx: { waitUntil: vi.fn() },
        }
      );

      expect(result).toEqual({ type: 'success' });
      expect(STS.mintTokens).toHaveBeenCalledWith({ tokens: [{ audience: 'web', scope }] });
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        url,
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [proofHeader]: 'proof',
            Authorization: `Bearer ${MINTED}`,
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
        { env: { STS, CALLBACK_SENDER_AUTH_WEB: 'sts' } }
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
          env: { STS, CALLBACK_SENDER_AUTH_WEB: 'sts' },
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
      { env: { STS, CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST: 'sts' } }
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
      env: { STS: mintBinding(deny), CALLBACK_SENDER_AUTH_CODE_REVIEW: 'sts' },
    });

    expect(result).toEqual({ type: 'retry', delaySeconds: 60 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mints the remediation scope only for the Security Auto Analysis route', async () => {
    const STS = mintBinding();
    const env = {
      STS,
      CALLBACK_SENDER_AUTH_WEB: 'sts',
      CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS: 'sts',
    };

    expect(
      await callbackAuth(env, { url: SAA_REMEDIATION_URL, headers: { 'X-Callback-Token': 'd' } })
    ).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MINTED}` },
    });
    expect(
      await callbackAuth(env, { url: WEB_REMEDIATION_URL, headers: { 'X-Callback-Token': 'd' } })
    ).toEqual({
      kind: 'headers',
      headers: { 'Content-Type': 'application/json', 'X-Callback-Token': 'd' },
    });
    expect(STS.mintTokens).toHaveBeenCalledWith({
      tokens: [
        {
          audience: 'security-auto-analysis',
          scope: 'security-auto-analysis:remediation.callback',
        },
      ],
    });
  });
});

describe('deliverCallbackJob responses', () => {
  const sender = { env: {} };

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
