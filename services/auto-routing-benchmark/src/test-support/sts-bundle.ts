import type { BundleBinding } from '@kilocode/secrets-client';

/**
 * A deterministic STS bundle binding for unit tests that exercise a secret read. Values that are
 * `undefined` are reported missing, which the client turns into `SecretUnavailableError`.
 */
export function stsBinding(
  secrets: Record<string, string | undefined>,
  workload = 'auto-routing-benchmark'
): BundleBinding {
  return {
    getBundle: async () => {
      const present = Object.entries(secrets).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      );
      const missing = Object.entries(secrets)
        .filter(([, value]) => value === undefined)
        .map(([name]) => name);
      return {
        status: 'ok',
        workload,
        environment: 'production',
        etag: '"test-bundle"',
        stale: false,
        fetchedAt: '2026-12-02T00:00:00.000Z',
        secrets: Object.fromEntries(
          present.map(([name, value]) => [name, { value, version: 1 }])
        ),
        missing,
      };
    },
  } as BundleBinding;
}
