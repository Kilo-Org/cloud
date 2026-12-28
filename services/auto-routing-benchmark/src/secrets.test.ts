import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { BUNDLE_REVALIDATE_AFTER_SECONDS, type BundleResult } from '@kilocode/sts-contracts';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import { createSystemOneClient } from './openrouter';
import {
  readAutoRoutingBenchmarkSecret,
  readOptionalAutoRoutingBenchmarkSecret,
  type AutoRoutingBenchmarkSecretName,
} from './secrets';
import { stsBinding as makeStsBinding } from './test-support/sts-bundle';

const NAMES: AutoRoutingBenchmarkSecretName[] = [
  'BENCHMARK_CASE_CAPABILITY_SECRET',
  'INTERNAL_API_SECRET',
  'OPENROUTER_API_KEY',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'auto-routing-benchmark',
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
  const getBundle = vi.fn<StsBinding['getBundle']>(async () => bundle);
  const mintTokens = vi.fn<StsBinding['mintTokens']>();
  return { binding: { getBundle, mintTokens } satisfies StsBinding, getBundle };
}

describe('readAutoRoutingBenchmarkSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(
      await readAutoRoutingBenchmarkSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['OPENROUTER_API_KEY']));
    await expect(
      readAutoRoutingBenchmarkSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'OPENROUTER_API_KEY'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(readAutoRoutingBenchmarkSecret({}, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };

    expect(await readAutoRoutingBenchmarkSecret(env, 'INTERNAL_API_SECRET')).toBe(
      'bundle-internal'
    );
    expect(await readAutoRoutingBenchmarkSecret(env, 'INTERNAL_API_SECRET')).toBe(
      'bundle-internal'
    );
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});

describe('readOptionalAutoRoutingBenchmarkSecret', () => {
  it('answers the value when the bundle serves the name', async () => {
    const STS = makeStsBinding({ BENCHMARK_CASE_CAPABILITY_SECRET: 'split-value' });
    await expect(
      readOptionalAutoRoutingBenchmarkSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS },
        'BENCHMARK_CASE_CAPABILITY_SECRET'
      )
    ).resolves.toBe('split-value');
  });

  it('answers undefined when the bundle does not serve it yet', async () => {
    const STS = makeStsBinding({});
    await expect(
      readOptionalAutoRoutingBenchmarkSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS },
        'BENCHMARK_CASE_CAPABILITY_SECRET'
      )
    ).resolves.toBeUndefined();
  });

  it('still fails closed without the STS binding', async () => {
    await expect(
      readOptionalAutoRoutingBenchmarkSecret({}, 'BENCHMARK_CASE_CAPABILITY_SECRET')
    ).rejects.toThrow(/STS service binding is missing/);
  });
});

it('honors a broker denial after a warm classifier key read', async () => {
  const STS = makeStsBinding({ OPENROUTER_API_KEY: 'synthetic-key' });
  const getBundle = vi.spyOn(STS, 'getBundle');
  const env = { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS };
  await expect(createSystemOneClient(env)).resolves.toMatchObject({ apiKey: 'synthetic-key' });

  const denied = { status: 'denied', reason: 'environment_mismatch' } as const;
  const refresh = Promise.withResolvers<BundleResult>();
  getBundle.mockReturnValueOnce(refresh.promise);
  const clock = vi
    .spyOn(Date, 'now')
    .mockReturnValue(Date.now() + BUNDLE_REVALIDATE_AFTER_SECONDS * 1000 + 1);
  try {
    const waitUntil = vi.fn<(p: Promise<unknown>) => void>();
    await expect(createSystemOneClient(env, { waitUntil })).resolves.toMatchObject({
      apiKey: 'synthetic-key',
    });
    expect(waitUntil).toHaveBeenCalledOnce();
    refresh.resolve(denied);
    await Promise.all(waitUntil.mock.calls.map(([p]) => p));
    expect(getBundle).toHaveBeenCalledTimes(2);
    await expect(createSystemOneClient(env)).rejects.toMatchObject({ reason: 'denied' });
  } finally {
    refresh.resolve(denied);
    clock.mockRestore();
  }
});
