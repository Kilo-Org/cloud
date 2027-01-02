import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertStsSecretReaderContract,
  makeBundleBinding,
  makeOkBundle,
  TEST_STS_BROKER_HMAC_KEY,
} from '@kilocode/secrets-client/testing';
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

describe('readSessionIngestSecret', () => {
  it('enforces the shared STS secret reader contract', async () => {
    await assertStsSecretReaderContract({
      workload: 'session-ingest',
      names: NAMES,
      missingName: 'INTERNAL_API_SECRET',
      readSecret: readSessionIngestSecret,
      buildEnv: sts => ({ STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY, STS: sts }),
      noStsEnv: { STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY },
    });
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
    const empty = makeBundleBinding(
      makeOkBundle('session-ingest', { SESSION_SHARE_JWT_SECRET: '' })
    );
    const served = makeBundleBinding(
      makeOkBundle('session-ingest', { SESSION_SHARE_JWT_SECRET: 'bundle-share' })
    );

    await readSessionIngestSecret(
      { STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY, STS: empty.binding },
      'SESSION_SHARE_JWT_SECRET'
    );
    expect(markerLines(log)).toEqual([]);

    const env = { STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY, STS: served.binding };
    await readSessionIngestSecret(env, 'SESSION_SHARE_JWT_SECRET');
    await readSessionIngestSecret(env, 'SESSION_SHARE_JWT_SECRET');

    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('bundle-share');
  });
});
