import { stsBinding as sharedStsBinding } from '@kilocode/sts-contracts/testing';

/** A deterministic STS binding for auto-routing tests, carrying auto-routing's fixture ETag. */
export function stsBinding(secrets: Record<string, string | undefined>, workload = 'auto-routing') {
  return sharedStsBinding(secrets, {
    workload,
    etag: '"auto-routing-fixture"',
  });
}
