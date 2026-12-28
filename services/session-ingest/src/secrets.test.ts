import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readSessionIngestSecret,
  resetStsReadMarkerForTest,
  STS_SOURCE_READ_EVENT,
  type SessionIngestSecretName,
} from './secrets';

const NAMES: SessionIngestSecretName[] = [
  'NEXTAUTH_SECRET',
  'INTERNAL_API_SECRET',
  'SESSION_SHARE_JWT_SECRET',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'session-ingest',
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

describe('readSessionIngestSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundled-value' }));
    await expect(
      readSessionIngestSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).resolves.toBe('bundled-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name not served by STS', async () => {
    const sts = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    await expect(
      readSessionIngestSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without STS', async () => {
    await expect(
      readSessionIngestSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key' },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };
    expect(await readSessionIngestSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readSessionIngestSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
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
    const empty = stsBinding(okBundle({ SESSION_SHARE_JWT_SECRET: '' }));
    const served = stsBinding(okBundle({ SESSION_SHARE_JWT_SECRET: 'bundle-share' }));

    await readSessionIngestSecret(
      { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: empty.binding },
      'SESSION_SHARE_JWT_SECRET'
    );
    expect(markerLines(log)).toEqual([]);

    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: served.binding,
    };
    await readSessionIngestSecret(env, 'SESSION_SHARE_JWT_SECRET');
    await readSessionIngestSecret(env, 'SESSION_SHARE_JWT_SECRET');

    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-share');
  });
});
