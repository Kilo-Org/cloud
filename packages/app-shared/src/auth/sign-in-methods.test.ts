import { describe, expect, it } from 'vitest';

import { SIGN_IN_METHOD_SSO_REQUIRED_ERROR } from './sign-in-methods';

describe('SIGN_IN_METHOD_SSO_REQUIRED_ERROR', () => {
  it('keeps the wire code clients match on', () => {
    expect(SIGN_IN_METHOD_SSO_REQUIRED_ERROR).toBe('SIGN-IN-METHOD-SSO-REQUIRED');
  });
});
