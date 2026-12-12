import { describe, expect, it, jest } from '@jest/globals';

jest.mock('next/navigation', () => ({ usePathname: () => '/admin' }));
jest.mock('@tanstack/react-query', () => ({ useQuery: () => ({}) }));
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => ({}) }));
jest.mock('./StepUpSignInAgainButton', () => ({
  StepUpSignInAgainButton: () => null,
  resolveStepUpCallbackPath: () => '/admin',
}));

import { buildUtsPasskeyStepUpUrl } from './UtsStepUpButton';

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
