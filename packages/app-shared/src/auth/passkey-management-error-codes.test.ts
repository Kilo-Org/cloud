import { describe, expect, it } from 'vitest';

import { PASSKEY_MANAGEMENT_ERROR_CODES } from './passkey-management-error-codes';

describe('passkey management error codes', () => {
  it('pins the exact wire values', () => {
    expect(PASSKEY_MANAGEMENT_ERROR_CODES).toEqual({
      required: 'PASSKEY_MANAGEMENT_REQUIRED',
      authorizationInvalid: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
      deviceUnsupported: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED',
    });
  });
});
