import { afterEach, describe, expect, it } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

import { isLatestMutationGeneration, nextMutationGeneration } from './mutation-generations';

afterEach(() => {
  setSignOutActive(false);
});

describe('mutation-generations', () => {
  it('increments per key and returns the new generation', () => {
    expect(nextMutationGeneration('a')).toBe(1);
    expect(nextMutationGeneration('a')).toBe(2);
    expect(nextMutationGeneration('b')).toBe(1);
  });

  it('tracks keys independently', () => {
    nextMutationGeneration('x');
    nextMutationGeneration('y');
    nextMutationGeneration('y');
    expect(isLatestMutationGeneration('x', 1)).toBe(true);
    expect(isLatestMutationGeneration('y', 2)).toBe(true);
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
    expect(isLatestMutationGeneration('switch', nextMutationGeneration('switch'))).toBe(true);
  });

  it('ends the latest generation as soon as a sign-out starts', () => {
    const generation = nextMutationGeneration('sign-out');
    setSignOutActive(true);
    expect(isLatestMutationGeneration('sign-out', generation)).toBe(false);
  });
});
