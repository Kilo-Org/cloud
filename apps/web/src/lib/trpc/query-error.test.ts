import { describe, expect, it } from '@jest/globals';
import {
  NON_RETRYABLE_QUERY_ERROR_CODES,
  getQueryErrorCode,
  isRetryableQueryError,
} from './query-error';

describe('getQueryErrorCode', () => {
  it('extracts a code from error.data.code', () => {
    expect(getQueryErrorCode({ data: { code: 'NOT_FOUND' } })).toBe('NOT_FOUND');
  });

  it('extracts a code from error.shape.data.code', () => {
    expect(getQueryErrorCode({ shape: { data: { code: 'FORBIDDEN' } } })).toBe('FORBIDDEN');
  });

  it('prefers error.data.code over error.shape.data.code', () => {
    expect(
      getQueryErrorCode({
        data: { code: 'BAD_REQUEST' },
        shape: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      })
    ).toBe('BAD_REQUEST');
  });

  it('returns undefined for missing or non-string codes and non-object errors', () => {
    expect(getQueryErrorCode(null)).toBeUndefined();
    expect(getQueryErrorCode(undefined)).toBeUndefined();
    expect(getQueryErrorCode('string-error')).toBeUndefined();
    expect(getQueryErrorCode(42)).toBeUndefined();
    expect(getQueryErrorCode({})).toBeUndefined();
    expect(getQueryErrorCode({ data: { code: 404 } })).toBeUndefined();
    expect(getQueryErrorCode({ shape: { data: { code: null } } })).toBeUndefined();
  });
});

describe('isRetryableQueryError', () => {
  it('treats every non-retryable code as non-retryable', () => {
    for (const code of [
      'BAD_REQUEST',
      'FORBIDDEN',
      'METHOD_NOT_SUPPORTED',
      'NOT_FOUND',
      'PAYLOAD_TOO_LARGE',
      'UNAUTHORIZED',
    ]) {
      expect(isRetryableQueryError({ data: { code } })).toBe(false);
      expect(isRetryableQueryError({ shape: { data: { code } } })).toBe(false);
    }
  });

  it('includes the expected non-retryable codes', () => {
    expect([...NON_RETRYABLE_QUERY_ERROR_CODES].sort()).toEqual([
      'BAD_REQUEST',
      'FORBIDDEN',
      'METHOD_NOT_SUPPORTED',
      'NOT_FOUND',
      'PAYLOAD_TOO_LARGE',
      'UNAUTHORIZED',
    ]);
  });

  it('treats other string codes as retryable', () => {
    expect(isRetryableQueryError({ data: { code: 'INTERNAL_SERVER_ERROR' } })).toBe(true);
    expect(isRetryableQueryError({ shape: { data: { code: 'TIMEOUT' } } })).toBe(true);
  });

  it('treats errors without a string code as retryable', () => {
    expect(isRetryableQueryError(undefined)).toBe(true);
    expect(isRetryableQueryError(null)).toBe(true);
    expect(isRetryableQueryError('boom')).toBe(true);
    expect(isRetryableQueryError(new Error('boom'))).toBe(true);
    expect(isRetryableQueryError({ data: { code: 500 } })).toBe(true);
  });
});
