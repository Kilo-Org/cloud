import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { register } from './instrumentation';
import { config, proxy } from './proxy';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('ai-gateway retired staging target guard', () => {
  it('matches every gateway route including explicit inference routes and catch-all', () => {
    expect(config.matcher).toEqual(['/:path*']);
  });

  it('refuses requests with 503 when VERCEL_TARGET_ENV is staging', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_TARGET_ENV: 'staging',
    });

    const response = proxy();
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('retired');
  });

  it('allows requests to proceed on production', () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_TARGET_ENV: 'production',
    });

    const response = proxy();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
  });

  it('refuses runtime startup in instrumentation.register() when VERCEL_TARGET_ENV is staging', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_TARGET_ENV: 'staging',
      NEXT_RUNTIME: 'edge',
    });

    await expect(register()).rejects.toThrow('The staging Vercel target is retired');
  });
});
