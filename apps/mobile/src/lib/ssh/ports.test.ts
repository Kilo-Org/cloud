import { describe, expect, it } from 'vitest';

import { portSchema } from './database';
import { isValidPort, parsePort } from './ports';

describe('isValidPort', () => {
  it('accepts the inclusive boundaries', () => {
    expect(isValidPort(1)).toBe(true);
    expect(isValidPort(65535)).toBe(true);
    expect(isValidPort(22)).toBe(true);
  });

  it('rejects values outside the range and non-integers', () => {
    for (const value of [
      0,
      65536,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(isValidPort(value)).toBe(false);
    }
  });
});

describe('parsePort', () => {
  it('trims text and returns the number for valid ports', () => {
    expect(parsePort('22')).toBe(22);
    expect(parsePort(' 1 ')).toBe(1);
    expect(parsePort('65535')).toBe(65535);
  });

  it('returns null for empty, non-numeric, fractional, and out-of-range text', () => {
    for (const text of ['', '   ', '0', '65536', '-1', '1.5', 'abc', '22abc']) {
      expect(parsePort(text)).toBeNull();
    }
  });
});

describe('portSchema', () => {
  it('shares the same port range as isValidPort', () => {
    expect(portSchema.safeParse(1).success).toBe(true);
    expect(portSchema.safeParse(65535).success).toBe(true);
    for (const value of [0, 65536, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(portSchema.safeParse(value).success).toBe(false);
    }
  });
});
