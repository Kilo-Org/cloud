import { expect, it } from 'vitest';
import { nativeRefusalKey } from './auth-error-messages';

it('uses the email confirmation message when native sign-in cannot verify the account email', () => {
  expect(nativeRefusalKey('email_unverified')).toBe('authErrors.emailUnverified');
  expect(nativeRefusalKey('grant_limit')).toBe('authErrors.grantLimit');
});
