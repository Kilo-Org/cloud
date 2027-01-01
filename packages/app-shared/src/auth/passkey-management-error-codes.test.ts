import { describe, expect, it } from 'vitest';

import { PASSKEY_MANAGEMENT_ERROR_CODES } from './passkey-management-error-codes';

describe('passkey management error codes', () => {
  it('pins the exact wire values and keeps them unique', () => {
    expect(PASSKEY_MANAGEMENT_ERROR_CODES).toEqual({
      required: 'PASSKEY_MANAGEMENT_REQUIRED',
      authorizationInvalid: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
      deviceUnsupported: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED',
      invalidCode: 'INVALID_CODE',
      invalidTicket: 'INVALID_TICKET',
      tooManyAttempts: 'TOO_MANY_ATTEMPTS',
      codeInProgress: 'CODE_IN_PROGRESS',
      ssoNotRequired: 'SSO_NOT_REQUIRED',
      ssoApprovalInvalid: 'SSO_APPROVAL_INVALID',
      ssoApprovalPending: 'SSO_APPROVAL_PENDING',
      ssoError: 'SSO_ERROR',
      emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
      rateLimited: 'RATE_LIMITED',
      payloadTooLarge: 'PAYLOAD_TOO_LARGE',
      invalidRequest: 'INVALID_REQUEST',
    });
    const codes = Object.values(PASSKEY_MANAGEMENT_ERROR_CODES);
    expect(new Set(codes).size).toBe(codes.length);
  });
});
