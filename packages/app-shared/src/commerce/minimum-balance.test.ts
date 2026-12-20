import { describe, expect, it } from 'vitest';

import {
  CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE,
  INSUFFICIENT_CREDITS_MESSAGE,
  MINIMUM_BALANCE_DOLLARS,
  MINIMUM_BALANCE_MICRODOLLARS,
} from './minimum-balance';
import { MICRODOLLARS_PER_DOLLAR } from '../utils';

describe('minimum balance constants', () => {
  it('keeps the canonical dollar floor and derives microdollars from it', () => {
    expect(MINIMUM_BALANCE_DOLLARS).toBe(1);
    expect(MINIMUM_BALANCE_MICRODOLLARS).toBe(MINIMUM_BALANCE_DOLLARS * MICRODOLLARS_PER_DOLLAR);
    expect(MINIMUM_BALANCE_MICRODOLLARS).toBe(1_000_000);
  });

  it('formats both user-facing messages from the dollar floor', () => {
    expect(INSUFFICIENT_CREDITS_MESSAGE).toBe('Insufficient credits: $1 minimum required');
    expect(INSUFFICIENT_CREDITS_MESSAGE).toBe(
      `Insufficient credits: $${MINIMUM_BALANCE_DOLLARS} minimum required`
    );
    expect(CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE).toBe(
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.'
    );
    expect(CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE).toBe(
      `Insufficient credits. Please add at least $${MINIMUM_BALANCE_DOLLARS} to continue using Cloud Agent.`
    );
  });
});
