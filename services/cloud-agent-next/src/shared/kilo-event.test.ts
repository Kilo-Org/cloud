import { describe, expect, it } from 'vitest';
import { isRecord } from './kilo-event.js';

describe('isRecord', () => {
  it('returns false for arrays', () => {
    expect(isRecord([])).toBe(false);
    expect(isRecord([{ sessionID: 'ses_array' }])).toBe(false);
  });

  it('returns true only for non-null objects', () => {
    expect(isRecord({ sessionID: 'ses_object' })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord('session')).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});
