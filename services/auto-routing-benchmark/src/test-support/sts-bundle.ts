import type { BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';

/** The same `STS` handle as the web service-token client declares it. */
type ServiceTokenBinding = NonNullable<WebInternalAuthEnv['STS']>;

/**
 * A deterministic STS binding for unit tests that exercise a secret read. Values that are
 * `undefined` are reported missing, which the client turns into `SecretUnavailableError`. The
 * ETag must satisfy `BundleEtagSchema` (16-96 base64url characters) or the client treats the
 * answer as a transport error. Minting is not part of the reader's contract, so the tests that
 * only read fail loudly when one mints.
 */
export function stsBinding(
  secrets: Record<string, string | undefined>,
  workload = 'auto-routing-benchmark'
): BundleBinding & ServiceTokenBinding {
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
        etag: '"auto-routing-benchmark-fixture"',
        stale: false,
        fetchedAt: '2026-12-02T00:00:00.000Z',
        secrets: Object.fromEntries(present.map(([name, value]) => [name, { value, version: 1 }])),
        missing,
      };
    },
    mintTokens: async () => {
      throw new Error('unexpected service token mint');
    },
  } as BundleBinding & ServiceTokenBinding;
}
