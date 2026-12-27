import { describe, expect, it, vi } from 'vitest';
import {
  SecretUnavailableError,
  WORKER_SECRET_CONTRACTS,
  type BundleBinding,
} from '@kilocode/secrets-client';
import { BINDINGS, readLatencyIngestSecret, type LatencyIngestSecretName } from './secrets.js';

const NAMES: LatencyIngestSecretName[] = Object.values(BINDINGS);
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'latency-ingest',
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
function stsBinding(
  reply: BundleBinding['getBundle'] = async () => okBundle({ NEXTAUTH_SECRET: 'bundle-nextauth' })
) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(reply);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readLatencyIngestSecret', () => {
  it.each(NAMES)('reads %s from the STS bundle', async name => {
    const sts = stsBinding(async () => okBundle({ [name]: 'bundle-value' }));

    expect(
      await readLatencyIngestSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          WORKER_ENV: 'production',
          STS: sts.binding,
        },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(async () => okBundle({}, ['NEXTAUTH_SECRET']));

    await expect(
      readLatencyIngestSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          WORKER_ENV: 'production',
          STS: sts.binding,
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('refuses an empty value the bundle carries', async () => {
    const sts = stsBinding(async () => okBundle({ NEXTAUTH_SECRET: '' }));

    await expect(
      readLatencyIngestSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          WORKER_ENV: 'production',
          STS: sts.binding,
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toMatchObject({
      name: 'LatencyIngestSecretConfigError',
      reason: 'empty',
      message: expect.stringMatching(/is empty in the STS bundle/),
    });
  });

  it('fails closed without the STS binding even when a plain value is present', async () => {
    await expect(
      readLatencyIngestSecret(
        { WORKER_ENV: 'production', NEXTAUTH_SECRET: 'unused-plain-value' },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toMatchObject({
      name: 'LatencyIngestSecretConfigError',
      reason: 'binding_missing',
      message: expect.stringMatching(/STS service binding is missing/),
    });
  });

  it('throws when STS denies the bundle request', async () => {
    const sts = stsBinding(async () => ({ status: 'denied', reason: 'unknown_workload' }));

    await expect(
      readLatencyIngestSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          WORKER_ENV: 'production',
          STS: sts.binding,
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('reads the plain development value without consulting STS', async () => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'development',
      NEXTAUTH_SECRET: 'dev-plain-value',
      STS: sts.binding,
    };

    expect(await readLatencyIngestSecret(env, 'NEXTAUTH_SECRET')).toBe('dev-plain-value');
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('exposes the shared contract bindings as BINDINGS', () => {
    expect(BINDINGS).toBe(WORKER_SECRET_CONTRACTS['latency-ingest'].bindings);
  });

  it('refuses an unmapped development key instead of returning another secret', async () => {
    await expect(
      readLatencyIngestSecret(
        { WORKER_ENV: 'development', NEXTAUTH_SECRET: 'dev-plain-value' },
        'UNMAPPED_SECRET' as LatencyIngestSecretName
      )
    ).rejects.toMatchObject({
      name: 'LatencyIngestSecretConfigError',
      reason: 'not_configured',
      message: expect.stringMatching(/UNMAPPED_SECRET is not configured/),
    });
  });

  it('throws when the development value is missing', async () => {
    await expect(
      readLatencyIngestSecret({ WORKER_ENV: 'development' }, 'NEXTAUTH_SECRET')
    ).rejects.toMatchObject({
      name: 'LatencyIngestSecretConfigError',
      reason: 'not_configured',
      message: expect.stringMatching(/NEXTAUTH_SECRET is not configured/),
    });
  });

  it('throws when the development value is empty', async () => {
    await expect(
      readLatencyIngestSecret({ WORKER_ENV: 'development', NEXTAUTH_SECRET: '' }, 'NEXTAUTH_SECRET')
    ).rejects.toMatchObject({
      name: 'LatencyIngestSecretConfigError',
      reason: 'empty',
      message: expect.stringMatching(/NEXTAUTH_SECRET is not configured/),
    });
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
      STS: sts.binding,
    };

    expect(await readLatencyIngestSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nextauth');
    expect(await readLatencyIngestSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nextauth');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it.each([
    { label: 'absent', env: {} },
    { label: 'empty', env: { WORKER_ENV: '' } },
    { label: 'misspelled', env: { WORKER_ENV: 'Production' } },
  ])('fails closed when WORKER_ENV is $label', async ({ env }) => {
    const sts = stsBinding();

    await expect(
      readLatencyIngestSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          NEXTAUTH_SECRET: 'unused-plain-value',
          STS: sts.binding,
          ...env,
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toMatchObject({
      name: 'LatencyIngestSecretConfigError',
      reason: 'invalid_environment',
      message: 'WORKER_ENV must be either "production" or "development"',
    });
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});
