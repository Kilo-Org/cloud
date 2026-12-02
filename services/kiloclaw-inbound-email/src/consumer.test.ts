import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { deliverInboundEmail, handleQueue } from './consumer';
import { resetStsReadMarkerForTest, STS_SOURCE_READ_EVENT } from './secrets';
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

function makeEnv(response: Response): { env: AppEnv; fetchMock: ReturnType<typeof vi.fn> } {
  const fetchMock = vi.fn().mockResolvedValue(response);
  // Local development reads the Secrets Store binding; production is covered below.
  const env = {
    WORKER_ENV: 'development',
    INTERNAL_API_SECRET: { get: vi.fn().mockResolvedValue('internal-secret') },
    KILOCLAW: { fetch: fetchMock },
  } as unknown as AppEnv;
  return { env, fetchMock };
}

describe('deliverInboundEmail', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('posts queue messages to the KiloClaw platform endpoint', async () => {
    const { env, fetchMock } = makeEnv(new Response('ok', { status: 202 }));

    await deliverInboundEmail(message, env);

    expect(fetchMock).toHaveBeenCalledOnce();
    const request = fetchMock.mock.calls[0][0] as Request;
    expect(request.url).toBe('https://kiloclaw/api/platform/inbound-email');
    expect(request.headers.get('x-internal-api-key')).toBe('internal-secret');
    expect(request.headers.get('x-kilo-caller')).toBe('kiloclaw-inbound-email');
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

  /** A fresh binding per env: the client keeps one bundle per binding for the isolate. */
  function stsEnv(response: Response, served = bundle({ INTERNAL_API_SECRET: 'bundle-key' })) {
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () => served);
    const legacyGet = vi.fn(async () => 'legacy-key');
    const fetchMock = vi.fn(async (_request: Request) => response);
    const env = {
      WORKER_ENV: 'production',
      STS: { getBundle },
      INTERNAL_API_SECRET: { get: legacyGet },
      KILOCLAW: { fetch: fetchMock },
    } as unknown as AppEnv;
    return { env, getBundle, legacyGet, fetchMock };
  }

  function batchOf(body: InboundEmailQueueMessage) {
    return { messages: [{ body }] } as unknown as MessageBatch<InboundEmailQueueMessage>;
  }

  beforeEach(() => {
    resetStsReadMarkerForTest();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([200, 404, 503])(
    'sends only the delivery token and preserves queue handling of %i',
    async status => {
      const { env, getBundle, legacyGet, fetchMock } = stsEnv(new Response(null, { status }));
      const mintTokens = vi.fn<NonNullable<AppEnv['STS']>['mintTokens']>(async ({ tokens }) => ({
        status: 'ok',
        tokens: tokens.map(target => ({
          ...target,
          status: 'issued',
          token: 'service-token',
          jti: 'email-token',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      }));
      env.KILOCLAW_SENDER_AUTH = 'sts';
      env.STS = { getBundle, mintTokens };

      const delivery = handleQueue(batchOf(message), env);
      if (status === 503)
        await expect(delivery).rejects.toThrow('Inbound email delivery failed with status 503');
      else await delivery;

      expect(mintTokens).toHaveBeenCalledExactlyOnceWith({
        tokens: [{ audience: 'kiloclaw', scope: 'kiloclaw:inbound-email.deliver' }],
      });
      expect(getBundle).not.toHaveBeenCalled();
      expect(legacyGet).not.toHaveBeenCalled();
      const [[request]] = fetchMock.mock.calls;
      expect(request.url).toBe('https://kiloclaw/api/platform/inbound-email');
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe('Bearer service-token');
      expect(request.headers.has('x-internal-api-key')).toBe(false);
      expect(request.headers.has('x-kilo-caller')).toBe(false);
      expect(request.redirect).toBe('manual');
      await expect(request.json()).resolves.toEqual(message);
    }
  );

  it('retries without posting or using the secret bundle when the mint is denied', async () => {
    const { env, getBundle, legacyGet, fetchMock } = stsEnv(new Response('ok'));
    const mintTokens = vi.fn<NonNullable<AppEnv['STS']>['mintTokens']>(async ({ tokens }) => ({
      status: 'ok',
      tokens: tokens.map(target => ({ ...target, status: 'denied', reason: 'scope_not_allowed' })),
    }));
    env.KILOCLAW_SENDER_AUTH = 'sts';
    env.STS = { getBundle, mintTokens };

    await expect(handleQueue(batchOf(message), env)).rejects.toThrow('KiloClaw token unavailable');
    expect(getBundle).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('delivers with the bundle key and marks the selected read once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, getBundle, legacyGet, fetchMock } = stsEnv(new Response('ok', { status: 202 }));

    await handleQueue(batchOf(message), env);
    await handleQueue(batchOf(message), env);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [request] of fetchMock.mock.calls) {
      expect(request.headers.get('x-internal-api-key')).toBe('bundle-key');
    }
    expect(getBundle).toHaveBeenCalledOnce();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT)).toEqual([
      [STS_SOURCE_READ_EVENT, { source: 'sts' }],
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-key');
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

  it('retries, without delivering or a legacy read, when the bundle refuses the key', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, legacyGet, fetchMock } = stsEnv(
      new Response('ok', { status: 202 }),
      bundle({}, ['INTERNAL_API_SECRET'])
    );

    await expect(handleQueue(batchOf(message), env)).rejects.toBeInstanceOf(SecretUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT)).toEqual([]);
  });
});
