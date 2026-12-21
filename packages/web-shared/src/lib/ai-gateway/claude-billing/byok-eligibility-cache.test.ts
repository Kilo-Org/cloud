import { beforeEach, describe, expect, it } from '@jest/globals';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import {
  CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES,
  CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS,
  claudeBillingByokEligibilityCacheGeneration,
  invalidateAllClaudeBillingByokEligibility,
  invalidateClaudeBillingByokEligibility,
  readClaudeBillingByokEligibilityCache,
  resetClaudeBillingByokEligibilityCacheForTest,
  writeClaudeBillingByokEligibilityCache,
} from './byok-eligibility-cache';

describe('Claude billing BYOK eligibility cache', () => {
  beforeEach(() => {
    resetClaudeBillingByokEligibilityCacheForTest();
  });

  it('stores a status or null and expires it after the TTL', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    writeClaudeBillingByokEligibilityCache(
      'user:one',
      ClaudeBillingConnectionStatus.Connected,
      generation,
      1_000
    );
    writeClaudeBillingByokEligibilityCache('user:two', null, generation, 1_000);

    expect(readClaudeBillingByokEligibilityCache('user:one', 1_000)).toEqual({
      connectionStatus: ClaudeBillingConnectionStatus.Connected,
    });
    expect(readClaudeBillingByokEligibilityCache('user:two', 1_000)).toEqual({
      connectionStatus: null,
    });
    expect(
      readClaudeBillingByokEligibilityCache(
        'user:one',
        1_000 + CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS
      )
    ).toBeNull();
  });

  it('evicts the least-recently-used entry past the bound', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    for (let i = 0; i < CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES; i++) {
      writeClaudeBillingByokEligibilityCache(
        `user:${i}`,
        ClaudeBillingConnectionStatus.Connected,
        generation,
        1_000
      );
    }
    expect(readClaudeBillingByokEligibilityCache('user:0', 1_000)?.connectionStatus).toBe(
      ClaudeBillingConnectionStatus.Connected
    );

    writeClaudeBillingByokEligibilityCache(
      'user:new',
      ClaudeBillingConnectionStatus.Connected,
      generation,
      1_000
    );
    expect(readClaudeBillingByokEligibilityCache('user:0', 1_000)).not.toBeNull();
    expect(readClaudeBillingByokEligibilityCache('user:1', 1_000)).toBeNull();
  });

  it('drops stale writes after an invalidation bumps the generation', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    invalidateClaudeBillingByokEligibility('user:other');
    writeClaudeBillingByokEligibilityCache(
      'user:one',
      ClaudeBillingConnectionStatus.Connected,
      generation,
      1_000
    );
    expect(readClaudeBillingByokEligibilityCache('user:one', 1_000)).toBeNull();

    const current = claudeBillingByokEligibilityCacheGeneration();
    writeClaudeBillingByokEligibilityCache(
      'user:one',
      ClaudeBillingConnectionStatus.Connected,
      current,
      1_000
    );
    expect(readClaudeBillingByokEligibilityCache('user:one', 1_000)).toEqual({
      connectionStatus: ClaudeBillingConnectionStatus.Connected,
    });
    invalidateClaudeBillingByokEligibility('user:one');
    expect(readClaudeBillingByokEligibilityCache('user:one', 1_000)).toBeNull();
  });

  it('clears every entry on a global invalidation', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    writeClaudeBillingByokEligibilityCache(
      'user:one',
      ClaudeBillingConnectionStatus.BillingUnavailable,
      generation,
      1_000
    );
    invalidateAllClaudeBillingByokEligibility();

    expect(readClaudeBillingByokEligibilityCache('user:one', 1_000)).toBeNull();
    expect(claudeBillingByokEligibilityCacheGeneration()).toBeGreaterThan(generation);
  });
});
