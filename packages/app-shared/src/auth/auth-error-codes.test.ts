import { describe, expect, it } from 'vitest';

import { AUTH_ERROR_CODES } from './auth-error-codes';

describe('auth error codes', () => {
  it('keeps the exact canonical wire list', () => {
    expect(AUTH_ERROR_CODES).toEqual([
      'BLOCKED',
      'DIFFERENT-OAUTH',
      'ACCOUNT-ALREADY-LINKED',
      'PROVIDER-ALREADY-LINKED',
      'LINKING-FAILED',
      'USER-NOT-FOUND',
      'UNKNOWN-ERROR',
      'TURNSTILE_REQUIRED',
      'SYSTEM_ERROR',
      'INVALID_VERIFICATION',
      'IP_MISMATCH',
      'SIGNUP-RATE-LIMITED',
      'SIGNUP-STEP-UP',
      'SIGNUP-UNAVAILABLE',
      'EMAIL-ALREADY-USED',
      'EMAIL-SIGNUP-DISABLED',
      'ADMISSION_REQUIRED',
      'SSO_ERROR',
      'EMAIL-REQUIRED',
      'SIGN-IN-METHOD-SSO-REQUIRED',
    ]);
  });

  it('contains no duplicate codes', () => {
    expect(new Set(AUTH_ERROR_CODES).size).toBe(AUTH_ERROR_CODES.length);
  });
});
