import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  clientGeoHashKey,
  readSessionSyncSecret,
  type SessionSyncSecretsEnv,
  type SessionSyncSecretName,
} from './secrets';

const NAMES: SessionSyncSecretName[] = ['NEXTAUTH_SECRET', 'SESSION_SYNC_SECRET'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'session-sync',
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

describe('readSessionSyncSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(
      await readSessionSyncSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['SESSION_SYNC_SECRET']));
    await expect(
      readSessionSyncSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'SESSION_SYNC_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(
      readSessionSyncSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ENVIRONMENT: 'production',
          NEXTAUTH_SECRET: 'unused-local-value',
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
  });

  it('ignores the local binding flag in production and reads the STS bundle', async () => {
    const sts = stsBinding();
    const get = vi.fn(async () => 'local-signing-key');
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ENVIRONMENT: 'production',
      SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
      SESSION_SYNC_SECRET: { get },
      STS: sts.binding,
    };
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET')).toBe('bundle-value');
    expect(get).not.toHaveBeenCalled();
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('keeps raw-local string bindings', async () => {
    const env = {
      ENVIRONMENT: 'development',
      SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
      SESSION_SYNC_SECRET: 'local-signing-key',
    };
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET')).toBe('local-signing-key');
  });

  it('does not pin a too-short staging signing key before it rotates', async () => {
    const get = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('short')
      .mockResolvedValueOnce('staging-signing-key');
    const env = { ENVIRONMENT: 'staging', SESSION_SYNC_SECRET: { get } };
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', undefined, 12)).toBe('short');
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', undefined, 12)).toBe(
      'staging-signing-key'
    );
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', undefined, 12)).toBe(
      'staging-signing-key'
    );
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };

    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-value');
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET')).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('returns a bundle value that is empty as stored', async () => {
    const sts = stsBinding(okBundle({ ...fullBundle, NEXTAUTH_SECRET: '' }));

    expect(
      await readSessionSyncSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'NEXTAUTH_SECRET'
      )
    ).toBe('');
  });
});

describe('clientGeoHashKey', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureWarnings() {
    return vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  function loggedPayload(warn: ReturnType<typeof captureWarnings>) {
    expect(warn).toHaveBeenCalledOnce();
    const [line] = warn.mock.calls[0]!;
    expect(typeof line).toBe('string');
    return JSON.parse(line as string) as Record<string, unknown>;
  }

  it('returns a direct local string binding without resolving or warning', async () => {
    const warn = captureWarnings();
    const getBundle = vi.fn<BundleBinding['getBundle']>(async () => okBundle(fullBundle));
    const env: SessionSyncSecretsEnv = {
      CLIENT_GEO_HASH_KEY: 'direct-hash-key',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: { getBundle },
    };
    expect(await clientGeoHashKey(env)).toBe('direct-hash-key');
    expect(getBundle).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a bounded warning for an unprovisioned bundled secret', async () => {
    const warn = captureWarnings();
    const sts = stsBinding(okBundle({}, ['CLIENT_GEO_HASH_KEY']));
    const env: SessionSyncSecretsEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };
    expect(await clientGeoHashKey(env)).toBeUndefined();
    expect(loggedPayload(warn)).toEqual({
      event: 'session_sync_client_geo_hash_key_read_failed',
      secretName: 'CLIENT_GEO_HASH_KEY',
      reason: 'missing',
      errorName: 'SecretUnavailableError',
      failureCode: 'configuration',
      retryable: false,
    });
  });

  it('logs a retryable warning when STS is unavailable', async () => {
    const warn = captureWarnings();
    const env: SessionSyncSecretsEnv = {
      ENVIRONMENT: 'staging',
      CLIENT_GEO_HASH_KEY: {
        get: async () => {
          throw new SecretUnavailableError('unavailable', {
            code: 'upstream_unavailable',
          });
        },
      },
    };
    expect(await clientGeoHashKey(env)).toBeUndefined();
    expect(loggedPayload(warn)).toEqual({
      event: 'session_sync_client_geo_hash_key_read_failed',
      secretName: 'CLIENT_GEO_HASH_KEY',
      reason: 'unavailable',
      errorName: 'SecretUnavailableError',
      failureCode: 'upstream_unavailable',
      retryable: true,
    });
  });

  it('logs a bounded warning when the STS binding is missing', async () => {
    const warn = captureWarnings();
    const env: SessionSyncSecretsEnv = {
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    };
    expect(await clientGeoHashKey(env)).toBeUndefined();
    expect(loggedPayload(warn)).toEqual({
      event: 'session_sync_client_geo_hash_key_read_failed',
      secretName: 'CLIENT_GEO_HASH_KEY',
      reason: 'read_failed',
      errorName: 'WorkerSecretsConfigError',
      failureCode: 'STS_BINDING_MISSING',
    });
  });

  it('does not leak raw error details when a local binding rejects', async () => {
    const warn = captureWarnings();
    const env: SessionSyncSecretsEnv = {
      ENVIRONMENT: 'staging',
      CLIENT_GEO_HASH_KEY: {
        get: async () => {
          const error = new Error('secret-value-should-not-leak');
          error.name = 'DynamicSecretName';
          throw error;
        },
      },
    };
    expect(await clientGeoHashKey(env)).toBeUndefined();
    const payload = loggedPayload(warn);
    expect(payload).toEqual({
      event: 'session_sync_client_geo_hash_key_read_failed',
      secretName: 'CLIENT_GEO_HASH_KEY',
      reason: 'read_failed',
      errorName: 'Error',
    });
    expect(JSON.stringify(payload)).not.toContain('secret-value-should-not-leak');
    expect(JSON.stringify(payload)).not.toContain('DynamicSecretName');
  });

  it('classifies a non-Error rejection without leaking it', async () => {
    const warn = captureWarnings();
    const env: SessionSyncSecretsEnv = {
      ENVIRONMENT: 'staging',
      CLIENT_GEO_HASH_KEY: {
        get: async () => {
          throw 'secret-value-should-not-leak';
        },
      },
    };
    expect(await clientGeoHashKey(env)).toBeUndefined();
    const payload = loggedPayload(warn);
    expect(payload).toEqual({
      event: 'session_sync_client_geo_hash_key_read_failed',
      secretName: 'CLIENT_GEO_HASH_KEY',
      reason: 'read_failed',
      errorName: 'NonErrorThrow',
    });
    expect(JSON.stringify(payload)).not.toContain('secret-value-should-not-leak');
  });

  it('logs a bounded warning for an unprovisioned staging direct binding', async () => {
    const warn = captureWarnings();
    const env: SessionSyncSecretsEnv = { ENVIRONMENT: 'staging' };
    expect(await clientGeoHashKey(env)).toBeUndefined();
    expect(loggedPayload(warn)).toEqual({
      event: 'session_sync_client_geo_hash_key_read_failed',
      secretName: 'CLIENT_GEO_HASH_KEY',
      reason: 'read_failed',
      errorName: 'Error',
    });
  });
});
