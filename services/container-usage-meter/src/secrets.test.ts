import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readContainerUsageMeterSecret,
  resetStsReadMarkerForTest,
  secretsSource,
  STS_SOURCE_READ_EVENT,
} from './secrets';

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
  it('fixes production on STS and development on the Secrets Store', () => {
    expect(secretsSource({ WORKER_ENV: 'production' })).toBe('sts');
    expect(secretsSource({ WORKER_ENV: 'development' })).toBe('secrets-store');
  });

  it.each([undefined, '', 'staging', 'sts', 'secrets-store', 'Production'])(
    'has no source for WORKER_ENV %s',
    workerEnv => {
      expect(secretsSource({ WORKER_ENV: workerEnv })).toBeUndefined();
    }
  );
});

describe('readContainerUsageMeterSecret', () => {
  it('reads production from the bundle and never the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-value' }));
    const env = {
      INTERNAL_API_SECRET_PROD: store.secret,
      STS: sts.binding,
      WORKER_ENV: 'production',
    };

    expect(await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
    expect(store.get).not.toHaveBeenCalled();
  });

  it('reads development from the legacy binding and never the bundle', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding();
    const env = {
      INTERNAL_API_SECRET_PROD: store.secret,
      STS: sts.binding,
      WORKER_ENV: 'development',
    };

    expect(await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET')).toBe('legacy-value');
    expect(store.get).toHaveBeenCalledOnce();
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('reads a plain .dev.vars string in development', async () => {
    expect(
      await readContainerUsageMeterSecret(
        { INTERNAL_API_SECRET_PROD: 'plain-value', WORKER_ENV: 'development' },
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
      WORKER_ENV: 'production',
    };

    await expect(readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses production without the STS binding and never reads the legacy binding', async () => {
    const store = storeSecret('legacy-value');

    await expect(
      readContainerUsageMeterSecret(
        { INTERNAL_API_SECRET_PROD: store.secret, WORKER_ENV: 'production' },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it.each([undefined, 'staging', 'sts', 'secrets-store'])(
    'refuses every read and reads neither source when WORKER_ENV is %s',
    async workerEnv => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding();

      await expect(
        readContainerUsageMeterSecret(
          { INTERNAL_API_SECRET_PROD: store.secret, STS: sts.binding, WORKER_ENV: workerEnv },
          'INTERNAL_API_SECRET'
        )
      ).rejects.toThrow(/WORKER_ENV must be either "production" or "development"/);
      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
    }
  );

  it('fails closed in development when the legacy binding is absent', async () => {
    await expect(
      readContainerUsageMeterSecret({ WORKER_ENV: 'development' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/INTERNAL_API_SECRET_PROD is not configured/);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = { STS: sts.binding, WORKER_ENV: 'production' };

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

  it('logs once, on the first non-empty value production serves', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const empty = stsBinding(okBundle({ INTERNAL_API_SECRET: '' }));
    const refused = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const served = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));

    await readContainerUsageMeterSecret(
      { STS: empty.binding, WORKER_ENV: 'production' },
      'INTERNAL_API_SECRET'
    );
    await expect(
      readContainerUsageMeterSecret(
        { STS: refused.binding, WORKER_ENV: 'production' },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
    expect(markerLines(log)).toEqual([]);

    const env = { STS: served.binding, WORKER_ENV: 'production' };
    await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET');
    await readContainerUsageMeterSecret(env, 'INTERNAL_API_SECRET');

    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-internal');
  });

  it('is never logged by a development read', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const store = storeSecret('legacy-value');
    const sts = stsBinding();

    expect(
      await readContainerUsageMeterSecret(
        { INTERNAL_API_SECRET_PROD: store.secret, STS: sts.binding, WORKER_ENV: 'development' },
        'INTERNAL_API_SECRET'
      )
    ).toBe('legacy-value');

    expect(markerLines(log)).toEqual([]);
  });
});
