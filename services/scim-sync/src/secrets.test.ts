import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { readScimSyncSecret, type ScimSyncSecretName } from './secrets';

const NAMES: ScimSyncSecretName[] = ['WORKOS_API_KEY', 'WORKOS_CLIENT_ID'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'cloudflare-scim-sync',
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
function stsBinding(bundle = okBundle({ WORKOS_API_KEY: 'bundle-internal' })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readScimSyncSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(await readScimSyncSecret({ STS: sts.binding }, name)).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['WORKOS_CLIENT_ID']));
    await expect(
      readScimSyncSecret({ STS: sts.binding }, 'WORKOS_CLIENT_ID')
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(
      readScimSyncSecret(
        { ENVIRONMENT: 'production', WORKOS_API_KEY: 'unused-staging-value' },
        'WORKOS_API_KEY'
      )
    ).rejects.toThrow(/STS service binding is missing/);
  });

  it('refuses the legacy internal secret in production and opens no bundle', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));

    await expect(
      readScimSyncSecret({ ENVIRONMENT: 'production', STS: sts.binding }, 'INTERNAL_API_SECRET')
    ).rejects.toMatchObject({ reason: 'not_granted' });
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it.each<ScimSyncSecretName>([...NAMES, 'INTERNAL_API_SECRET'])(
    'reads %s from the existing staging binding without calling STS',
    async name => {
      const sts = stsBinding();
      const env = {
        ENVIRONMENT: 'staging',
        [name]: { get: async () => 'staging-value' },
        STS: sts.binding,
      };
      expect(await readScimSyncSecret(env, name)).toBe('staging-value');
      expect(sts.getBundle).not.toHaveBeenCalled();
    }
  );

  it('reads the legacy internal secret from its binding in development', async () => {
    const sts = stsBinding(okBundle({ WORKOS_API_KEY: 'bundle-workos' }));
    const env = {
      ENVIRONMENT: 'development',
      INTERNAL_API_SECRET: 'development-value',
      STS: sts.binding,
    };

    expect(await readScimSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('development-value');
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ WORKOS_API_KEY: 'bundle-internal' }));
    const env = { STS: sts.binding };
    expect(await readScimSyncSecret(env, 'WORKOS_API_KEY')).toBe('bundle-internal');
    expect(await readScimSyncSecret(env, 'WORKOS_API_KEY')).toBe('bundle-internal');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});
