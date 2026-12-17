import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { readAiAttributionSecret, type AiAttributionSecretName } from './secrets';

const NAMES: AiAttributionSecretName[] = ['NEXTAUTH_SECRET', 'AI_ATTRIBUTION_ADMIN_SECRET'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kilo-ai-attribution',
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
function freshBinding(bundle = okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' })) {
  const getBundle = jest.fn(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readAiAttributionSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = freshBinding(okBundle({ [name]: 'bundle-value' }));
    expect(
      await readAiAttributionSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledTimes(1);
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = freshBinding(okBundle({}, ['AI_ATTRIBUTION_ADMIN_SECRET']));
    await expect(
      readAiAttributionSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'AI_ATTRIBUTION_ADMIN_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(
      readAiAttributionSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ENVIRONMENT: 'production',
          NEXTAUTH_SECRET: 'unused-dev-value',
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
  });

  it('keeps the existing dev binding names without consulting STS', async () => {
    const sts = freshBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ENVIRONMENT: 'development',
      NEXTAUTH_SECRET: 'dev-jwt-value',
      ADMIN_SECRET: { get: async () => 'dev-admin-value' },
      STS: sts.binding,
    };
    expect(await readAiAttributionSecret(env, 'NEXTAUTH_SECRET')).toBe('dev-jwt-value');
    expect(await readAiAttributionSecret(env, 'AI_ATTRIBUTION_ADMIN_SECRET')).toBe(
      'dev-admin-value'
    );
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = freshBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };
    expect(await readAiAttributionSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nextauth');
    expect(await readAiAttributionSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nextauth');
    expect(sts.getBundle).toHaveBeenCalledTimes(1);
  });
});
