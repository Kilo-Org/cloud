import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES,
  CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS,
  claudeBillingByokEligibilityCacheGeneration,
  claudeBillingByokEligibilityOwnerKey,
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

  it('normalizes personal and organization owner keys', () => {
    expect(claudeBillingByokEligibilityOwnerKey({ kind: 'personal', kiloUserId: 'user-1' })).toBe(
      'user:user-1'
    );
    expect(
      claudeBillingByokEligibilityOwnerKey({ kind: 'organization', organizationId: 'ORG-1' })
    ).toBe('org:org-1');
    expect(
      claudeBillingByokEligibilityOwnerKey({ kind: 'organization', organizationId: 'org-1' })
    ).toBe('org:org-1');
  });

  it('stores the boolean result until the TTL expires', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    writeClaudeBillingByokEligibilityCache('user:user-1', true, generation, 1_000);

    expect(readClaudeBillingByokEligibilityCache('user:user-1', 1_000)).toBe(true);
    expect(
      readClaudeBillingByokEligibilityCache(
        'user:user-1',
        1_000 + CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_TTL_MS
      )
    ).toBeNull();
  });

  it('evicts the least recently used owner past the bound', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    for (let i = 0; i < CLAUDE_BILLING_BYOK_ELIGIBILITY_CACHE_MAX_ENTRIES; i++) {
      writeClaudeBillingByokEligibilityCache(`user:${i}`, true, generation, 1_000);
    }

    // Touch the oldest entry so the next insertion evicts user:1 instead.
    expect(readClaudeBillingByokEligibilityCache('user:0', 1_000)).toBe(true);
    writeClaudeBillingByokEligibilityCache('user:overflow', true, generation, 1_000);

    expect(readClaudeBillingByokEligibilityCache('user:0', 1_000)).toBe(true);
    expect(readClaudeBillingByokEligibilityCache('user:1', 1_000)).toBeNull();
    expect(readClaudeBillingByokEligibilityCache('user:overflow', 1_000)).toBe(true);
  });

  it('discards writes from a generation invalidated during the read', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    invalidateClaudeBillingByokEligibility('user:user-1');
    writeClaudeBillingByokEligibilityCache('user:user-1', true, generation, 1_000);

    expect(readClaudeBillingByokEligibilityCache('user:user-1', 1_000)).toBeNull();
  });

  it('invalidates one owner without removing others', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    writeClaudeBillingByokEligibilityCache('user:user-1', true, generation, 1_000);
    writeClaudeBillingByokEligibilityCache('user:user-2', true, generation, 1_000);

    invalidateClaudeBillingByokEligibility('user:user-1');

    expect(readClaudeBillingByokEligibilityCache('user:user-1', 1_000)).toBeNull();
    expect(readClaudeBillingByokEligibilityCache('user:user-2', 1_000)).toBe(true);
  });

  it('clears every owner on a shared-payer mutation', () => {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    writeClaudeBillingByokEligibilityCache('user:user-1', true, generation, 1_000);
    writeClaudeBillingByokEligibilityCache('org:org-1', true, generation, 1_000);

    invalidateAllClaudeBillingByokEligibility();

    expect(readClaudeBillingByokEligibilityCache('user:user-1', 1_000)).toBeNull();
    expect(readClaudeBillingByokEligibilityCache('org:org-1', 1_000)).toBeNull();
  });
});
