import { describe, expect, test } from '@jest/globals';
import { countryName, isCountryCode } from './country-name';

describe('countryName', () => {
  test('uses common English names', () => {
    expect(countryName('US')).toBe('United States');
    expect(countryName('KP')).toBe('North Korea');
    expect(countryName('RU')).toBe('Russia');
  });

  test('falls back to the code when it has no name', () => {
    expect(countryName('XX')).toBe('XX');
  });
});

describe('isCountryCode', () => {
  test('accepts valid ISO 3166-1 alpha-2 codes, including KP', () => {
    expect(isCountryCode('US')).toBe(true);
    expect(isCountryCode('KP')).toBe(true);
    expect(isCountryCode('us')).toBe(true);
  });

  test('rejects numeric, longer, and unknown codes', () => {
    expect(isCountryCode('840')).toBe(false);
    expect(isCountryCode('USA')).toBe(false);
    expect(isCountryCode('XX')).toBe(false);
    expect(isCountryCode('')).toBe(false);
  });
});
