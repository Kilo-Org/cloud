import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readModelEvalIngestSecret,
  resetStsReadMarkerForTest,
  secretsSource,
  STS_SOURCE_READ_EVENT,
  type ModelEvalIngestSecretName,
} from './secrets';

const NAMES: ModelEvalIngestSecretName[] = ['INTERNAL_API_SECRET'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'model-eval-ingest',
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
    expect(secretsSource({ ENVIRONMENT: 'production' })).toBe('sts');
    expect(secretsSource({ ENVIRONMENT: 'development' })).toBe('secrets-store');
  });

  it.each([undefined, '', 'staging', 'Production'])('has no source for %j', value => {
    expect(secretsSource({ ENVIRONMENT: value })).toBeUndefined();
  });
});

describe('readModelEvalIngestSecret', () => {
  it.each(NAMES)(
    'reads %s from the bundle in production and its binding in development',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
      const env = { INTERNAL_API_SECRET: store.secret, STS: sts.binding };

      expect(await readModelEvalIngestSecret({ ...env, ENVIRONMENT: 'production' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      expect(await readModelEvalIngestSecret({ ...env, ENVIRONMENT: 'development' }, name)).toBe(
        'legacy-value'
      );
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads a plain .dev.vars string in development', async () => {
    const env = { ENVIRONMENT: 'development', INTERNAL_API_SECRET: 'plain-value' };

    expect(await readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET')).toBe('plain-value');
  });

  it('refuses a name the bundle does not serve without reading the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const env = { INTERNAL_API_SECRET: store.secret, STS: sts.binding, ENVIRONMENT: 'production' };

    await expect(readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses production without the STS binding, never reading the legacy one', async () => {
    const store = storeSecret('legacy-value');
    const env = { INTERNAL_API_SECRET: store.secret, ENVIRONMENT: 'production' };

    await expect(readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it.each([undefined, 'staging'])(
    'refuses ENVIRONMENT %j without reading either binding',
    async ENVIRONMENT => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding();
      const env = { INTERNAL_API_SECRET: store.secret, STS: sts.binding, ENVIRONMENT };

      await expect(readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
        /ENVIRONMENT must be/
      );
      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
    }
  );

  it('fails closed when the development binding is absent', async () => {
    await expect(
      readModelEvalIngestSecret({ ENVIRONMENT: 'development' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/INTERNAL_API_SECRET is not configured/);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = { STS: sts.binding, ENVIRONMENT: 'production' };

    expect(await readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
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
    const served = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));

    await readModelEvalIngestSecret(
      { STS: empty.binding, ENVIRONMENT: 'production' },
      'INTERNAL_API_SECRET'
    );
    expect(markerLines(log)).toEqual([]);

    const env = { STS: served.binding, ENVIRONMENT: 'production' };
    await readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET');
    await readModelEvalIngestSecret(env, 'INTERNAL_API_SECRET');

    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-internal');
  });

  it('is never logged by a development read or a refused bundle read', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const refusing = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));

    await readModelEvalIngestSecret(
      { INTERNAL_API_SECRET: 'legacy-value', STS: sts.binding, ENVIRONMENT: 'development' },
      'INTERNAL_API_SECRET'
    );
    await expect(
      readModelEvalIngestSecret(
        { STS: refusing.binding, ENVIRONMENT: 'production' },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);

    expect(sts.getBundle).not.toHaveBeenCalled();
    expect(markerLines(log)).toEqual([]);
  });
});
