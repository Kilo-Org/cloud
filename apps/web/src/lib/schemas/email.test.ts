import { describe, it, expect } from '@jest/globals';
import { validateMagicLinkSignupEmail, MAGIC_LINK_EMAIL_ERRORS } from './email';

describe('validateMagicLinkSignupEmail', () => {
  it('should accept valid lowercase email without +', () => {
    const result = validateMagicLinkSignupEmail('user@example.com');
    expect(result).toEqual({ valid: true, error: null });
  });

  it('should reject email with uppercase characters', () => {
    const result = validateMagicLinkSignupEmail('User@Example.com');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.LOWERCASE });
  });

  it('should reject email with + character for non-kilocode domains', () => {
    const result = validateMagicLinkSignupEmail('user+tag@example.com');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.NO_PLUS });
  });

  it('should allow email with + character for @kilocode.ai domain', () => {
    const result = validateMagicLinkSignupEmail('user+tag@kilocode.ai');
    expect(result).toEqual({ valid: true, error: null });
  });

  it('should allow email with + character for @kilo.ai domain', () => {
    const result = validateMagicLinkSignupEmail('user+tag@kilo.ai');
    expect(result).toEqual({ valid: true, error: null });
  });

  it('should reject email with + character for lookalike domains ending in kilocode.ai or kilo.ai', () => {
    // @henkkilocode.ai / @fakekilo.ai end with internal domains but are not exact matches
    expect(validateMagicLinkSignupEmail('mark+klaas@henkkilocode.ai')).toEqual({
      valid: false,
      error: MAGIC_LINK_EMAIL_ERRORS.NO_PLUS,
    });
    expect(validateMagicLinkSignupEmail('user+tag@fakekilo.ai')).toEqual({
      valid: false,
      error: MAGIC_LINK_EMAIL_ERRORS.NO_PLUS,
    });
  });

  it('should reject email with both uppercase and +', () => {
    // Uppercase check happens first
    const result = validateMagicLinkSignupEmail('User+tag@Example.com');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.LOWERCASE });
  });

  it('should reject uppercase @kilocode.ai email even with +', () => {
    // Uppercase check happens first, even for kilocode.ai
    const result = validateMagicLinkSignupEmail('User+tag@kilocode.ai');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.LOWERCASE });
  });

  it('should reject an address without a valid email format', () => {
    const result = validateMagicLinkSignupEmail('not-an-email');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.INVALID_FORMAT });
  });

  it('should reject an invalid format before the signup policy rules', () => {
    const result = validateMagicLinkSignupEmail('NOT-AN-EMAIL');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.INVALID_FORMAT });
  });

  it('should reject an uppercase address in a single-letter domain', () => {
    const result = validateMagicLinkSignupEmail('A@b.com');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.LOWERCASE });
  });

  it('should reject a plus address outside the kilocode.ai domain', () => {
    const result = validateMagicLinkSignupEmail('a+b@example.com');
    expect(result).toEqual({ valid: false, error: MAGIC_LINK_EMAIL_ERRORS.NO_PLUS });
  });
});
