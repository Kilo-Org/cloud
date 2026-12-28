import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import {
  clientGeoHashKey,
  readOptionalUserDataExportSecret,
  readUserDataExportSecret,
  type UserDataExportSecretName,
} from './secrets';

afterEach(() => {
  vi.restoreAllMocks();
});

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
function stsBinding(bundle: BundleResult = okBundle(fullBundle)) {
  const called = Promise.withResolvers<void>();
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => {
    called.resolve();
    return bundle;
  });
  return { binding: { getBundle } satisfies BundleBinding, getBundle, called: called.promise };
}

/**
 * The binding call waits for the caller proof's WebCrypto operation, which fake timers do not
 * advance. Let the STS answer land before moving the clock past the first-load window, so the
 * recorded failure is the unavailable answer rather than the deadline winning the race.
 */
async function waitForBindingAnswer(sts: ReturnType<typeof stsBinding>): Promise<void> {
  await sts.called;
  await vi.advanceTimersByTimeAsync(0);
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

function captureWarnings() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const events = () => warn.mock.calls.map(([line]) => JSON.parse(String(line)));
  return { warn, events };
}

describe('readOptionalUserDataExportSecret', () => {
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  };

  it('returns undefined and logs bounded attribution for a missing secret', async () => {
    const sts = stsBinding(okBundle({}, ['NEXTAUTH_SECRET']));
    const { events } = captureWarnings();

    expect(
      await readOptionalUserDataExportSecret({ ...env, STS: sts.binding }, 'NEXTAUTH_SECRET')
    ).toBeUndefined();

    expect(events()).toEqual([
      expect.objectContaining({
        event: 'export_optional_secret_read_failed',
        service: 'user-data-export',
        secretName: 'NEXTAUTH_SECRET',
        errorName: 'SecretUnavailableError',
        reason: 'missing',
        failureCode: expect.any(String),
        retryable: false,
      }),
    ]);
  });

  it('returns undefined and logs retryable attribution when STS is unavailable', async () => {
    vi.useFakeTimers();
    try {
      const sts = stsBinding({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds: 30,
      });
      const { events } = captureWarnings();
      const read = readOptionalUserDataExportSecret(
        { ...env, STS: sts.binding },
        'NEXTAUTH_SECRET'
      );

      await waitForBindingAnswer(sts);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(await read).toBeUndefined();

      expect(events()).toEqual([
        expect.objectContaining({
          event: 'export_optional_secret_read_failed',
          service: 'user-data-export',
          secretName: 'NEXTAUTH_SECRET',
          errorName: 'SecretUnavailableError',
          reason: 'unavailable',
          failureCode: 'upstream_unavailable',
          retryable: true,
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a non-SecretUnavailableError when the STS binding is absent', async () => {
    const { events } = captureWarnings();

    expect(await readOptionalUserDataExportSecret(env, 'NEXTAUTH_SECRET')).toBeUndefined();

    const logged = events();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      event: 'export_optional_secret_read_failed',
      service: 'user-data-export',
      secretName: 'NEXTAUTH_SECRET',
      errorName: 'Error',
    });
    expect(logged[0]).not.toHaveProperty('reason');
    expect(logged[0]).not.toHaveProperty('failureCode');
  });

  it('treats an empty value as absent without logging a failure', async () => {
    const sts = stsBinding(okBundle({ ...fullBundle, NEXTAUTH_SECRET: '' }));
    const { warn } = captureWarnings();

    expect(
      await readOptionalUserDataExportSecret({ ...env, STS: sts.binding }, 'NEXTAUTH_SECRET')
    ).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns a present value without logging a failure', async () => {
    const sts = stsBinding();
    const { warn } = captureWarnings();

    expect(
      await readOptionalUserDataExportSecret({ ...env, STS: sts.binding }, 'NEXTAUTH_SECRET')
    ).toBe('bundle-value');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('clientGeoHashKey', () => {
  it('returns undefined and logs attribution when the optional key is missing', async () => {
    const sts = stsBinding(okBundle({}, ['CLIENT_GEO_HASH_KEY']));
    const { events } = captureWarnings();

    expect(
      await clientGeoHashKey({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: sts.binding,
      })
    ).toBeUndefined();

    expect(events()).toEqual([
      expect.objectContaining({
        event: 'export_optional_secret_read_failed',
        service: 'user-data-export',
        secretName: 'CLIENT_GEO_HASH_KEY',
        errorName: 'SecretUnavailableError',
        reason: 'missing',
        retryable: false,
      }),
    ]);
  });

  it('returns undefined and logs retryable attribution when STS is unavailable', async () => {
    vi.useFakeTimers();
    try {
      const sts = stsBinding({
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds: 30,
      });
      const { events } = captureWarnings();
      const read = clientGeoHashKey({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: sts.binding,
      });

      await waitForBindingAnswer(sts);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(await read).toBeUndefined();

      expect(events()).toEqual([
        expect.objectContaining({
          event: 'export_optional_secret_read_failed',
          service: 'user-data-export',
          secretName: 'CLIENT_GEO_HASH_KEY',
          errorName: 'SecretUnavailableError',
          reason: 'unavailable',
          failureCode: 'upstream_unavailable',
          retryable: true,
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns undefined and logs attribution without STS', async () => {
    const { events } = captureWarnings();

    expect(await clientGeoHashKey({})).toBeUndefined();
    expect(events()).toEqual([
      expect.objectContaining({
        event: 'export_optional_secret_read_failed',
        secretName: 'CLIENT_GEO_HASH_KEY',
        errorName: 'Error',
      }),
    ]);
  });

  it('uses the local binding without logging a failure', async () => {
    const { warn } = captureWarnings();

    expect(await clientGeoHashKey({ CLIENT_GEO_HASH_KEY: 'synthetic-local-key' })).toBe(
      'synthetic-local-key'
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
