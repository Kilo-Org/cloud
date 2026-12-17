import { canonicalAuthErrorCode, classifyAuthError } from './auth-error-classification';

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

  test('a lower-case retryable app error keeps its retry', () => {
    expect(classifyAuthError('linking-failed')).toEqual({
      kind: 'failed',
      specificGuidance: true,
      retryable: true,
    });
  });

  test.each(['access_denied', 'AccessDenied', 'Verification'])(
    'keeps the exact spelling of the provider refusal %s',
    code => {
      expect(canonicalAuthErrorCode(code)).toBe(code);
      expect(classifyAuthError(code)).toEqual({
        kind: 'failed',
        specificGuidance: false,
        retryable: false,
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
