import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import { WORKER_ENV_ERROR_MESSAGE } from '@kilocode/sts-contracts';
import { deliverInboundEmail, handleQueue } from './consumer';
import { PlatformCredentialError } from './platform-auth';
import type { AppEnv, InboundEmailQueueMessage } from './types';

const message: InboundEmailQueueMessage = {
  instanceId: '11111111-1111-4111-8111-111111111111',
  recipientAlias: 'amber-river-quiet-maple',
  messageId: '<msg-1@example.com>',
  from: 'sender@example.com',
  to: 'amber-river-quiet-maple@kiloclaw.ai',
  subject: 'Hello',
  text: 'Body',
  receivedAt: '2026-04-13T12:00:00.000Z',
};

function makeEnv(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  const legacyGet = vi.fn().mockResolvedValue('internal-secret');
  const mintTokens = vi.fn(
    async (request: { tokens: Array<{ audience: string; scope: string }> }) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: `minted-${scope}`,
        jti: 'jti-inbound-email-dev',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })
  );
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    STS: {
      getBundle: vi.fn(),
      mintTokens,
    },
    INTERNAL_API_SECRET: { get: legacyGet },
    KILOCLAW: { fetch: fetchMock },
  } as unknown as AppEnv;
  return { env, fetchMock, legacyGet, mintTokens };
}

describe('deliverInboundEmail', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('posts queue messages to the KiloClaw platform endpoint', async () => {
    const { env, fetchMock, legacyGet } = makeEnv(new Response('ok', { status: 202 }));

    await deliverInboundEmail(message, env);

    expect(fetchMock).toHaveBeenCalledOnce();
    const request = fetchMock.mock.calls[0][0] as Request;
    expect(request.url).toBe('https://kiloclaw/api/platform/inbound-email');
    expect(request.headers.get('authorization')).toBe(
      'Bearer minted-kiloclaw:platform.inbound-email.deliver'
    );
    expect(request.headers.get('x-internal-api-key')).toBeNull();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(await request.json()).toEqual(message);
  });

  it('does not retry permanent failures', async () => {
    const { env } = makeEnv(new Response('not found', { status: 404 }));

    await expect(deliverInboundEmail(message, env)).resolves.toBeUndefined();
  });

  it('throws on transient failures so the queue retries', async () => {
    const { env } = makeEnv(new Response('unavailable', { status: 503 }));

    await expect(deliverInboundEmail(message, env)).rejects.toThrow(
      'Inbound email delivery failed with status 503'
    );
  });

  it.each([undefined, '', 'staging', 'Production'])(
    'fails closed for invalid WORKER_ENV %j without minting or delivering',
    async workerEnv => {
      const { env, fetchMock, legacyGet, mintTokens } = makeEnv(
        new Response('ok', { status: 202 })
      );

      await expect(
        deliverInboundEmail(message, { ...env, WORKER_ENV: workerEnv } as unknown as AppEnv)
      ).rejects.toThrow(WORKER_ENV_ERROR_MESSAGE);
      expect(mintTokens).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(legacyGet).not.toHaveBeenCalled();
    }
  );
});

describe('handleQueue in production', () => {
  function bundle(secrets: Record<string, string>, missing: string[] = []) {
    return {
      status: 'ok' as const,
      workload: 'kiloclaw-inbound-email',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-28T00:00:00.000Z',
      secrets: Object.fromEntries(
        Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
      ),
      missing,
    };
  }

  /**
   * A fresh binding per env: the token client keeps one client per binding for the isolate.
   * The bundle refuses `INTERNAL_API_SECRET` and a legacy binding sits on env, so a delivered
   * message proves the sender minted instead of reading either.
   */
  function stsEnv(response: Response, answer: 'issue' | 'deny' = 'issue') {
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () =>
      bundle({}, ['INTERNAL_API_SECRET'])
    );
    const mintTokens = vi.fn(
      async (request: { tokens: Array<{ audience: string; scope: string }> }) => ({
        status: 'ok' as const,
        tokens: request.tokens.map(({ audience, scope }) =>
          answer === 'issue'
            ? {
                status: 'issued' as const,
                audience,
                scope,
                token: `minted-${scope}`,
                jti: 'jti-inbound-email',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              }
            : {
                status: 'denied' as const,
                audience,
                scope,
                reason: 'scope_not_allowed' as const,
              }
        ),
      })
    );
    const legacyGet = vi.fn(async () => 'legacy-key');
    const fetchMock = vi.fn(async (_request: Request) => response);
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
      STS: { getBundle, mintTokens },
      INTERNAL_API_SECRET: { get: legacyGet },
      KILOCLAW: { fetch: fetchMock },
    } as unknown as AppEnv;
    return { env, getBundle, mintTokens, legacyGet, fetchMock };
  }

  function batchOf(body: InboundEmailQueueMessage) {
    return { messages: [{ body }] } as unknown as MessageBatch<InboundEmailQueueMessage>;
  }

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('delivers with an STS bearer and never reads the internal secret', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, getBundle, legacyGet, fetchMock } = stsEnv(new Response('ok', { status: 202 }));

    await handleQueue(batchOf(message), env);
    await handleQueue(batchOf(message), env);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [request] of fetchMock.mock.calls) {
      expect(request.headers.get('authorization')).toBe(
        'Bearer minted-kiloclaw:platform.inbound-email.deliver'
      );
      expect(request.headers.get('x-internal-api-key')).toBeNull();
    }
    expect(getBundle).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('minted-kiloclaw');
  });

  it.each([
    [202, 'acks'],
    [404, 'acks'],
    [403, 'retries'],
    [503, 'retries'],
  ] as const)('keeps the queue outcome for a %i delivery: %s', async (status, outcome) => {
    const { env } = stsEnv(new Response(null, { status }));

    const settled = handleQueue(batchOf(message), env);

    if (outcome === 'acks') {
      await expect(settled).resolves.toBeUndefined();
    } else {
      await expect(settled).rejects.toThrow(`Inbound email delivery failed with status ${status}`);
    }
  });

  it('throws for a queue retry, without delivering or a legacy read, when STS denies the token', async () => {
    const { env, getBundle, legacyGet, fetchMock } = stsEnv(
      new Response('ok', { status: 202 }),
      'deny'
    );

    const failure = await handleQueue(batchOf(message), env).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PlatformCredentialError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
  });
});
