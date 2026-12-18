import { describe, expect, test } from '@jest/globals';
import { GET, HEAD } from '@/app/.well-known/change-password/route';

// Like `webauthn-related-origins.test.ts`, this `.well-known` route's test lives under `lib/auth`.
describe('/.well-known/change-password', () => {
  test.each([
    ['GET', GET],
    ['HEAD', HEAD],
  ])('%s sends a password manager to the uncached sign-in methods page', (_method, handler) => {
    const response = handler();

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/connected-accounts');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
