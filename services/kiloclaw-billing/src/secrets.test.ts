import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { WORKER_ENV_ERROR_MESSAGE } from '@kilocode/sts-contracts';
import { kiloclawBillingBrokerProof, readKiloclawBillingSecret } from './secrets';

const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kiloclaw-billing',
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
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readKiloclawBillingSecret', () => {
  it('rejects an unavailable STS secret even when a legacy value is present', async () => {
    const sts = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
      STS: sts.binding,
      INTERNAL_API_SECRET: 'legacy-value',
    };

    await expect(readKiloclawBillingSecret(env, 'INTERNAL_API_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
  });

  it('fails closed without STS even when a legacy value is present', async () => {
    const env = { WORKER_ENV: 'production', STS: undefined, INTERNAL_API_SECRET: 'legacy-value' };

    await expect(readKiloclawBillingSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
      STS: sts.binding,
    };

    expect(await readKiloclawBillingSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readKiloclawBillingSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it.each([undefined, '', 'staging', 'Production'])(
    'fails closed for invalid WORKER_ENV %j without calling STS',
    async workerEnv => {
      const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
      const env = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        WORKER_ENV: workerEnv,
        STS: sts.binding,
      };

      expect(() => kiloclawBillingBrokerProof(env)).toThrow(WORKER_ENV_ERROR_MESSAGE);
      await expect(readKiloclawBillingSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
        WORKER_ENV_ERROR_MESSAGE
      );
      expect(sts.getBundle).not.toHaveBeenCalled();
    }
  );
});
