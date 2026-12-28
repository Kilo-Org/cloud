import { describe, expect, jest, test } from '@jest/globals';
import type * as RouteModule from '@/app/.well-known/passkey-endpoints/route';

jest.mock('@kilocode/web-shared/lib/constants', () => ({ APP_URL: 'https://app.kilo.ai' }));

// This repo's transform does not hoist `jest.mock` above the static imports, so the route, which
// reads the mocked `APP_URL`, is required here.
const { GET, HEAD, OPTIONS } = jest.requireActual<typeof RouteModule>(
  '@/app/.well-known/passkey-endpoints/route'
);

describe('GET /.well-known/passkey-endpoints', () => {
  test('serves enroll and manage URLs on the app origin as application/json', async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')?.split(';')[0]).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    expect(await response.json()).toEqual({
      enroll: 'https://app.kilo.ai/connected-accounts',
      manage: 'https://app.kilo.ai/connected-accounts',
    });
  });

  test('HEAD returns the same headers with an empty body', async () => {
    const getResponse = GET();
    const response = HEAD();

    expect(response.status).toBe(200);
    for (const header of [
      'content-type',
      'cache-control',
      'access-control-allow-origin',
      'access-control-allow-methods',
      'cross-origin-resource-policy',
    ]) {
      expect(response.headers.get(header)).toBe(getResponse.headers.get(header));
    }
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    expect(await response.text()).toBe('');
  });

  test('OPTIONS preflight answers 204 with CORS headers and no caching', async () => {
    const response = OPTIONS();

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
    expect(response.headers.get('access-control-allow-headers')).toBe('Accept');
    expect(response.headers.get('access-control-max-age')).toBe('86400');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    expect(await response.text()).toBe('');
  });
});
