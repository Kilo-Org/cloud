import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readEventServiceSecret,
  resetStsReadMarkerForTest,
  secretRefusal,
  secretsSource,
  secretsSourceLabel,
  STS_SOURCE_READ_EVENT,
  type EventServiceSecretName,
  type EventServiceSecretsEnv,
} from './secrets';

const NAMES: EventServiceSecretName[] = ['NEXTAUTH_SECRET'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'event-service',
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
function stsBinding(bundle = okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' })) {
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

  it('labels an unsupported environment as invalid instead of echoing it', () => {
    expect(secretsSourceLabel({ WORKER_ENV: 'production' })).toBe('sts');
    expect(secretsSourceLabel({ WORKER_ENV: 'development' })).toBe('secrets-store');
    expect(secretsSourceLabel({ WORKER_ENV: 'staging' })).toBe('invalid');
  });
});

describe('readEventServiceSecret', () => {
  it.each(NAMES)(
    'reads %s from the bundle in production and from its binding in development',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
      const env = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        NEXTAUTH_SECRET: store.secret,
        STS: sts.binding,
      };

      expect(await readEventServiceSecret({ ...env, WORKER_ENV: 'production' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      expect(await readEventServiceSecret({ ...env, WORKER_ENV: 'development' }, name)).toBe(
        'legacy-value'
      );
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads a plain development secret, which arrives as a string', async () => {
    expect(
      await readEventServiceSecret(
        { WORKER_ENV: 'development', NEXTAUTH_SECRET: 'plain-value' },
        'NEXTAUTH_SECRET'
      )
    ).toBe('plain-value');
  });

  it('refuses a name the bundle does not serve without reading the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['NEXTAUTH_SECRET']));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      NEXTAUTH_SECRET: store.secret,
      STS: sts.binding,
      WORKER_ENV: 'production',
    };

    await expect(readEventServiceSecret(env, 'NEXTAUTH_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every production read without the STS binding', async () => {
    const store = storeSecret('legacy-value');

    await expect(
      readEventServiceSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          NEXTAUTH_SECRET: store.secret,
          WORKER_ENV: 'production',
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it.each([undefined, 'staging'])(
    'reads neither source for WORKER_ENV %j and never echoes it',
    async environment => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding();
      const read = readEventServiceSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          NEXTAUTH_SECRET: store.secret,
          STS: sts.binding,
          WORKER_ENV: environment,
        },
        'NEXTAUTH_SECRET'
      );

      await expect(read).rejects.toThrow('WORKER_ENV must be either "production" or "development"');
      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
    }
  );

  it('fails closed in development when the binding is absent', async () => {
    await expect(
      readEventServiceSecret({ WORKER_ENV: 'development' }, 'NEXTAUTH_SECRET')
    ).rejects.toThrow(/NEXTAUTH_SECRET is not configured/);
  });

  it('serves every production read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
      WORKER_ENV: 'production',
    };

    expect(await readEventServiceSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nextauth');
    expect(await readEventServiceSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nextauth');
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
    const empty = stsBinding(okBundle({ NEXTAUTH_SECRET: '' }));
    const served = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }));

    await readEventServiceSecret(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: empty.binding,
        WORKER_ENV: 'production',
      },
      'NEXTAUTH_SECRET'
    );
    expect(markerLines(log)).toEqual([]);

    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: served.binding,
      WORKER_ENV: 'production',
    };
    await readEventServiceSecret(env, 'NEXTAUTH_SECRET');
    await readEventServiceSecret(env, 'NEXTAUTH_SECRET');

    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-nextauth');
  });

  it('is never logged by a development read', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sts = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' }));

    await readEventServiceSecret(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        NEXTAUTH_SECRET: 'legacy-value',
        STS: sts.binding,
        WORKER_ENV: 'development',
      },
      'NEXTAUTH_SECRET'
    );

    expect(markerLines(log)).toEqual([]);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});

describe('secretRefusal', () => {
  const store = { get: async () => 'legacy-value' };
  const sts = stsBinding().binding;
  const production = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'production',
    STS: sts,
  };

  it.each<[string, EventServiceSecretsEnv, unknown]>([
    [
      'unsupported_environment',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        NEXTAUTH_SECRET: store,
        STS: sts,
      },
      new Error('x'),
    ],
    [
      'unsupported_environment',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        WORKER_ENV: 'staging',
        STS: sts,
      },
      new Error('x'),
    ],
    ['binding_missing', { WORKER_ENV: 'development' }, new Error('x')],
    ['binding_missing', { WORKER_ENV: 'production', NEXTAUTH_SECRET: store }, new Error('x')],
    ['read_failed', { WORKER_ENV: 'development', NEXTAUTH_SECRET: store }, new Error('x')],
    ['missing', production, new SecretUnavailableError('missing')],
    ['not_granted', production, new SecretUnavailableError('not_granted')],
    ['denied', production, new SecretUnavailableError('denied')],
    ['unavailable', production, new SecretUnavailableError('unavailable')],
    ['read_failed', production, new Error('x')],
  ])('names %s from fixed values only', (reason, env, error) => {
    expect(secretRefusal(env, 'NEXTAUTH_SECRET', error)).toBe(reason);
  });
});
