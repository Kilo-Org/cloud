// Test-only STS stand-in pieces for the canary tests, taken from the shared contract fixture. The
// default key id stays `test-kid`, which these tests' assertions name.

import {
  serviceClaims,
  signToken,
  testSigner as sharedTestSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

export { serviceClaims, signToken, type TestSigner };

/** The shared signer with the key id these canary tests default to. */
export async function testSigner(kid = 'test-kid'): Promise<TestSigner> {
  return sharedTestSigner(kid);
}
