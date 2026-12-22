import type { BundleBinding } from '@kilocode/secrets-client';
import { stsBinding as createStsBinding } from '@kilocode/sts-contracts/testing';

/** A deterministic STS bundle binding for unit tests that exercise a secret read. */
export function stsBinding(secrets: Record<string, string>, missing: string[] = []): BundleBinding {
  return createStsBinding({
    secrets,
    workload: 'kilo-ai-attribution',
    etag: '"test-bundle-fixture"',
    missing,
  });
}
