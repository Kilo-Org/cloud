import { describe, expect, it } from 'vitest';

import { AUTH_ERROR_CODES } from './error-codes';
import { ADMISSION_REQUIRED, PENDING_LINK_FAILURES } from './native-auth-contract';
import { SIGN_IN_METHOD_SSO_REQUIRED_ERROR } from './sign-in-methods';

describe('AUTH_ERROR_CODES', () => {
  it('lists every shared server auth error code once', () => {
    expect(AUTH_ERROR_CODES).toHaveLength(20);
    expect(new Set(AUTH_ERROR_CODES).size).toBe(AUTH_ERROR_CODES.length);
  });

  it('includes the pending-link failures and SSO-required wire code', () => {
    expect(AUTH_ERROR_CODES).toEqual(
      expect.arrayContaining([
        ADMISSION_REQUIRED,
        PENDING_LINK_FAILURES.accountAlreadyLinked,
        PENDING_LINK_FAILURES.providerAlreadyLinked,
        PENDING_LINK_FAILURES.linkingFailed,
        SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
      ])
    );
  });
});
