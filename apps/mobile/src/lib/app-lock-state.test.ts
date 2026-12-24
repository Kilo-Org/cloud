import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isAppLockUnlocked,
  isCatalogPublishAllowed,
  setAppLockSnapshot,
} from '@/lib/app-lock-state';

let now = 1_000;

beforeEach(() => {
  now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  setAppLockSnapshot({ status: 'preference-loading' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('app lock state', () => {
  it('closes the catalog publish gate when the background deadline passes', () => {
    setAppLockSnapshot({ status: 'unlocked', backgroundLockDeadline: 2_000 });
    expect(isCatalogPublishAllowed()).toBe(true);

    now = 2_000;
    expect(isCatalogPublishAllowed()).toBe(false);
    expect(isAppLockUnlocked()).toBe(false);
  });

  it('keeps the catalog publish gate closed while locked or still loading', () => {
    setAppLockSnapshot({ status: 'preference-loading' });
    expect(isCatalogPublishAllowed()).toBe(false);

    setAppLockSnapshot({ status: 'locked', unlockOutcome: null });
    expect(isCatalogPublishAllowed()).toBe(false);

    setAppLockSnapshot({ status: 'unlocked', backgroundLockDeadline: null });
    expect(isCatalogPublishAllowed()).toBe(true);
  });
});
