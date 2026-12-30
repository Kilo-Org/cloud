import { describe, expect, it } from 'vitest';

import { PASSKEY_MANAGEMENT_ERROR_CODES } from './passkey-management-error-codes';
import { passkeyOptionsEnvelopeSchema } from './passkey-options-envelope';

describe('passkey management error codes', () => {
  it('pins the exact wire values', () => {
    expect(PASSKEY_MANAGEMENT_ERROR_CODES).toEqual({
      required: 'PASSKEY_MANAGEMENT_REQUIRED',
      authorizationInvalid: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
      deviceUnsupported: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED',
      invalidCode: 'INVALID_CODE',
      invalidTicket: 'INVALID_TICKET',
      tooManyAttempts: 'TOO_MANY_ATTEMPTS',
      codeInProgress: 'CODE_IN_PROGRESS',
      ssoError: 'SSO_ERROR',
      ssoNotRequired: 'SSO_NOT_REQUIRED',
      ssoApprovalInvalid: 'SSO_APPROVAL_INVALID',
      ssoApprovalPending: 'SSO_APPROVAL_PENDING',
      emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
    });
    const codes = Object.values(PASSKEY_MANAGEMENT_ERROR_CODES);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('passkey options envelope', () => {
  it('accepts a non-empty challenge id and a plain object options payload', () => {
    expect(
      passkeyOptionsEnvelopeSchema.safeParse({
        challengeId: 'challenge-1',
        options: { challenge: 'fixture' },
      }).success
    ).toBe(true);
  });

  it('rejects an empty challenge id or a non-plain options payload', () => {
    expect(passkeyOptionsEnvelopeSchema.safeParse({ challengeId: '', options: {} }).success).toBe(
      false
    );
    expect(
      passkeyOptionsEnvelopeSchema.safeParse({ challengeId: 'challenge-1', options: null }).success
    ).toBe(false);
    expect(
      passkeyOptionsEnvelopeSchema.safeParse({ challengeId: 'challenge-1', options: [] }).success
    ).toBe(false);
    expect(
      passkeyOptionsEnvelopeSchema.safeParse({ challengeId: 'challenge-1', options: 'x' }).success
    ).toBe(false);
  });
});
