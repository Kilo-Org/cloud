import { describe, expect, test } from '@jest/globals';
import { countryName } from './country-name';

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
