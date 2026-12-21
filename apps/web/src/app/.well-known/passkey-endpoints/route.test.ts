import { describe, expect, test } from '@jest/globals';

import { GET, HEAD } from './route';

describe('GET /.well-known/passkey-endpoints', () => {
  test('returns the JSON passkey endpoints document pointing at connected accounts', async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');

    const body = (await response.json()) as { enroll: string; manage: string };
    expect(Object.keys(body).sort()).toEqual(['enroll', 'manage']);
    for (const value of [body.enroll, body.manage]) {
      const url = new URL(value);
      expect(url.protocol).toMatch(/^https?:$/);
      expect(url.pathname).toBe('/connected-accounts');
    }
  });

  test('HEAD returns the same status and headers with an empty body', async () => {
    const get = GET();
    const head = HEAD();

    expect(head.status).toBe(get.status);
    expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'));
    expect(head.headers.get('cache-control')).toBe(get.headers.get('cache-control'));
    expect(head.headers.get('access-control-allow-origin')).toBe('*');
    expect(head.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    await expect(head.text()).resolves.toBe('');
  });
});
