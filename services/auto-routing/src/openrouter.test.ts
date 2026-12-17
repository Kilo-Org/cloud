import { describe, expect, it, vi } from 'vitest';
import { BUNDLE_REVALIDATE_AFTER_SECONDS, type BundleResult } from '@kilocode/sts-contracts';
import { OPENROUTER_APP_TITLE, OPENROUTER_HTTP_REFERER, createSystemOneClient } from './openrouter';
import { stsBinding } from './test-support/sts-bundle';

describe('createSystemOneClient', () => {
  it('carries the platform key and the Next.js OpenRouter attribution headers', async () => {
    const client = await createSystemOneClient({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ OPENROUTER_API_KEY: 'sk-or-test' }),
    });

    expect(client).toEqual({
      apiKey: 'sk-or-test',
      attributionHeaders: {
        'HTTP-Referer': OPENROUTER_HTTP_REFERER,
        'X-Title': OPENROUTER_APP_TITLE,
      },
    });
  });

  it('keeps a classifier refresh alive after returning the warm key', async () => {
    const STS = stsBinding({ OPENROUTER_API_KEY: 'synthetic-key' });
    const broker = vi.spyOn(STS, 'getBundle');
    await expect(
      createSystemOneClient({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS,
      })
    ).resolves.toMatchObject({
      apiKey: 'synthetic-key',
    });

    const denied = { status: 'denied', reason: 'environment_mismatch' } as const;
    const refresh = Promise.withResolvers<BundleResult>();
    broker.mockReturnValueOnce(refresh.promise);
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + BUNDLE_REVALIDATE_AFTER_SECONDS * 1000 + 1);
    try {
      const waitUntil = vi.fn<(p: Promise<unknown>) => void>();
      await expect(
        createSystemOneClient(
          { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS },
          { waitUntil }
        )
      ).resolves.toMatchObject({
        apiKey: 'synthetic-key',
      });
      expect(waitUntil).toHaveBeenCalledOnce();
      refresh.resolve(denied);
      await Promise.all(waitUntil.mock.calls.map(([p]) => p));
      await expect(
        createSystemOneClient({
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS,
        })
      ).rejects.toMatchObject({ reason: 'denied' });
    } finally {
      refresh.resolve(denied);
      clock.mockRestore();
    }
  });
});
