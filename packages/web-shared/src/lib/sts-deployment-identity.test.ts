import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { STS_ISSUERS } from '@kilocode/sts-contracts';

// The Vercel identity is faked with a creation counter and a read-only probe, as the other STS
// transport tests fake it: the deployment identity map must build it once per issuer per process.

jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
}));

let mockCreations = 0;
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => {
    mockCreations += 1;
    return Object.assign(async () => 'exchanged-identity-token', {
      invalidate: async () => true,
      isExchangedTokenHeld: async () => true,
    });
  }),
}));

/** A fresh module copy, as another Next.js bundle layer would load it. */
async function freshModule(reset: boolean = true) {
  jest.resetModules();
  const mod = await import('./sts-deployment-identity');
  if (reset) mod.resetDeploymentStsIdentityCacheForTest();
  return mod;
}

beforeEach(() => {
  mockCreations = 0;
});

describe('deploymentStsIdentity', () => {
  test('memoizes one source per issuer and exposes its exchanged-token probe', async () => {
    const { deploymentStsIdentity } = await freshModule();
    const first = deploymentStsIdentity(STS_ISSUERS.production);
    expect(deploymentStsIdentity(STS_ISSUERS.production)).toBe(first);
    expect(mockCreations).toBe(1);
    await expect(first()).resolves.toBe('exchanged-identity-token');
    await expect(first.isExchangedTokenHeld?.()).resolves.toBe(true);
  });

  test('two bundle-layer module copies share one process identity source', async () => {
    const first = await freshModule();
    const identity = first.deploymentStsIdentity(STS_ISSUERS.production);
    expect(mockCreations).toBe(1);

    // A second module copy must find the first copy's source on `globalThis` instead of
    // building (and exchanging through) a new one.
    const second = await freshModule(false);
    expect(second.deploymentStsIdentity(STS_ISSUERS.production)).toBe(identity);
    expect(mockCreations).toBe(1);
  });

  test('the reset helper forgets the memoized sources', async () => {
    const { deploymentStsIdentity, resetDeploymentStsIdentityCacheForTest } = await freshModule();
    const first = deploymentStsIdentity(STS_ISSUERS.production);
    resetDeploymentStsIdentityCacheForTest();
    expect(deploymentStsIdentity(STS_ISSUERS.production)).not.toBe(first);
    expect(mockCreations).toBe(2);
  });
});
