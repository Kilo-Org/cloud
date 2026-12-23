import { BENCHMARK_BOT } from '@kilocode/uts-contracts';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import { stsBinding as createStsBinding } from '@kilocode/sts-contracts/testing';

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
  workload = BENCHMARK_BOT.workload
): BundleBinding & ServiceTokenBinding {
  return createStsBinding({
    secrets,
    workload,
    etag: '"auto-routing-benchmark-fixture"',
  });
}
