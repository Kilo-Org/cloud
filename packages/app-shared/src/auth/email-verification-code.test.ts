import { describe, expect, it } from 'vitest';

import {
  EMAIL_VERIFICATION_CODE_LENGTH,
  EMAIL_VERIFICATION_CODE_PATTERN,
} from './email-verification-code';

describe('email verification code contract', () => {
  it('keeps the canonical six-digit length', () => {
    expect(EMAIL_VERIFICATION_CODE_LENGTH).toBe(6);
  });

  it('matches exactly the canonical number of ASCII digits', () => {
    expect(EMAIL_VERIFICATION_CODE_PATTERN.source).toBe(`^\\d{${EMAIL_VERIFICATION_CODE_LENGTH}}$`);
    expect(EMAIL_VERIFICATION_CODE_PATTERN.test('123456')).toBe(true);
    expect(EMAIL_VERIFICATION_CODE_PATTERN.test('000000')).toBe(true);
    expect(EMAIL_VERIFICATION_CODE_PATTERN.test('12345')).toBe(false);
    expect(EMAIL_VERIFICATION_CODE_PATTERN.test('1234567')).toBe(false);
    expect(EMAIL_VERIFICATION_CODE_PATTERN.test('12345a')).toBe(false);
    expect(EMAIL_VERIFICATION_CODE_PATTERN.test('٢٤٦٨١٠')).toBe(false);
  });
});
