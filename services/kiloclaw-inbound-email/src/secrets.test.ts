import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readKiloclawInboundEmailSecret,
  resetStsReadMarkerForTest,
  secretsSource,
  STS_SOURCE_READ_EVENT,
  type KiloclawInboundEmailSecretName,
} from './secrets';

const NAMES: KiloclawInboundEmailSecretName[] = ['INTERNAL_API_SECRET'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kiloclaw-inbound-email',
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
  it('reads STS in production and the Secrets Store binding in development', () => {
    expect(secretsSource({ WORKER_ENV: 'production' })).toBe('sts');
    expect(secretsSource({ WORKER_ENV: 'development' })).toBe('secrets-store');
  });

  it.each([undefined, '', 'staging', 'test', 'Production'])(
    'names no source for WORKER_ENV %j',
    environment => {
      expect(secretsSource({ WORKER_ENV: environment })).toBeUndefined();
    }
  );
});

describe('readKiloclawInboundEmailSecret', () => {
  it.each(NAMES)(
    'reads %s from the bundle in production and from its binding in development',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
      const env = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        INTERNAL_API_SECRET: store.secret,
        STS: sts.binding,
      };

      expect(await readKiloclawInboundEmailSecret({ ...env, WORKER_ENV: 'production' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      expect(
        await readKiloclawInboundEmailSecret({ ...env, WORKER_ENV: 'development' }, name)
      ).toBe('legacy-value');
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads a plain development secret, which arrives as a string', async () => {
    expect(
      await readKiloclawInboundEmailSecret(
        { WORKER_ENV: 'development', INTERNAL_API_SECRET: 'plain-value' },
        'INTERNAL_API_SECRET'
      )
    ).toBe('plain-value');
  });

  it('refuses a name the bundle does not serve without reading the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      INTERNAL_API_SECRET: store.secret,
      STS: sts.binding,
      WORKER_ENV: 'production',
    };

    await expect(readKiloclawInboundEmailSecret(env, 'INTERNAL_API_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every production read without the STS binding', async () => {
    const store = storeSecret('legacy-value');

    await expect(
      readKiloclawInboundEmailSecret(
        { INTERNAL_API_SECRET: store.secret, WORKER_ENV: 'production' },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it.each([undefined, 'staging'])(
    'reads neither source for WORKER_ENV %j and never echoes it',
    async environment => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding();
      const read = readKiloclawInboundEmailSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          INTERNAL_API_SECRET: store.secret,
          STS: sts.binding,
          WORKER_ENV: environment,
        },
        'INTERNAL_API_SECRET'
      );

      await expect(read).rejects.toThrow('WORKER_ENV must be either "production" or "development"');
      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
    }
  );

  it('fails closed in development when the binding is absent', async () => {
    await expect(
      readKiloclawInboundEmailSecret({ WORKER_ENV: 'development' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/INTERNAL_API_SECRET is not configured/);
  });

  it('serves every production read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
      WORKER_ENV: 'production',
    };

    expect(await readKiloclawInboundEmailSecret(env, 'INTERNAL_API_SECRET')).toBe(
      'bundle-internal'
    );
    expect(await readKiloclawInboundEmailSecret(env, 'INTERNAL_API_SECRET')).toBe(
      'bundle-internal'
    );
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

    expect(
      await readKiloclawInboundEmailSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS: empty.binding,
          WORKER_ENV: 'production',
        },
        'INTERNAL_API_SECRET'
      )
    ).toBe('');
    expect(markerLines(log)).toEqual([]);

    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: served.binding,
      WORKER_ENV: 'production',
    };
    await readKiloclawInboundEmailSecret(env, 'INTERNAL_API_SECRET');
    await readKiloclawInboundEmailSecret(env, 'INTERNAL_API_SECRET');

    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-internal');
  });

  it('is never logged by a development read', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sts = stsBinding();

    await readKiloclawInboundEmailSecret(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        INTERNAL_API_SECRET: 'legacy-value',
        STS: sts.binding,
        WORKER_ENV: 'development',
      },
      'INTERNAL_API_SECRET'
    );

    expect(markerLines(log)).toEqual([]);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});
