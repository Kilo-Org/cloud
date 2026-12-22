import { describe, expect, it } from 'vitest';

import { AUTH_ERROR_CODES } from './auth-error-codes';
import {
  PENDING_LINK_FAILURE_ACCOUNT_ALREADY_LINKED,
  PENDING_LINK_FAILURE_FALLBACK,
  PENDING_LINK_FAILURE_LINKING_FAILED,
  PENDING_LINK_FAILURE_PROVIDER_ALREADY_LINKED,
  PENDING_LINK_FAILURE_REASONS,
} from './native-auth-contract';

describe('canonical auth error codes', () => {
  it('pins every wire string byte-for-byte', () => {
    expect(AUTH_ERROR_CODES).toEqual({
      blocked: 'BLOCKED',
      differentOAuth: 'DIFFERENT-OAUTH',
      accountAlreadyLinked: 'ACCOUNT-ALREADY-LINKED',
      providerAlreadyLinked: 'PROVIDER-ALREADY-LINKED',
      linkingFailed: 'LINKING-FAILED',
      userNotFound: 'USER-NOT-FOUND',
      unknownError: 'UNKNOWN-ERROR',
      turnstileRequired: 'TURNSTILE_REQUIRED',
      systemError: 'SYSTEM_ERROR',
      invalidVerification: 'INVALID_VERIFICATION',
      ipMismatch: 'IP_MISMATCH',
      signupRateLimited: 'SIGNUP-RATE-LIMITED',
      signupStepUp: 'SIGNUP-STEP-UP',
      signupUnavailable: 'SIGNUP-UNAVAILABLE',
      emailAlreadyUsed: 'EMAIL-ALREADY-USED',
      emailSignupDisabled: 'EMAIL-SIGNUP-DISABLED',
      admissionRequired: 'ADMISSION_REQUIRED',
      ssoError: 'SSO_ERROR',
      emailRequired: 'EMAIL-REQUIRED',
      signInMethodSsoRequired: 'SIGN-IN-METHOD-SSO-REQUIRED',
    });
  });

  it('derives the pending-link failure reasons from the canonical codes', () => {
    expect(PENDING_LINK_FAILURE_ACCOUNT_ALREADY_LINKED).toBe(AUTH_ERROR_CODES.accountAlreadyLinked);
    expect(PENDING_LINK_FAILURE_PROVIDER_ALREADY_LINKED).toBe(
      AUTH_ERROR_CODES.providerAlreadyLinked
    );
    expect(PENDING_LINK_FAILURE_LINKING_FAILED).toBe(AUTH_ERROR_CODES.linkingFailed);
    expect(PENDING_LINK_FAILURE_FALLBACK).toBe(AUTH_ERROR_CODES.linkingFailed);
    expect(PENDING_LINK_FAILURE_REASONS).toEqual([
      'EXPIRED',
      'WRONG_ACCOUNT',
      AUTH_ERROR_CODES.accountAlreadyLinked,
      AUTH_ERROR_CODES.providerAlreadyLinked,
      AUTH_ERROR_CODES.linkingFailed,
    ]);
  });
});
