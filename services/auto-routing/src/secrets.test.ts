import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import { readAutoRoutingSecret, type AutoRoutingSecretName } from './secrets';

const NAMES: AutoRoutingSecretName[] = [
  'INTERNAL_API_SECRET',
  'OPENROUTER_API_KEY',
  'O11Y_CF_AE_API_TOKEN',
  'NEXTAUTH_SECRET',
  'AUTO_ROUTING_DECISION_SECRET',
  'AUTO_ROUTING_VERCEL_AI_GATEWAY_API_KEY',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'auto-routing',
    environment: 'production' as const,
    etag: ETAG,
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle({ INTERNAL_API_SECRET: 'bundle-internal' })) {
  const getBundle = vi.fn<StsBinding['getBundle']>(async () => bundle);
  const mintTokens = vi.fn<StsBinding['mintTokens']>();
  return { binding: { getBundle, mintTokens } satisfies StsBinding, getBundle };
}

describe('readAutoRoutingSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(
      await readAutoRoutingSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['OPENROUTER_API_KEY']));
    await expect(
      readAutoRoutingSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'OPENROUTER_API_KEY'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('still serves the other secrets while the regional classifier key is missing', async () => {
    const sts = stsBinding(
      okBundle({ OPENROUTER_API_KEY: 'sk-or' }, ['AUTO_ROUTING_VERCEL_AI_GATEWAY_API_KEY'])
    );
    await expect(
      readAutoRoutingSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'OPENROUTER_API_KEY'
      )
    ).resolves.toBe('sk-or');
  });

  it('fails closed without the STS binding', async () => {
    await expect(readAutoRoutingSecret({}, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };

    expect(await readAutoRoutingSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readAutoRoutingSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});
