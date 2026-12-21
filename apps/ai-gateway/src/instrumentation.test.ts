import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { register } from './instrumentation';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('ai-gateway retired staging target startup guard', () => {
  it('refuses runtime startup in instrumentation.register() when VERCEL_TARGET_ENV is staging', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_TARGET_ENV: 'staging',
      NEXT_RUNTIME: 'edge',
    });

    await expect(register()).rejects.toThrow('The staging Vercel target is retired');
  });

  it('allows non-staging startup in instrumentation.register()', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_TARGET_ENV: 'production',
      NEXT_RUNTIME: 'edge',
    });

    await expect(register()).resolves.toBeUndefined();
  });
});
