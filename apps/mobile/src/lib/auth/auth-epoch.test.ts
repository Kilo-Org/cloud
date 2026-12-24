import { describe, expect, it, vi } from 'vitest';

import {
  bumpAuthEpoch,
  currentAuthEpoch,
  isCurrentAuthEpoch,
  subscribeAuthEpoch,
} from './auth-epoch';

describe('auth-epoch', () => {
  it('bumpAuthEpoch invalidates the prior epoch', () => {
    const prior = currentAuthEpoch();
    bumpAuthEpoch();
    expect(isCurrentAuthEpoch(prior)).toBe(false);
    expect(isCurrentAuthEpoch(currentAuthEpoch())).toBe(true);
  });

  it('moves the epoch forward on each bump', () => {
    const before = currentAuthEpoch();
    bumpAuthEpoch();
    bumpAuthEpoch();
    expect(currentAuthEpoch()).toBeGreaterThan(before);
  });

  it('notifies subscribers of each bump until they unsubscribe', () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeAuthEpoch(listener);
    bumpAuthEpoch();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    bumpAuthEpoch();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
