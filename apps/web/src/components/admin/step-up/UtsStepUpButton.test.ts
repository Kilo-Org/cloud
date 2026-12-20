import { afterEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('next/navigation', () => ({ usePathname: () => '/admin' }));
jest.mock('@tanstack/react-query', () => ({ useQuery: () => ({}) }));
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => ({}) }));
jest.mock('./StepUpSignInAgainButton', () => ({
  StepUpSignInAgainButton: () => null,
  resolveStepUpCallbackPath: () => '/admin',
}));

import { isUtsStepUpAdminPath } from './admin-return-path';
import { buildUtsPasskeyStepUpUrl, currentAdminReturnPath } from './UtsStepUpButton';

const ISSUER = 'https://uts.kiloapps.io';

describe('buildUtsPasskeyStepUpUrl', () => {
  const SESSION_ID = '11111111-1111-4111-8111-111111111111';

  it('builds the issuer step-up URL for an admin path', () => {
    expect(buildUtsPasskeyStepUpUrl(ISSUER, '/admin/signing-keys')).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin%2Fsigning-keys`
    );
  });

  it('binds the URL to the Web session when one is given', () => {
    expect(buildUtsPasskeyStepUpUrl(ISSUER, '/admin/signing-keys', SESSION_ID)).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin%2Fsigning-keys&session_id=${SESSION_ID}`
    );
  });

  it('omits a malformed session id', () => {
    expect(buildUtsPasskeyStepUpUrl(ISSUER, '/admin', 'not-a-uuid')).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin`
    );
  });

  it('falls back to /admin for anything that is not an admin path', () => {
    for (const path of [
      '/users/sign_in',
      'https://evil.test/admin',
      '/admin//evil.test',
      '/admin@evil.test',
      String.raw`/\evil.test/admin`,
    ]) {
      expect(buildUtsPasskeyStepUpUrl(ISSUER, path)).toBe(
        `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin`
      );
    }
  });
});

describe('isUtsStepUpAdminPath', () => {
  it('matches UTS-backed admin routes and their subpaths or queries', () => {
    for (const path of [
      '/admin/secrets',
      '/admin/secrets?tab=production',
      '/admin/secrets/',
      '/admin/secrets/nested',
      '/admin/secrets#confirm_code=abc',
      '/admin/read-proxy',
      '/admin/read-proxy?q=1',
      '/admin/read-proxy/',
      '/admin/read-proxy/nested',
      '/admin/signing-keys',
      '/admin/signing-keys?view=revoked',
      '/admin/signing-keys/',
      '/admin/signing-keys/nested',
    ]) {
      expect(isUtsStepUpAdminPath(path)).toBe(true);
    }
  });

  it('rejects ordinary admin routes, prefix collisions, dot-segment escapes, and unsafe paths', () => {
    for (const path of [
      '/admin',
      '/admin/users',
      '/admin/users/123',
      '/admin/organizations',
      '/admin/secrets-other',
      '/admin/read-proxy-v2',
      '/admin/signing-keys-v2',
      '/admin/secrets/../users',
      '/admin/read-proxy/../users',
      '/admin/signing-keys/../users',
      'https://evil.test/admin/secrets',
      '/admin/secrets//evil',
      '/admin/secrets@evil',
      String.raw`/admin/secrets\evil`,
    ]) {
      expect(isUtsStepUpAdminPath(path)).toBe(false);
    }
  });
});

describe('currentAdminReturnPath', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it('keeps the validated pathname when only the query string is rejected', () => {
    for (const search of [
      '?email=alice@example.com',
      '?source=https://example.test',
      `?pad=${'a'.repeat(2100)}`,
    ]) {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { pathname: '/admin/secrets', search } },
      });
      expect(currentAdminReturnPath()).toBe('/admin/secrets');
    }
  });
});
