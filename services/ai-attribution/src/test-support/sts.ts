import type { BundleBinding } from '@kilocode/secrets-client';

/** A deterministic STS bundle binding for unit tests that exercise a secret read. */
export function stsBinding(
  secrets: Record<string, string>,
  missing: string[] = []
): BundleBinding {
  return {
    getBundle: async () => ({
      status: 'ok',
      workload: 'kilo-ai-attribution',
      environment: 'production',
      etag: '"test-bundle-fixture"',
      stale: false,
      fetchedAt: '2026-12-02T00:00:00.000Z',
      secrets: Object.fromEntries(
        Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
      ),
      missing,
    }),
  } as BundleBinding;
}
