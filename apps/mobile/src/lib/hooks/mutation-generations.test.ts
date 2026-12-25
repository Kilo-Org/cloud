import { afterEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import {
  clearMutationGenerations,
  isLatestMutationGeneration,
  MUTATION_GENERATION_MAX_ENTRIES,
  MUTATION_GENERATION_TTL_MS,
  nextMutationGeneration,
} from './mutation-generations';

afterEach(() => {
  setSignOutActive(false);
  clearMutationGenerations();
  vi.useRealTimers();
});

describe('mutation-generations', () => {
  it('increments every write and never reissues a generation number', () => {
    const first = nextMutationGeneration('a');
    const second = nextMutationGeneration('a');
    const other = nextMutationGeneration('b');
    expect(second).toBeGreaterThan(first);
    expect(other).toBeGreaterThan(second);
    expect(nextMutationGeneration('b')).toBeGreaterThan(other);
  });

  it('tracks keys independently', () => {
    const x = nextMutationGeneration('x');
    nextMutationGeneration('y');
    const y = nextMutationGeneration('y');
    expect(isLatestMutationGeneration('x', x)).toBe(true);
    expect(isLatestMutationGeneration('y', y)).toBe(true);
  });

  it('isLatestMutationGeneration is true only for the latest generation', () => {
    const first = nextMutationGeneration('key');
    const second = nextMutationGeneration('key');
    expect(isLatestMutationGeneration('key', second)).toBe(true);
    expect(isLatestMutationGeneration('key', first)).toBe(false);
  });

  it('returns false for a key with no generation yet', () => {
    expect(isLatestMutationGeneration('untouched', 1)).toBe(false);
  });

  it('ends the latest generation when the account changes', () => {
    const generation = nextMutationGeneration('switch');
    bumpAuthEpoch();
    expect(isLatestMutationGeneration('switch', generation)).toBe(false);
    const nextGeneration = nextMutationGeneration('switch');
    expect(nextGeneration).toBeGreaterThan(generation);
    expect(isLatestMutationGeneration('switch', generation)).toBe(false);
    expect(isLatestMutationGeneration('switch', nextGeneration)).toBe(true);
  });

  it('ends the latest generation as soon as a sign-out starts', () => {
    const generation = nextMutationGeneration('sign-out');
    setSignOutActive(true);
    expect(isLatestMutationGeneration('sign-out', generation)).toBe(false);
  });

  it('keeps an in-flight generation valid past the TTL and sweeps it on a later write', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const generation = nextMutationGeneration('ttl-key');
    vi.advanceTimersByTime(MUTATION_GENERATION_TTL_MS - 1);
    expect(isLatestMutationGeneration('ttl-key', generation)).toBe(true);

    vi.advanceTimersByTime(2);
    expect(isLatestMutationGeneration('ttl-key', generation)).toBe(true);

    nextMutationGeneration('sweeper');
    expect(isLatestMutationGeneration('ttl-key', generation)).toBe(false);
    const renewed = nextMutationGeneration('ttl-key');
    expect(renewed).toBeGreaterThan(generation);
    expect(isLatestMutationGeneration('ttl-key', generation)).toBe(false);
    expect(isLatestMutationGeneration('ttl-key', renewed)).toBe(true);
  });

  it('never reissues a generation after another key sweeps its expired entry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const generation = nextMutationGeneration('swept-key');
    vi.advanceTimersByTime(MUTATION_GENERATION_TTL_MS + 1);
    nextMutationGeneration('sweeper');
    expect(isLatestMutationGeneration('swept-key', generation)).toBe(false);

    const rewritten = nextMutationGeneration('swept-key');
    expect(rewritten).toBeGreaterThan(generation);
    expect(isLatestMutationGeneration('swept-key', generation)).toBe(false);
    expect(isLatestMutationGeneration('swept-key', rewritten)).toBe(true);
  });

  it('evicts the least recently written key at the size bound without reissuing its generation', () => {
    const firstKey = 'bound-first';
    const firstGeneration = nextMutationGeneration(firstKey);
    for (let index = 1; index < MUTATION_GENERATION_MAX_ENTRIES; index += 1) {
      nextMutationGeneration(`bound-${index}`);
    }
    expect(isLatestMutationGeneration(firstKey, firstGeneration)).toBe(true);

    const newestGeneration = nextMutationGeneration('bound-newest');
    expect(isLatestMutationGeneration(firstKey, firstGeneration)).toBe(false);
    expect(isLatestMutationGeneration('bound-newest', newestGeneration)).toBe(true);

    const reapplied = nextMutationGeneration(firstKey);
    expect(reapplied).toBeGreaterThan(firstGeneration);
    expect(isLatestMutationGeneration(firstKey, firstGeneration)).toBe(false);
    expect(isLatestMutationGeneration(firstKey, reapplied)).toBe(true);
  });

  it('drops every generation on clear without reissuing a cleared generation', () => {
    const generation = nextMutationGeneration('cleared');
    clearMutationGenerations();
    expect(isLatestMutationGeneration('cleared', generation)).toBe(false);

    const afterClear = nextMutationGeneration('cleared');
    expect(afterClear).toBeGreaterThan(generation);
    expect(isLatestMutationGeneration('cleared', generation)).toBe(false);
    expect(isLatestMutationGeneration('cleared', afterClear)).toBe(true);

    const oldAccount = nextMutationGeneration('now-cleared');
    bumpAuthEpoch();
    expect(isLatestMutationGeneration('now-cleared', oldAccount)).toBe(false);
    const newAccount = nextMutationGeneration('now-cleared');
    expect(newAccount).toBeGreaterThan(oldAccount);
    expect(isLatestMutationGeneration('now-cleared', oldAccount)).toBe(false);
    expect(isLatestMutationGeneration('now-cleared', newAccount)).toBe(true);
  });

  it('keeps generations monotonic across a clear and an account switch', () => {
    const previousAccount = nextMutationGeneration('switching-account');
    clearMutationGenerations();
    bumpAuthEpoch();
    const currentAccount = nextMutationGeneration('switching-account');
    expect(currentAccount).toBeGreaterThan(previousAccount);
    expect(isLatestMutationGeneration('switching-account', previousAccount)).toBe(false);
    expect(isLatestMutationGeneration('switching-account', currentAccount)).toBe(true);
  });
});
