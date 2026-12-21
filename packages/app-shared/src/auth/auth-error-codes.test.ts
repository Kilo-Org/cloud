import { describe, expect, it } from 'vitest';

import { AUTH_ERROR_CODES, isAuthErrorType } from './auth-error-codes';
import { PENDING_LINK_FAILURE_REASONS } from './native-auth-contract';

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

  it.each(AUTH_ERROR_CODES)('accepts %s unchanged', code => {
    expect(isAuthErrorType(code)).toBe(true);
  });

  it.each([
    ['an unknown code', 'DISCOVERY_FAILED'],
    ['a callback fallback', 'UNKNOWN_CALLBACK_ERROR'],
    ['a lowercase code', 'turnstile_required'],
    ['an empty string', ''],
    ['a number', 42],
    ['null', null],
    ['undefined', undefined],
    ['an object', { code: 'BLOCKED' }],
  ])('rejects %s', (_label, value) => {
    expect(isAuthErrorType(value)).toBe(false);
  });

  it('keeps the overlapping pending-link reasons canonical auth error codes', () => {
    expect(PENDING_LINK_FAILURE_REASONS.filter(reason => isAuthErrorType(reason))).toEqual([
      'ACCOUNT-ALREADY-LINKED',
      'PROVIDER-ALREADY-LINKED',
      'LINKING-FAILED',
    ]);
  });
});
