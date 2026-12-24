import { describe, expect, it, vi } from 'vitest';

import { getAppLockStatus, setAppLockStatus, subscribeAppLockStatus } from '@/lib/app-lock-state';

describe('app-lock-state', () => {
  it('notifies subscribers only when the status changes', () => {
    setAppLockStatus('unlocked');
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeAppLockStatus(listener);
    try {
      setAppLockStatus('unlocked');
      expect(listener).not.toHaveBeenCalled();

      setAppLockStatus('locked');
      expect(getAppLockStatus()).toBe('locked');
      expect(listener).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('stops notifying a listener after it unsubscribes', () => {
    setAppLockStatus('unlocked');
    const listener = vi.fn<() => void>();
    subscribeAppLockStatus(listener)();
    setAppLockStatus('locked');
    expect(listener).not.toHaveBeenCalled();
    setAppLockStatus('unlocked');
  });
});
