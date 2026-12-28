import { AUTH_ERROR_CODES } from '@kilocode/app-shared/auth';
import {
  SHARED_AUTH_ERRORS,
  STANDARD_OAUTH_ERRORS,
  canonicalAuthErrorCode,
  classifyAuthError,
} from './auth-error-classification';

describe('classifyAuthError', () => {
  test.each(['DIFFERENT-OAUTH', 'different-oauth', 'Different-OAuth'])(
    'gives %s the non-retryable DIFFERENT-OAUTH guidance',
    code => {
      expect(canonicalAuthErrorCode(code)).toBe('DIFFERENT-OAUTH');
      expect(classifyAuthError(code)).toEqual({
        kind: 'failed',
        specificGuidance: true,
        retryable: false,
      });
    }
  );

  test.each([
    ['INVALID_VERIFICATION', true],
    ['IP_MISMATCH', true],
    ['SIGNUP-RATE-LIMITED', false],
  ])('classifies %s as retryable: %s', (code, retryable) => {
    expect(classifyAuthError(code)).toEqual({
      kind: 'failed',
      specificGuidance: true,
      retryable,
    });
  });

  test('a lower-case retryable app error keeps its retry', () => {
    expect(classifyAuthError('linking-failed')).toEqual({
      kind: 'failed',
      specificGuidance: true,
      retryable: true,
    });
  });

  test.each(['access_denied', 'AccessDenied', 'Verification'])(
    'gives the provider refusal %s its non-retryable guidance',
    code => {
      expect(canonicalAuthErrorCode(code)).toBe(code);
      expect(classifyAuthError(code)).toEqual({
        kind: 'failed',
        specificGuidance: true,
        retryable: false,
      });
    }
  );

  test.each(['access_denied', 'AccessDenied'])(
    'does not tell a non-retryable %s refusal to try again',
    code => {
      const body = STANDARD_OAUTH_ERRORS[code]?.body;
      expect(body?.kind).toBe('text');
      if (body?.kind === 'text') {
        expect(body.text.toLowerCase()).not.toContain('try again');
      }
    }
  );

  test.each(Object.entries(STANDARD_OAUTH_ERRORS))(
    'gives standard OAuth error %s specific guidance',
    (code, descriptor) => {
      expect(canonicalAuthErrorCode(code)).toBe(code);
      expect(classifyAuthError(code)).toEqual({
        kind: 'failed',
        specificGuidance: true,
        retryable: descriptor.retryable,
      });
    }
  );

  test.each(['blocked', 'Blocked', 'BLOCKED'])('shows %s as blocked', code => {
    expect(canonicalAuthErrorCode(code)).toBe('BLOCKED');
    expect(classifyAuthError(code)).toEqual({ kind: 'blocked' });
  });

  test.each(['account-deleted', 'Account-Deleted'])(
    'gives %s the non-retryable ACCOUNT-DELETED outcome',
    code => {
      expect(canonicalAuthErrorCode(code)).toBe('ACCOUNT-DELETED');
      expect(classifyAuthError(code)).toEqual({
        kind: 'failed',
        specificGuidance: false,
        retryable: false,
      });
    }
  );

  test.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
    'treats the object key %s as an unknown code',
    code => {
      expect(canonicalAuthErrorCode(code)).toBe(code);
      expect(classifyAuthError(code)).toEqual({
        kind: 'failed',
        specificGuidance: false,
        retryable: true,
      });
    }
  );

  test.each(['SIGN-IN-METHOD-SSO-REQUIRED', 'sign-in-method-sso-required'])(
    'gives %s the non-retryable SSO-required guidance',
    code => {
      expect(canonicalAuthErrorCode(code)).toBe('SIGN-IN-METHOD-SSO-REQUIRED');
      expect(classifyAuthError(code)).toEqual({
        kind: 'failed',
        specificGuidance: true,
        retryable: false,
      });
    }
  );

  test.each(AUTH_ERROR_CODES.filter(code => code !== 'BLOCKED'))(
    'gives shared auth error %s specific guidance',
    code => {
      expect(Object.hasOwn(SHARED_AUTH_ERRORS, code)).toBe(true);
      expect(classifyAuthError(code)).toMatchObject({
        kind: 'failed',
        specificGuidance: true,
        retryable: SHARED_AUTH_ERRORS[code as keyof typeof SHARED_AUTH_ERRORS].retryable,
      });
    }
  );

  test('an unknown code stays generic and retryable', () => {
    expect(classifyAuthError('something-else')).toEqual({
      kind: 'failed',
      specificGuidance: false,
      retryable: true,
    });
  });
});
