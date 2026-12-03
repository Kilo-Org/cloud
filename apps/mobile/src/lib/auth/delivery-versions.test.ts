import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const journal = vi.hoisted(() => ({ journalDeliveryVersions: vi.fn() }));

vi.mock('./delivery-journal', () => journal);

/* eslint-disable import/first */
import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import {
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
  journal.journalDeliveryVersions.mockResolvedValue(true);
});

describe('retireOwnedActivityTokens', () => {
  it('without a session retires every observed row of each token at its observed version', async () => {
    const server = fakeServer([
      row('scope', 'device'),
      row('follow-a', 'device', 'session-a'),
      row('other', 'other-token'),
    ]);

    const owed = await retireOwnedActivityTokens(server.client, fixedOwner(), {
      tokens: ['device', 'gone'],
    });

    expect(owed).toEqual(new Set());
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
    expect(journal.journalDeliveryVersions).not.toHaveBeenCalled();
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

  it('keeps a row a newer registration rewrote and journals the version it observed', async () => {
    const server = fakeServer([row('scope', 'device'), row('stale', 'other')]);
    const owner = fixedOwner();
    owner.assertCurrent.mockImplementationOnce(() => {
      server.rewriteActivity('scope', 'scope-v2');
    });

    const owed = await retireOwnedActivityTokens(server.client, owner, {
      tokens: ['device', 'other'],
    });

    expect(owed).toEqual(new Set());
    expect(server.rows).toEqual([{ ...row('scope', 'device'), updatedAt: 'scope-v2' }]);
    expect(journal.journalDeliveryVersions).toHaveBeenCalledWith('u1', {
      activity: [row('scope', 'device')],
    });
  });

  it('journals every observed version when the retire call fails', async () => {
    const server = fakeServer([row('follow-a', 'device', 'session-a')]);
    server.unregisterActivity.mockRejectedValueOnce(new Error('network'));

    const owed = await retireOwnedActivityTokens(server.client, fixedOwner(), {
      tokens: ['device'],
      sessionId: 'session-a',
    });

    expect(owed).toEqual(new Set());
    expect(journal.journalDeliveryVersions).toHaveBeenCalledWith('u1', {
      activity: [row('follow-a', 'device', 'session-a')],
    });
  });

  it('owes the token when the journal cannot hold its observed version', async () => {
    const server = fakeServer([row('scope', 'device')]);
    server.unregisterActivity.mockRejectedValueOnce(new Error('network'));
    journal.journalDeliveryVersions.mockResolvedValue(false);

    await expect(
      retireOwnedActivityTokens(server.client, fixedOwner(), { tokens: ['device'] })
    ).resolves.toEqual(new Set(['device']));
  });

  it('sends no retire when the owner changed after the lookup', async () => {
    const server = fakeServer([row('scope', 'device')]);
    const owner = fixedOwner();
    owner.assertCurrent.mockImplementation(() => {
      throw new Error('superseded');
    });

    await expect(
      retireOwnedActivityTokens(server.client, owner, { tokens: ['device'] })
    ).rejects.toThrow('superseded');
    expect(server.unregisterActivity).not.toHaveBeenCalled();
    expect(journal.journalDeliveryVersions).not.toHaveBeenCalled();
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

    await expect(
      retireOwnedActivityTokens(server.client, fixedOwner(), { tokens })
    ).resolves.toEqual(new Set());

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
  it('retires the observed push row at its version', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });

    await expect(retireOwnedPushToken(server.client, fixedOwner(), 'expo-token')).resolves.toBe(
      true
    );

    expect(server.lookup).toHaveBeenCalledWith({ expoToken: 'expo-token' });
    expect(server.unregisterPush).toHaveBeenCalledWith({
      registration: { id: 'push', updatedAt: 'push-v1' },
    });
    expect(server.push).toBeNull();
  });

  it('sends no retire when the caller owns no row for the token', async () => {
    const server = fakeServer([]);

    await expect(retireOwnedPushToken(server.client, fixedOwner(), 'expo-token')).resolves.toBe(
      true
    );
    expect(server.unregisterPush).not.toHaveBeenCalled();
  });

  it('keeps a push row a newer registration rewrote and journals the observed version', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });
    const owner = fixedOwner();
    owner.assertCurrent.mockImplementationOnce(() => {
      server.rewritePush('push-v2');
    });

    await expect(retireOwnedPushToken(server.client, owner, 'expo-token')).resolves.toBe(true);
    expect(server.push).toEqual({ id: 'push', updatedAt: 'push-v2' });
    expect(journal.journalDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: { id: 'push', updatedAt: 'push-v1' },
    });
  });

  it('owes the token when the journal cannot hold the observed version', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });
    server.unregisterPush.mockRejectedValueOnce(new Error('network'));
    journal.journalDeliveryVersions.mockResolvedValue(false);

    await expect(retireOwnedPushToken(server.client, fixedOwner(), 'expo-token')).resolves.toBe(
      false
    );
  });
});

describe('currentDeliveryOwner', () => {
  it('fences a retire to the account and auth epoch it was read at', () => {
    bumpAuthEpoch();
    setManagedAuthOwner({ kind: 'account', userId: 'u1', epoch: currentAuthEpoch() });
    const owner = currentDeliveryOwner();

    expect(owner?.userId).toBe('u1');
    owner?.assertCurrent();
    bumpAuthEpoch();
    expect(() => owner?.assertCurrent()).toThrow();
  });

  it('retires for the stored grant in a process with no signed-in owner yet', () => {
    bumpAuthEpoch();
    setManagedAuthOwner({ kind: 'unresolved' });
    const owner = currentDeliveryOwner();

    expect(owner?.userId).toBeNull();
    setManagedAuthOwner({ kind: 'account', userId: 'u2', epoch: currentAuthEpoch() });
    expect(() => owner?.assertCurrent()).toThrow();
  });

  it('never retires after sign-out', () => {
    setManagedAuthOwner({ kind: 'signedOut' });
    expect(currentDeliveryOwner()).toBeNull();
  });
});
