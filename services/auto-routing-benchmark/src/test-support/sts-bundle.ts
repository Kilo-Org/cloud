import { stsBinding as sharedStsBinding } from '@kilocode/sts-contracts/testing';

/** A deterministic STS binding for benchmark tests, carrying the benchmark fixture ETag. */
export function stsBinding(
  secrets: Record<string, string | undefined>,
  workload = 'auto-routing-benchmark'
) {
  return sharedStsBinding(secrets, {
    workload,
    etag: '"auto-routing-benchmark-fixture"',
  });
}
