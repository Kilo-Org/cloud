/* eslint-disable max-lines -- one owned-delivery fake serves every retire and owner contract */
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const journal = vi.hoisted(() => ({
  journalDeliveryVersions: vi.fn(),
  settleDeliveryVersions: vi.fn(),
}));
const session = vi.hoisted(() => ({ loadStoredGrantOwner: vi.fn() }));

vi.mock('./delivery-journal', () => journal);
vi.mock('./uts-stored-grant-owner', () => session);

/* eslint-disable import/first */
import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import {
  backgroundDeliveryOwner,
  currentDeliveryOwner,
  type DeliveryOwner,
  retireOwnedActivityTokens,
  retireOwnedPushToken,
} from './delivery-versions';
import { setManagedAuthOwner } from './managed-owner';
import { type DeliveryRetirementClient } from './uts-reconnect';
/* eslint-enable import/first */

type Row = { id: string; updatedAt: string; token: string; sessionId: string | null };
type Version = { id: string; updatedAt: string };

/** An owned delivery store: a versioned retire removes a row only at the version it names. */
function fakeServer(activity: Row[], expo: Version | null = null) {
  const rows = [...activity];
  let push = expo;
  const lookup = vi.fn(async (input: { expoToken?: string; activityTokens?: string[] }) => {
    await Promise.resolve();
    return {
      expo: input.expoToken === undefined ? null : push,
      activity: structuredClone(
        rows.filter(row => input.activityTokens?.includes(row.token) ?? false)
      ),
    };
  });
  const unregisterActivity = vi.fn(async (input: { registrations: Version[] }) => {
    await Promise.resolve();
    for (const version of input.registrations) {
      const index = rows.findIndex(
        row => row.id === version.id && row.updatedAt === version.updatedAt
      );
      if (index !== -1) {
        rows.splice(index, 1);
      }
    }
    const pending = input.registrations
      .filter(version => rows.some(row => row.id === version.id))
      .map(version => version.id);
    return { success: pending.length === 0, pendingRegistrationIds: pending };
  });
  const unregisterPush = vi.fn(async (input: { registration: Version }) => {
    await Promise.resolve();
    if (push?.id === input.registration.id && push.updatedAt === input.registration.updatedAt) {
      push = null;
    }
    const pending = push?.id === input.registration.id ? [push.id] : [];
    return { success: pending.length === 0, pendingRegistrationIds: pending };
  });
  // The fake implements only the calls under test; the rest of the client is never reached.
  const client = {
    lookupDeliveryRegistrations: { query: lookup },
    unregisterActivityToken: { mutate: unregisterActivity },
    unregisterPushToken: { mutate: unregisterPush },
  } as unknown as DeliveryRetirementClient;
  return {
    client,
    rows,
    lookup,
    unregisterActivity,
    unregisterPush,
    rewriteActivity(id: string, updatedAt: string) {
      const row = rows.find(candidate => candidate.id === id);
      if (row) {
        row.updatedAt = updatedAt;
      }
    },
    rewritePush(updatedAt: string) {
      if (push) {
        push = { ...push, updatedAt };
      }
    },
    get push() {
      return push;
    },
  };
}

const row = (id: string, token: string, sessionId: string | null = null): Row => ({
  id,
  updatedAt: `${id}-v1`,
  token,
  sessionId,
});

function fixedOwner(): DeliveryOwner & { assertCurrent: Mock<() => void> } {
  return { userId: 'u1', assertCurrent: vi.fn<() => void>() };
}

beforeEach(() => {
  vi.clearAllMocks();
  journal.journalDeliveryVersions.mockResolvedValue(undefined);
  journal.settleDeliveryVersions.mockResolvedValue(undefined);
});

describe('retireOwnedActivityTokens', () => {
  it('without a session retires every observed row of each token at its observed version', async () => {
    const server = fakeServer([
      row('scope', 'device'),
      row('follow-a', 'device', 'session-a'),
      row('other', 'other-token'),
    ]);

    await retireOwnedActivityTokens(server.client, fixedOwner(), { tokens: ['device', 'gone'] });

    expect(server.unregisterActivity).toHaveBeenCalledWith(
      {
        registrations: [
          { id: 'scope', updatedAt: 'scope-v1' },
          { id: 'follow-a', updatedAt: 'follow-a-v1' },
        ],
      },
      { signal: undefined }
    );
    expect(server.rows.map(candidate => candidate.id)).toEqual(['other']);
  });

  it('with a session retires only that session rows and leaves the scope and other sessions', async () => {
    const server = fakeServer([
      row('scope', 'device'),
      row('follow-a', 'device', 'session-a'),
      row('follow-b', 'device', 'session-b'),
    ]);

    await retireOwnedActivityTokens(server.client, fixedOwner(), {
      tokens: ['device'],
      sessionId: 'session-a',
    });

    expect(server.rows.map(candidate => candidate.id)).toEqual(['scope', 'follow-b']);
  });

  it('journals the observed versions for the owner before the retire is sent', async () => {
    const server = fakeServer([row('follow-a', 'device', 'session-a')]);

    await retireOwnedActivityTokens(server.client, fixedOwner(), {
      tokens: ['device'],
      sessionId: 'session-a',
    });

    expect(journal.journalDeliveryVersions).toHaveBeenCalledWith('u1', {
      activity: [row('follow-a', 'device', 'session-a')],
    });
    expect(journal.journalDeliveryVersions.mock.invocationCallOrder[0]).toBeLessThan(
      server.unregisterActivity.mock.invocationCallOrder[0] ?? 0
    );
    expect(journal.settleDeliveryVersions).toHaveBeenCalledWith('u1', {
      activity: [row('follow-a', 'device', 'session-a')],
    });
  });

  it('settles only the versions the retire completed and keeps a row a newer registration rewrote', async () => {
    const server = fakeServer([row('scope', 'device'), row('stale', 'other')]);
    const owner = fixedOwner();
    owner.assertCurrent.mockImplementation(() => {
      if (journal.journalDeliveryVersions.mock.calls.length > 0) {
        server.rewriteActivity('scope', 'scope-v2');
      }
    });

    await retireOwnedActivityTokens(server.client, owner, { tokens: ['device', 'other'] });

    expect(server.rows).toEqual([{ ...row('scope', 'device'), updatedAt: 'scope-v2' }]);
    expect(journal.settleDeliveryVersions).toHaveBeenCalledWith('u1', {
      activity: [row('stale', 'other')],
    });
  });

  it('keeps every journaled version when the retire call fails', async () => {
    const server = fakeServer([row('follow-a', 'device', 'session-a')]);
    server.unregisterActivity.mockRejectedValueOnce(new Error('network'));

    await retireOwnedActivityTokens(server.client, fixedOwner(), {
      tokens: ['device'],
      sessionId: 'session-a',
    });

    expect(journal.journalDeliveryVersions).toHaveBeenCalledTimes(1);
    expect(journal.settleDeliveryVersions).toHaveBeenCalledWith('u1', { activity: [] });
  });

  it('sends no retire when the journal cannot hold the observed versions', async () => {
    const server = fakeServer([row('scope', 'device')]);
    journal.journalDeliveryVersions.mockRejectedValue(new Error('keychain locked'));

    await expect(
      retireOwnedActivityTokens(server.client, fixedOwner(), { tokens: ['device'] })
    ).rejects.toThrow('keychain locked');
    expect(server.unregisterActivity).not.toHaveBeenCalled();
  });

  it('looks nothing up when the owner changed before the work started', async () => {
    const server = fakeServer([row('scope', 'device')]);
    const owner = fixedOwner();
    owner.assertCurrent.mockImplementation(() => {
      throw new Error('superseded');
    });

    await expect(
      retireOwnedActivityTokens(server.client, owner, { tokens: ['device'] })
    ).rejects.toThrow('superseded');
    expect(server.lookup).not.toHaveBeenCalled();
    expect(journal.journalDeliveryVersions).not.toHaveBeenCalled();
  });

  it('journals and sends nothing when the owner changed during the lookup', async () => {
    const server = fakeServer([row('scope', 'device')]);
    const owner = fixedOwner();
    owner.assertCurrent.mockImplementation(() => {
      if (server.lookup.mock.calls.length > 0) {
        throw new Error('superseded');
      }
    });

    await expect(
      retireOwnedActivityTokens(server.client, owner, { tokens: ['device'] })
    ).rejects.toThrow('superseded');
    expect(journal.journalDeliveryVersions).not.toHaveBeenCalled();
    expect(server.unregisterActivity).not.toHaveBeenCalled();
  });

  it('rejects when the owned lookup fails, before retiring anything', async () => {
    const server = fakeServer([row('scope', 'device')]);
    server.lookup.mockRejectedValueOnce(new Error('network'));

    await expect(
      retireOwnedActivityTokens(server.client, fixedOwner(), { tokens: ['device'] })
    ).rejects.toThrow('network');
    expect(server.unregisterActivity).not.toHaveBeenCalled();
  });

  it('bounds every lookup and retire to one hundred registrations', async () => {
    const tokens = Array.from({ length: 150 }, (_, index) => `token-${index}`);
    const server = fakeServer(tokens.map((token, index) => row(`row-${index}`, token)));

    await retireOwnedActivityTokens(server.client, fixedOwner(), { tokens });

    expect(server.lookup.mock.calls.map(([input]) => input.activityTokens?.length)).toEqual([
      100, 50,
    ]);
    expect(
      server.unregisterActivity.mock.calls.map(([input]) => input.registrations.length)
    ).toEqual([100, 50]);
    expect(server.rows).toEqual([]);
  });
});

describe('retireOwnedPushToken', () => {
  it('journals the observed push row, retires it at its version, and settles it', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });

    await retireOwnedPushToken(server.client, fixedOwner(), 'expo-token');

    expect(server.lookup).toHaveBeenCalledWith({ expoToken: 'expo-token' });
    expect(journal.journalDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: [{ id: 'push', updatedAt: 'push-v1' }],
    });
    expect(journal.journalDeliveryVersions.mock.invocationCallOrder[0]).toBeLessThan(
      server.unregisterPush.mock.invocationCallOrder[0] ?? 0
    );
    expect(server.push).toBeNull();
    expect(journal.settleDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: [{ id: 'push', updatedAt: 'push-v1' }],
    });
  });

  it('sends no retire when the caller owns no row for the token', async () => {
    const server = fakeServer([]);

    await retireOwnedPushToken(server.client, fixedOwner(), 'expo-token');
    expect(server.unregisterPush).not.toHaveBeenCalled();
    expect(journal.journalDeliveryVersions).not.toHaveBeenCalled();
  });

  it('keeps the journaled version of a push row a newer registration rewrote', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });
    const owner = fixedOwner();
    owner.assertCurrent.mockImplementation(() => {
      if (journal.journalDeliveryVersions.mock.calls.length > 0) {
        server.rewritePush('push-v2');
      }
    });

    await retireOwnedPushToken(server.client, owner, 'expo-token');
    expect(server.push).toEqual({ id: 'push', updatedAt: 'push-v2' });
    expect(journal.settleDeliveryVersions).not.toHaveBeenCalled();
  });

  it('sends no retire when the journal cannot hold the observed version', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });
    journal.journalDeliveryVersions.mockRejectedValue(new Error('keychain locked'));

    await expect(retireOwnedPushToken(server.client, fixedOwner(), 'expo-token')).rejects.toThrow(
      'keychain locked'
    );
    expect(server.unregisterPush).not.toHaveBeenCalled();
  });
});

describe('currentDeliveryOwner', () => {
  it('fences a retire to the account and auth epoch it was captured at', () => {
    bumpAuthEpoch();
    setManagedAuthOwner({ kind: 'account', userId: 'u1', epoch: currentAuthEpoch() });
    const owner = currentDeliveryOwner();

    expect(owner?.userId).toBe('u1');
    owner?.assertCurrent();
    bumpAuthEpoch();
    setManagedAuthOwner({ kind: 'account', userId: 'u2', epoch: currentAuthEpoch() });
    expect(() => owner?.assertCurrent()).toThrow();
  });

  it('never retires before an account resolves or after sign-out', () => {
    setManagedAuthOwner({ kind: 'unresolved' });
    expect(currentDeliveryOwner()).toBeNull();
    setManagedAuthOwner({ kind: 'signedOut' });
    expect(currentDeliveryOwner()).toBeNull();
  });
});

describe('backgroundDeliveryOwner', () => {
  it('retires for the stored bound grant in a process with no signed-in account', async () => {
    bumpAuthEpoch();
    setManagedAuthOwner({ kind: 'unresolved' });
    session.loadStoredGrantOwner.mockResolvedValue({ userId: 'u1', epoch: currentAuthEpoch() });

    const owner = await backgroundDeliveryOwner();

    expect(owner?.userId).toBe('u1');
    owner?.assertCurrent();
    setManagedAuthOwner({ kind: 'account', userId: 'u2', epoch: currentAuthEpoch() });
    expect(() => owner?.assertCurrent()).toThrow();
  });

  it('answers null when the stored grant cannot be loaded, and never loads after sign-out', async () => {
    setManagedAuthOwner({ kind: 'unresolved' });
    session.loadStoredGrantOwner.mockResolvedValue(null);
    await expect(backgroundDeliveryOwner()).resolves.toBeNull();

    setManagedAuthOwner({ kind: 'signedOut' });
    await expect(backgroundDeliveryOwner()).resolves.toBeNull();
    expect(session.loadStoredGrantOwner).toHaveBeenCalledTimes(1);
  });
});
