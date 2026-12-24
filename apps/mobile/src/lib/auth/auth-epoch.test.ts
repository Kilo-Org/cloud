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

  it('notifies subscribers on each bump until they unsubscribe', () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeAuthEpoch(listener);

    bumpAuthEpoch();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    bumpAuthEpoch();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('isolates a failing subscriber from the others', () => {
    const failing = vi.fn(() => {
      throw new Error('fence failed');
    });
    const healthy = vi.fn<() => void>();
    const unsubscribeFailing = subscribeAuthEpoch(failing);
    const unsubscribeHealthy = subscribeAuthEpoch(healthy);

    try {
      bumpAuthEpoch();
      expect(failing).toHaveBeenCalledTimes(1);
      expect(healthy).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribeFailing();
      unsubscribeHealthy();
    }
  });
});
