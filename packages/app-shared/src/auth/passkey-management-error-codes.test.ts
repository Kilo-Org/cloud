import { describe, expect, it } from 'vitest';

import { PASSKEY_MANAGEMENT_ERROR_CODES } from './passkey-management-error-codes';

describe('passkey management error codes', () => {
  it('pins the exact wire values', () => {
    expect(PASSKEY_MANAGEMENT_ERROR_CODES).toEqual({
      required: 'PASSKEY_MANAGEMENT_REQUIRED',
      authorizationInvalid: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
      deviceUnsupported: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED',
      invalidCode: 'INVALID_CODE',
      invalidTicket: 'INVALID_TICKET',
      codeInProgress: 'CODE_IN_PROGRESS',
      tooManyAttempts: 'TOO_MANY_ATTEMPTS',
      emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
      ssoNotRequired: 'SSO_NOT_REQUIRED',
      ssoApprovalInvalid: 'SSO_APPROVAL_INVALID',
      ssoApprovalPending: 'SSO_APPROVAL_PENDING',
    });
  });
});
