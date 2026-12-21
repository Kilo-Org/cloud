import type { BundleBinding } from '@kilocode/secrets-client';
import { stsBinding as createStsBinding } from '@kilocode/sts-contracts/testing';

/** A deterministic STS bundle binding for tests that exercise a secret read. */
export function stsBinding(
  secrets: Record<string, string | undefined>,
  workload = 'session-sync'
): BundleBinding {
  return createStsBinding({ secrets, workload, etag: '"test-bundle-fixture"' });
}
