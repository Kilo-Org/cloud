import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  unregister: vi.fn(),
  journal: vi.fn(),
}));

vi.mock('@/lib/auth/delivery-journal', () => ({ journalDeliveryVersions: mocks.journal }));

vi.mock('@/lib/auth/token-issuer', () => ({ MOBILE_USES_UTS: true }));
vi.mock('@/lib/auth/token-owner', () => ({ getAuthTokenForRequest: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      lookupDeliveryRegistrations: { query: mocks.lookup },
      unregisterActivityToken: { mutate: mocks.unregister },
    },
  },
}));

/* eslint-disable import/first */
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setManagedAuthOwner } from '@/lib/auth/managed-owner';
import { deleteActivityTokens } from './unregister-session';
/* eslint-enable import/first */

const rows = [
  { id: 'scope', updatedAt: '1.5', token: 'device', sessionId: null },
  { id: 'follow-a', updatedAt: '2.5', token: 'device', sessionId: 'session-a' },
  { id: 'follow-b', updatedAt: '3.5', token: 'device', sessionId: 'session-b' },
];

describe('deleteActivityTokens with a managed session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bumpAuthEpoch();
    setManagedAuthOwner({ kind: 'account', userId: 'u1', epoch: currentAuthEpoch() });
    mocks.lookup.mockResolvedValue({ expo: null, activity: rows });
    mocks.unregister.mockResolvedValue({ success: true, pendingRegistrationIds: [] });
    mocks.journal.mockResolvedValue(true);
  });

  it('retires one session row at its observed version and never sends a token-only delete', async () => {
    const record = new Set(['device']);

    const failed = await deleteActivityTokens(['device'], [record], 'session-a');

    expect(failed).toEqual([]);
    expect(record.size).toBe(0);
    expect(mocks.lookup).toHaveBeenCalledWith(
      { activityTokens: ['device'] },
      { signal: undefined }
    );
    expect(mocks.unregister.mock.calls).toEqual([
      [{ registrations: [{ id: 'follow-a', updatedAt: '2.5' }] }, { signal: undefined }],
    ]);
  });

  it('without a session retires every observed row of the token', async () => {
    const record = new Set(['device']);

    await expect(deleteActivityTokens(['device'], [record])).resolves.toEqual([]);

    expect(mocks.unregister).toHaveBeenCalledWith(
      {
        registrations: [
          { id: 'scope', updatedAt: '1.5' },
          { id: 'follow-a', updatedAt: '2.5' },
          { id: 'follow-b', updatedAt: '3.5' },
        ],
      },
      { signal: undefined }
    );
  });

  it('journals the observed version of a row a newer registration kept', async () => {
    mocks.unregister.mockResolvedValue({ success: false, pendingRegistrationIds: ['follow-a'] });
    const record = new Set(['device']);

    await expect(deleteActivityTokens(['device'], [record], 'session-a')).resolves.toEqual([]);
    expect(mocks.journal).toHaveBeenCalledWith('u1', { activity: [rows[1]] });
    expect(record.size).toBe(0);
  });

  it('keeps the token recorded when its observed version cannot be journaled', async () => {
    mocks.unregister.mockRejectedValue(new Error('network'));
    mocks.journal.mockResolvedValue(false);
    const record = new Set(['device']);

    await expect(deleteActivityTokens(['device'], [record], 'session-a')).resolves.toEqual([
      'device',
    ]);
    expect(record).toEqual(new Set(['device']));
  });

  it('keeps every token recorded when the owned lookup fails', async () => {
    mocks.lookup.mockRejectedValue(new Error('network'));
    const record = new Set(['device']);

    await expect(deleteActivityTokens(['device'], [record])).resolves.toEqual(['device']);
    expect(record).toEqual(new Set(['device']));
    expect(mocks.unregister).not.toHaveBeenCalled();
  });

  it('sends nothing once the account owner is gone', async () => {
    setManagedAuthOwner({ kind: 'signedOut' });

    await expect(deleteActivityTokens(['device'], [new Set(['device'])])).resolves.toEqual([
      'device',
    ]);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
});
