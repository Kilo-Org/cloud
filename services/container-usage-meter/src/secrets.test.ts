import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readBundleSecret,
  readContainerUsageMeterSecret,
  resetStsReadMarkerForTest,
  secretsSource,
  STS_SOURCE_READ_EVENT,
  type ContainerUsageMeterSecretName,
} from './secrets';

const NAMES: ContainerUsageMeterSecretName[] = ['INTERNAL_API_SECRET'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'container-usage-meter',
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

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get }, get };
}

describe('secretsSource', () => {
  it('defaults to the legacy binding source', () => {
    expect(secretsSource({})).toBe('secrets-store');
  });

  it.each(['secrets-store', 'sts'] as const)('accepts %s', source => {
    expect(secretsSource({ SECRETS_SOURCE: source })).toBe(source);
  });

  it('fails closed on an unknown source', () => {
    expect(() => secretsSource({ SECRETS_SOURCE: 'infisical' })).toThrow(/SECRETS_SOURCE/);
  });
});

describe('readContainerUsageMeterSecret', () => {
  it.each(NAMES)(
    'reads %s from its binding by default and from the bundle under sts',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
      const env = { INTERNAL_API_SECRET_PROD: store.secret, STS: sts.binding };

      expect(await readContainerUsageMeterSecret(env, name)).toBe('legacy-value');
      expect(sts.getBundle).not.toHaveBeenCalled();

      expect(await readContainerUsageMeterSecret({ ...env, SECRETS_SOURCE: 'sts' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      // Flipping the variable back reads the legacy binding again.
      expect(
        await readContainerUsageMeterSecret({ ...env, SECRETS_SOURCE: 'secrets-store' }, name)
      ).toBe('legacy-value');
      expect(store.get).toHaveBeenCalledTimes(2);
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads a plain Worker secret, which arrives as a string', async () => {
    expect(
      await readContainerUsageMeterSecret(
        { INTERNAL_API_SECRET_PROD: 'plain-value' },
        'INTERNAL_API_SECRET'
      )
    ).toBe('plain-value');
  });

  it('refuses a name the bundle does not serve without reading the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const env = {
      INTERNAL_API_SECRET_PROD: store.secret,
      STS: sts.binding,
      SECRETS_SOURCE: 'sts',
    };

    await expect(readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or on an unknown source', async () => {
    const store = storeSecret('legacy-value');
    const env = { INTERNAL_API_SECRET_PROD: store.secret, SECRETS_SOURCE: 'sts' };

    await expect(readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    await expect(
      readContainerUsageMeterSecret({ ...env, SECRETS_SOURCE: 'infisical' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/SECRETS_SOURCE/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy binding is absent', async () => {
    await expect(readContainerUsageMeterSecret({}, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /INTERNAL_API_SECRET_PROD is not configured/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = { STS: sts.binding, SECRETS_SOURCE: 'sts' };

    expect(await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});

describe('the selected STS read marker', () => {
  beforeEach(() => {
    resetStsReadMarkerForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function markerLines(log: { mock: { calls: unknown[][] } }) {
    return log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT);
  }

  it('logs once, on the first non-empty value the sts source serves', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const empty = stsBinding(okBundle({ INTERNAL_API_SECRET: '' }));
    const refused = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const served = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));

    await readContainerUsageMeterSecret(
      { STS: empty.binding, SECRETS_SOURCE: 'sts' },
      'INTERNAL_API_SECRET'
    );
    await expect(
      readContainerUsageMeterSecret(
        { STS: refused.binding, SECRETS_SOURCE: 'sts' },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
    expect(markerLines(log)).toEqual([]);

    const env = { STS: served.binding, SECRETS_SOURCE: 'sts' };
    await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET');
    await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET');

    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-internal');
  });

  it('is never logged by the legacy source or a raw bundle read', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));

    expect(
      await readContainerUsageMeterSecret(
        { INTERNAL_API_SECRET_PROD: store.secret, STS: sts.binding },
        'INTERNAL_API_SECRET'
      )
    ).toBe('legacy-value');
    expect(await readBundleSecret(sts.binding, 'INTERNAL_API_SECRET')).toBe('bundle-internal');

    expect(markerLines(log)).toEqual([]);
  });
});
