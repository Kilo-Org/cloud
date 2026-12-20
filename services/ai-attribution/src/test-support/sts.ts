import type { BundleBinding } from '@kilocode/secrets-client';
import { stsBinding as sharedStsBinding } from '@kilocode/sts-contracts/testing';

/** A deterministic STS bundle binding for ai-attribution tests. */
export function stsBinding(secrets: Record<string, string>, missing: string[] = []): BundleBinding {
  return sharedStsBinding(secrets, {
    workload: 'kilo-ai-attribution',
    etag: '"test-bundle-fixture"',
    missing,
  });
}
