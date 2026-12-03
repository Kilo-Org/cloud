import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  unregister: vi.fn(),
  journal: vi.fn(),
  settle: vi.fn(),
}));

vi.mock('@/lib/auth/delivery-journal', () => ({
  journalDeliveryVersions: mocks.journal,
  settleDeliveryVersions: mocks.settle,
}));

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
import { currentDeliveryOwner } from '@/lib/auth/delivery-versions';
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
    mocks.journal.mockResolvedValue(undefined);
    mocks.settle.mockResolvedValue(undefined);
  });

  it('retires one session row at its observed version and never sends a token-only delete', async () => {
    const record = new Set(['device']);

    const failed = await deleteActivityTokens(['device'], [record], {
      owner: currentDeliveryOwner(),
      sessionId: 'session-a',
    });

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

    await expect(
      deleteActivityTokens(['device'], [record], { owner: currentDeliveryOwner() })
    ).resolves.toEqual([]);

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

  it('settles the token once its observed version is journaled, even when a newer registration kept the row', async () => {
    mocks.unregister.mockResolvedValue({ success: false, pendingRegistrationIds: ['follow-a'] });
    const record = new Set(['device']);

    await expect(
      deleteActivityTokens(['device'], [record], {
        owner: currentDeliveryOwner(),
        sessionId: 'session-a',
      })
    ).resolves.toEqual([]);
    expect(mocks.journal).toHaveBeenCalledWith('u1', { activity: [rows[1]] });
    expect(mocks.settle).toHaveBeenCalledWith('u1', { expo: [], activity: [] });
    expect(record.size).toBe(0);
  });

  it('sends nothing and keeps the token when the journal cannot hold its version', async () => {
    mocks.journal.mockRejectedValue(new Error('keychain locked'));
    const record = new Set(['device']);

    await expect(
      deleteActivityTokens(['device'], [record], {
        owner: currentDeliveryOwner(),
        sessionId: 'session-a',
      })
    ).resolves.toEqual(['device']);
    expect(record).toEqual(new Set(['device']));
    expect(mocks.unregister).not.toHaveBeenCalled();
  });

  it('keeps every token recorded when the owned lookup fails', async () => {
    mocks.lookup.mockRejectedValue(new Error('network'));
    const record = new Set(['device']);

    await expect(
      deleteActivityTokens(['device'], [record], { owner: currentDeliveryOwner() })
    ).resolves.toEqual(['device']);
    expect(record).toEqual(new Set(['device']));
    expect(mocks.unregister).not.toHaveBeenCalled();
  });

  it('sends nothing without an owner', async () => {
    await expect(
      deleteActivityTokens(['device'], [new Set(['device'])], { owner: null })
    ).resolves.toEqual(['device']);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it('sends nothing once the owner captured at the start has signed out', async () => {
    const owner = currentDeliveryOwner();
    setManagedAuthOwner({ kind: 'signedOut' });

    await expect(
      deleteActivityTokens(['device'], [new Set(['device'])], { owner })
    ).resolves.toEqual(['device']);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
});
