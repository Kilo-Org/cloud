import { expect, it } from 'vitest';
import { nativeRefusalKey } from './auth-error-messages';

it('uses the email confirmation message when native sign-in cannot verify the account email', () => {
  expect(nativeRefusalKey('email_unverified')).toBe('authErrors.emailUnverified');
});

it('uses the grant limit message when native sign-in hits the active grant cap', () => {
  expect(nativeRefusalKey('grant_limit')).toBe('authErrors.grantLimit');
});

it('uses the different-sign-in-method message when the email belongs to another account method', () => {
  expect(nativeRefusalKey('method_in_use')).toBe('authErrors.differentOauth');
});
