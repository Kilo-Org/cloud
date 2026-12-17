import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { readUserDataExportSecret, type UserDataExportSecretName } from './secrets';

const NAMES: UserDataExportSecretName[] = [
  'INTERNAL_API_SECRET',
  'NEXTAUTH_SECRET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'user-data-export',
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

const fullBundle = Object.fromEntries(NAMES.map(name => [name, 'bundle-value']));

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle(fullBundle)) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readUserDataExportSecret', () => {
  it.each(NAMES)('reads %s from STS', async name => {
    const sts = stsBinding();
    expect(
      await readUserDataExportSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it.each(NAMES)('refuses %s when the bundle does not serve it', async name => {
    const sts = stsBinding(okBundle({}, [name]));
    await expect(
      readUserDataExportSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without STS', async () => {
    await expect(readUserDataExportSecret({}, 'NEXTAUTH_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };

    for (const name of NAMES) {
      expect(await readUserDataExportSecret(env, name)).toBe('bundle-value');
    }
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('returns an empty bundle value as stored', async () => {
    const sts = stsBinding(okBundle({ ...fullBundle, NEXTAUTH_SECRET: '' }));

    // The caller applies its own empty-value policy; the reader must not substitute anything.
    expect(
      await readUserDataExportSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'NEXTAUTH_SECRET'
      )
    ).toBe('');
  });
});
