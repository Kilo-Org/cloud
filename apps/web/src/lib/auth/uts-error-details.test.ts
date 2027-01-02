import { describe, expect, it } from '@jest/globals';

import { errorDetails } from './uts-error-details';

describe('errorDetails', () => {
  it('keeps a safe top-level code even when a safe cause code exists', () => {
    const error = Object.assign(new Error('top'), {
      code: 'E_TOP',
      cause: { code: 'E_CAUSE' },
    });

    expect(errorDetails(error)).toEqual({ name: 'Error', code: 'E_TOP' });
  });

  it('falls back to a safe cause code when the top-level code is missing', () => {
    expect(errorDetails({ cause: { code: 'E_CAUSE' } })).toEqual({
      name: 'object',
      code: 'E_CAUSE',
    });
  });

  it('falls back to a safe cause code when the top-level code fails sanitization', () => {
    for (const code of ['policy unavailable with spaces', 'E:BAD!', '', 'A'.repeat(65)]) {
      expect(errorDetails({ code, cause: { code: 'E_CAUSE' } })).toEqual({
        name: 'object',
        code: 'E_CAUSE',
      });
    }
  });

  it('falls back to a safe cause code when the top-level code is not a string', () => {
    for (const code of [123, null, { nested: true }, true]) {
      expect(errorDetails({ code, cause: { code: 'E_CAUSE' } })).toEqual({
        name: 'object',
        code: 'E_CAUSE',
      });
    }
  });

  it('omits code when neither top-level nor cause code passes sanitization', () => {
    expect(errorDetails({ code: 'E:BAD', cause: { code: 'C BAD' } })).toEqual({ name: 'object' });
    expect(errorDetails({ code: 'E:BAD', cause: null })).toEqual({ name: 'object' });
    expect(errorDetails({ code: 'E:BAD', cause: 'E_CAUSE' })).toEqual({ name: 'object' });
  });

  it('accepts 1 and 64 character codes and rejects 65 character codes', () => {
    const codeOne = 'A';
    const code64 = 'A'.repeat(64);
    const code65 = 'A'.repeat(65);

    expect(errorDetails({ code: codeOne })).toEqual({ name: 'object', code: codeOne });
    expect(errorDetails({ code: code64 })).toEqual({ name: 'object', code: code64 });
    expect(errorDetails({ code: code65 })).toEqual({ name: 'object' });
    expect(errorDetails({ cause: { code: code65 } })).toEqual({ name: 'object' });
  });

  it('sanitizes name and falls back to Error for unsafe or non-string names', () => {
    expect(errorDetails({ name: 'CustomError' })).toEqual({ name: 'CustomError' });
    expect(errorDetails({ name: 'bad name' })).toEqual({ name: 'Error' });
    expect(errorDetails({ name: 'N'.repeat(65) })).toEqual({ name: 'Error' });
    expect(errorDetails({ name: 42 })).toEqual({ name: 'object' });
    expect(errorDetails('primitive')).toEqual({ name: 'string' });
    expect(errorDetails(undefined)).toEqual({ name: 'undefined' });
    expect(errorDetails(null)).toEqual({ name: 'object' });
    expect(errorDetails(new Error('boom'))).toEqual({ name: 'Error' });
  });

  it('preserves status only for integer numbers', () => {
    expect(errorDetails({ status: 503 })).toEqual({ name: 'object', status: 503 });
    expect(errorDetails({ status: 503.5 })).toEqual({ name: 'object' });
    expect(errorDetails({ status: '503' })).toEqual({ name: 'object' });
    expect(errorDetails({ status: NaN })).toEqual({ name: 'object' });
  });
});
