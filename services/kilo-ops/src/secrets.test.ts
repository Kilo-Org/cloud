import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readKiloOpsSecret,
  readSecretState,
  secretConfigured,
  type KiloOpsSecretName,
} from './secrets';

const NAMES: KiloOpsSecretName[] = ['O11Y_CF_AE_API_TOKEN', 'GF_SECRET_KEY'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kilo-ops',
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
function stsBinding(bundle = okBundle({ O11Y_CF_AE_API_TOKEN: 'bundle-token' })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('secretConfigured', () => {
  it('is false where the deployment binds no STS', () => {
    expect(secretConfigured({}, 'O11Y_CF_AE_API_TOKEN')).toBe(false);
  });

  it('is true when STS is bound, without reading it', () => {
    const sts = stsBinding();
    expect(secretConfigured({ STS: sts.binding }, 'O11Y_CF_AE_API_TOKEN')).toBe(true);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});

describe('readSecretState', () => {
  it('reports off where the deployment binds no STS, without reading', async () => {
    expect(await readSecretState({}, 'O11Y_CF_AE_API_TOKEN')).toEqual({ state: 'off' });
  });

  it('returns the value the bundle serves', async () => {
    const sts = stsBinding(okBundle({ O11Y_CF_AE_API_TOKEN: 'bundle-token' }));
    expect(await readSecretState({ STS: sts.binding }, 'O11Y_CF_AE_API_TOKEN')).toEqual({
      state: 'value',
      value: 'bundle-token',
    });
  });

  it('reports a failed read, not off, when the bundle refuses', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sts = {
      getBundle: async () => {
        throw new Error('broker unavailable');
      },
    } as unknown as BundleBinding;

    expect(await readSecretState({ STS: sts }, 'GF_SECRET_KEY')).toEqual({ state: 'failed' });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it('logs a missing STS in production and stays quiet in development', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await readSecretState({ ENVIRONMENT: 'production' }, 'O11Y_CF_AE_API_TOKEN')).toEqual({
      state: 'off',
    });
    expect(logged).toHaveBeenCalledOnce();

    logged.mockClear();
    expect(await readSecretState({ ENVIRONMENT: 'development' }, 'O11Y_CF_AE_API_TOKEN')).toEqual({
      state: 'off',
    });
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });
});

describe('readKiloOpsSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(await readKiloOpsSecret({ STS: sts.binding }, name)).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['GF_SECRET_KEY']));
    await expect(readKiloOpsSecret({ STS: sts.binding }, 'GF_SECRET_KEY')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
  });

  it('fails closed without the STS binding', async () => {
    await expect(readKiloOpsSecret({}, 'GF_SECRET_KEY')).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(
      okBundle({ O11Y_CF_AE_API_TOKEN: 'bundle-token', GF_SECRET_KEY: 'bundle-grafana' })
    );
    const env = { STS: sts.binding };

    expect(await readKiloOpsSecret(env, 'O11Y_CF_AE_API_TOKEN')).toBe('bundle-token');
    expect(await readKiloOpsSecret(env, 'GF_SECRET_KEY')).toBe('bundle-grafana');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});
