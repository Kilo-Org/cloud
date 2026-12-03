import { describe, expect, it, vi } from 'vitest';

import { retireOwnedActivityTokens, retireOwnedPushToken } from './delivery-versions';
import { type DeliveryRetirementClient } from './uts-reconnect';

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
      activity: rows.filter(row => input.activityTokens?.includes(row.token) ?? false),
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
    return { success: push?.id !== input.registration.id, pendingRegistrationIds: [] };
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

describe('retireOwnedActivityTokens', () => {
  it('without a session retires every observed row of each token at its observed version', async () => {
    const server = fakeServer([
      row('scope', 'device'),
      row('follow-a', 'device', 'session-a'),
      row('other', 'other-token'),
    ]);

    const kept = await retireOwnedActivityTokens(server.client, ['device', 'gone']);

    expect(kept).toEqual(new Set());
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

    const kept = await retireOwnedActivityTokens(server.client, ['device'], 'session-a');

    expect(kept).toEqual(new Set());
    expect(server.rows.map(candidate => candidate.id)).toEqual(['scope', 'follow-b']);
  });

  it('keeps a row a newer registration rewrote after the lookup and reports its token', async () => {
    const server = fakeServer([row('scope', 'device'), row('stale', 'other')]);
    server.lookup.mockImplementationOnce(async input => {
      const observed = {
        expo: null,
        activity: server.rows
          .filter(candidate => input.activityTokens?.includes(candidate.token) ?? false)
          .map(candidate => ({ ...candidate })),
      };
      server.rewriteActivity('scope', 'scope-v2');
      return observed;
    });

    const kept = await retireOwnedActivityTokens(server.client, ['device', 'other']);

    expect(kept).toEqual(new Set(['device']));
    expect(server.rows).toEqual([{ ...row('scope', 'device'), updatedAt: 'scope-v2' }]);
  });

  it('bounds every lookup and retire to one hundred registrations', async () => {
    const tokens = Array.from({ length: 150 }, (_, index) => `token-${index}`);
    const server = fakeServer(tokens.map((token, index) => row(`row-${index}`, token)));

    await expect(retireOwnedActivityTokens(server.client, tokens)).resolves.toEqual(new Set());

    expect(server.lookup.mock.calls.map(([input]) => input.activityTokens?.length)).toEqual([
      100, 50,
    ]);
    expect(
      server.unregisterActivity.mock.calls.map(([input]) => input.registrations.length)
    ).toEqual([100, 50]);
    expect(server.rows).toEqual([]);
  });

  it('rejects when the owned lookup fails, before retiring anything', async () => {
    const server = fakeServer([row('scope', 'device')]);
    server.lookup.mockRejectedValueOnce(new Error('network'));

    await expect(retireOwnedActivityTokens(server.client, ['device'])).rejects.toThrow('network');
    expect(server.unregisterActivity).not.toHaveBeenCalled();
  });
});

describe('retireOwnedPushToken', () => {
  it('retires the observed push row at its version', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });

    await expect(retireOwnedPushToken(server.client, 'expo-token')).resolves.toBe(true);

    expect(server.lookup).toHaveBeenCalledWith({ expoToken: 'expo-token' });
    expect(server.unregisterPush).toHaveBeenCalledWith({
      registration: { id: 'push', updatedAt: 'push-v1' },
    });
    expect(server.push).toBeNull();
  });

  it('sends no retire when the caller owns no row for the token', async () => {
    const server = fakeServer([]);

    await expect(retireOwnedPushToken(server.client, 'expo-token')).resolves.toBe(true);
    expect(server.unregisterPush).not.toHaveBeenCalled();
  });

  it('keeps a push row a newer registration rewrote after the lookup', async () => {
    const server = fakeServer([], { id: 'push', updatedAt: 'push-v1' });
    server.lookup.mockImplementationOnce(async () => {
      const observed = { expo: server.push, activity: [] };
      server.rewritePush('push-v2');
      return observed;
    });

    await expect(retireOwnedPushToken(server.client, 'expo-token')).resolves.toBe(false);
    expect(server.push).toEqual({ id: 'push', updatedAt: 'push-v2' });
  });
});
