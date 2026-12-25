import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEFING_DISMISSALS_KEY,
  briefingDismissalReverts,
  readBriefingDismissals,
  revertBriefingDismissalUpdate,
} from './agent-briefing-dismissals';
import { readCacheScope } from '@/lib/persist/cache-scope';

const auth = vi.hoisted(() => ({ epoch: 1, signingOut: false }));
const storage = vi.hoisted(() => ({
  getItem: vi.fn<(scope: string, key: string) => Promise<string | null>>(),
  removeItem: vi.fn<(scope: string, key: string) => Promise<void>>(),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  isCurrentAuthEpoch: (epoch: number) => epoch === auth.epoch,
}));
vi.mock('@/lib/auth/sign-out-state', () => ({ isSignOutActive: () => auth.signingOut }));
vi.mock('@/lib/persist/encrypted-kv', () => storage);

const dismissal = {
  reportId: 'report-1',
  organizationId: 'org-1',
  expiresAt: '2099-10-15T12:00:00.000Z',
  synced: false,
};

describe('briefing dismissal rollback conflicts', () => {
  const base = {
    reportId: 'report-1',
    organizationId: 'org-1',
    expiresAt: '2099-10-15T12:00:00.000Z',
    synced: false,
  };

  it('keeps a later modification of the same report when an older write fails', () => {
    const optimistic = [{ ...base, synced: true }];
    const reverts = briefingDismissalReverts([base], optimistic);
    expect(reverts).toEqual([{ reportId: 'report-1', previous: base, optimistic: optimistic[0] }]);

    const later = [{ ...base, expiresAt: '2099-10-16T12:00:00.000Z' }];
    expect(revertBriefingDismissalUpdate(later, reverts)).toEqual(later);
  });

  it('keeps a later removal or modification of a report an older write added', () => {
    const reverts = briefingDismissalReverts([], [base]);

    expect(revertBriefingDismissalUpdate([], reverts)).toEqual([]);

    const later = [{ ...base, expiresAt: '2099-10-16T12:00:00.000Z' }];
    expect(revertBriefingDismissalUpdate(later, reverts)).toEqual(later);
  });

  it('restores a removed report only while it is still missing', () => {
    const reverts = briefingDismissalReverts([base], []);

    expect(revertBriefingDismissalUpdate([], reverts)).toEqual([base]);

    const later = [{ ...base, expiresAt: '2099-10-16T12:00:00.000Z' }];
    expect(revertBriefingDismissalUpdate(later, reverts)).toEqual(later);
  });
});

describe('briefing dismissal read boundary', () => {
  beforeEach(() => {
    auth.epoch = 1;
    auth.signingOut = false;
    storage.getItem.mockReset();
    storage.removeItem.mockReset();
    storage.getItem.mockResolvedValue(JSON.stringify([dismissal]));
    storage.removeItem.mockResolvedValue(undefined);
  });

  it('reads validated dismissals from the current account encrypted scope', async () => {
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([dismissal]);
    expect(storage.getItem).toHaveBeenCalledWith(readCacheScope('user-1'), BRIEFING_DISMISSALS_KEY);
  });

  it('refuses disk reads after sign-out starts or an account epoch changes', async () => {
    auth.signingOut = true;
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([]);
    auth.signingOut = false;
    auth.epoch = 2;
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([]);
    expect(storage.getItem).not.toHaveBeenCalled();
  });

  it('does not hydrate a private response that arrives after sign-out starts', async () => {
    storage.getItem.mockImplementation(async () => {
      auth.signingOut = true;
      await Promise.resolve();
      return JSON.stringify([dismissal]);
    });
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([]);
  });

  it('does not hydrate a previous account response after the auth epoch changes', async () => {
    storage.getItem.mockImplementation(async () => {
      auth.epoch = 2;
      await Promise.resolve();
      return JSON.stringify([dismissal]);
    });
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([]);
  });

  it('drops malformed or expired persisted records', async () => {
    storage.getItem.mockResolvedValueOnce('{');
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([]);
    expect(storage.removeItem).toHaveBeenCalledWith(
      readCacheScope('user-1'),
      BRIEFING_DISMISSALS_KEY
    );
    storage.getItem.mockResolvedValueOnce(
      JSON.stringify([{ ...dismissal, expiresAt: '2000-01-01T00:00:00.000Z' }])
    );
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([]);
    storage.getItem.mockResolvedValueOnce(
      JSON.stringify([{ ...dismissal, expiresAt: 'not-a-date' }])
    );
    await expect(readBriefingDismissals('user-1', 1)).resolves.toEqual([]);
  });
});
