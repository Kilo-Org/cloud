import { beforeEach, describe, expect, it } from 'vitest';

import {
  cacheAcceptedTerms,
  clearTermsAcceptanceCache,
  hasAcceptedTermsCached,
  termsAcceptanceCacheGeneration,
} from './terms-acceptance-cache';

const VERSION = 'ugc-test-version';

beforeEach(() => {
  clearTermsAcceptanceCache();
});

describe('terms acceptance cache', () => {
  it('keys confirmed acceptance by user and terms version', () => {
    cacheAcceptedTerms('user-a', VERSION, 1_000);

    expect(hasAcceptedTermsCached('user-a', VERSION, 1_500)).toBe(true);
    expect(hasAcceptedTermsCached('user-b', VERSION, 1_500)).toBe(false);
    expect(hasAcceptedTermsCached('user-a', 'other-version', 1_500)).toBe(false);
    expect(hasAcceptedTermsCached(null, VERSION, 1_500)).toBe(false);
  });

  it('expires entries after the five-minute TTL', () => {
    cacheAcceptedTerms('user-a', VERSION, 1_000);

    expect(hasAcceptedTermsCached('user-a', VERSION, 1_000 + 5 * 60 * 1000 - 1)).toBe(true);
    expect(hasAcceptedTermsCached('user-a', VERSION, 1_000 + 5 * 60 * 1000)).toBe(false);
  });

  it('evicts the oldest entry when a fresh write exceeds 64 entries', () => {
    for (let index = 0; index < 64; index += 1) {
      cacheAcceptedTerms(`user-${index}`, VERSION, 1_000);
    }
    cacheAcceptedTerms('new-entry', VERSION, 2_000);

    expect(hasAcceptedTermsCached('user-0', VERSION, 2_000)).toBe(false);
    expect(hasAcceptedTermsCached('user-1', VERSION, 2_000)).toBe(true);
    expect(hasAcceptedTermsCached('user-63', VERSION, 2_000)).toBe(true);
    expect(hasAcceptedTermsCached('new-entry', VERSION, 2_000)).toBe(true);
  });

  it('evicts expired entries before live older entries', () => {
    for (let index = 0; index < 63; index += 1) {
      cacheAcceptedTerms(`old-${index}`, VERSION, 200_000);
    }
    // Inserted last, so an oldest-entry eviction would spare it, but cached
    // early enough that it has already expired when the map crosses the bound.
    cacheAcceptedTerms('stale-entry', VERSION, 1_000);
    const now = 350_000;
    cacheAcceptedTerms('new-entry', VERSION, now);

    expect(hasAcceptedTermsCached('stale-entry', VERSION, now)).toBe(false);
    expect(hasAcceptedTermsCached('old-0', VERSION, now)).toBe(true);
    expect(hasAcceptedTermsCached('new-entry', VERSION, now)).toBe(true);
  });

  it('advances the generation on every clear so in-flight reads can detect it', () => {
    const before = termsAcceptanceCacheGeneration();
    clearTermsAcceptanceCache();
    expect(termsAcceptanceCacheGeneration()).toBe(before + 1);
  });
});
