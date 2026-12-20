import { stsBinding as sharedStsBinding } from '@kilocode/sts-contracts/testing';

/** A deterministic STS bundle binding for session-sync tests. */
export function stsBinding(secrets: Record<string, string | undefined>, workload = 'session-sync') {
  return sharedStsBinding(secrets, {
    workload,
    etag: '"test-bundle-fixture"',
  });
}
