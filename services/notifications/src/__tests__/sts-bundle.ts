import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import { vi } from 'vitest';

/** A synthetic production bundle that serves `secrets` and reports `missing` as missing. */
export function okBundle(secrets: Record<string, string>, missing: string[] = []): BundleResult {
  return {
    status: 'ok',
    workload: 'notifications',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-26T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

/** A fresh binding per call: the secrets client keeps one bundle per binding for the isolate. */
export function stsBinding(result: BundleResult) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => result);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}
