import { describe, expect, it } from 'vitest';
import {
  GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA,
  PLAY_INTEGRITY_DAILY_DECODE_BUDGETS,
} from './play-integrity';

describe('Play Integrity daily decode budgets', () => {
  it('defaults to Google quota of 10,000 decodes per day', () => {
    expect(GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA).toBe(10_000);
  });

  it('allocates positive integer daily budgets summing within the provider quota', () => {
    const allocations = Object.values(PLAY_INTEGRITY_DAILY_DECODE_BUDGETS);
    for (const allocation of allocations) {
      expect(Number.isInteger(allocation)).toBe(true);
      expect(allocation).toBeGreaterThan(0);
    }
    const total = allocations.reduce((sum, allocation) => sum + allocation, 0);
    expect(total).toBeLessThanOrEqual(GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA);
  });
});
