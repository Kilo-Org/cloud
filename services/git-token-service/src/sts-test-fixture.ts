import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import type { GitTokenServiceSecretName } from './secrets';

function testBundle(workload: string, values: Record<string, string | undefined>) {
  const secrets: Record<string, { value: string; version: number }> = {};
  const missing: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) missing.push(name);
    else secrets[name] = { value, version: 1 };
  }
  return {
    status: 'ok',
    workload,
    environment: 'production',
    etag: '"test-bundle-fixture"',
    stale: false,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    secrets,
    missing,
  } satisfies BundleResult;
}

/**
 * The STS SecretsBroker fixture: the bundle the service reads and a mint that answers
 * `unavailable` unless a test supplies its own.
 */
export function testSts(
  values: Partial<Record<GitTokenServiceSecretName, string>>
): BundleBinding & MintBinding {
  return {
    getBundle: async () => testBundle('git-token-service', values),
    mintTokens: async () => ({ status: 'unavailable', retryAfterSeconds: 30 }),
  };
}
