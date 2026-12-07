import { describe, expect, it } from 'vitest';
import { eventPruneDue } from './event-pruning.js';

describe('eventPruneDue', () => {
  it('is due only while a deadline exists and has passed', () => {
    expect(eventPruneDue(undefined, 1_000)).toBe(false);
    expect(eventPruneDue(null, 1_000)).toBe(false);
    expect(eventPruneDue(1_001, 1_000)).toBe(false);
    expect(eventPruneDue(1_000, 1_000)).toBe(true);
    expect(eventPruneDue(999, 1_000)).toBe(true);
  });
});
