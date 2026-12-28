import { expect, it } from 'vitest';
import { AUTH_ERROR_CODES } from '@kilocode/app-shared/auth';
import { mapErrorKey, nativeRefusalKey, SHARED_AUTH_ERROR_KEYS } from './auth-error-messages';

it('uses the email confirmation message when native sign-in cannot verify the account email', () => {
  expect(nativeRefusalKey('email_unverified')).toBe('authErrors.emailUnverified');
});

it('uses the grant limit message when native sign-in hits the active grant cap', () => {
  expect(nativeRefusalKey('grant_limit')).toBe('authErrors.grantLimit');
});

it('uses the different-sign-in-method message when the email belongs to another account method', () => {
  expect(nativeRefusalKey('method_in_use')).toBe('authErrors.differentOauth');
});

it('maps every shared auth error code onto a catalog key', () => {
  expect(Object.keys(SHARED_AUTH_ERROR_KEYS).sort()).toEqual([...AUTH_ERROR_CODES].sort());
  for (const code of AUTH_ERROR_CODES) {
    expect(mapErrorKey(code)).toMatch(/^authErrors\./);
  }
});

it('keeps the existing shared auth error copy', () => {
  expect(mapErrorKey('EMAIL-ALREADY-USED')).toBe('authErrors.differentOauth');
  expect(mapErrorKey('SSO_ERROR')).toBe('authErrors.ssoError');
  expect(mapErrorKey('ADMISSION_REQUIRED')).toBe('authErrors.admissionRequired');
});

it('keeps generic copy for a refused sign-in method link instead of the SSO sign-in prompt', () => {
  expect(mapErrorKey('SIGN-IN-METHOD-SSO-REQUIRED')).toBe('authErrors.default');
});
