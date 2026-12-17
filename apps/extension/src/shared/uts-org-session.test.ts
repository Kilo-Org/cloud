/* eslint-disable jest/no-hooks, promise/prefer-await-to-callbacks, require-await, typescript/no-unsafe-type-assertion, typescript/require-await, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-describe-function-title, vitest/require-top-level-describe -- The fixture mocks stand in for the store modules and each test drives one retirement pass. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { deleteOrgRecord, listOrgSessions } from './uts-org-session-store';
import { revokeRetiredUtsOrgSessions } from './uts-org-session';
import { UTS_TARGETS } from './uts-target';

const store = vi.hoisted(() => ({
  deleteOrgRecord: vi.fn<typeof deleteOrgRecord>(),
  listOrgSessions: vi.fn<typeof listOrgSessions>(),
}));
vi.mock(import('./uts-org-session-store'), async original => ({ ...(await original()), ...store }));

const harness = vi.hoisted(() => ({
  deleteSawLock: [] as boolean[],
  fetchSawLock: [] as boolean[],
  locks: new Set<string>(),
}));

const { production } = UTS_TARGETS;
const env = production.environment;
const accountId = 'synthetic-account';
const storeLock = `kilo-uts-org-${env}`;

Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: {
    request: async (name: string, callback: () => Promise<unknown>) => {
      harness.locks.add(name);
      try {
        return await callback();
      } finally {
        harness.locks.delete(name);
      }
    },
  },
});

function activeRecord(organizationId: string, refreshToken: string) {
  return {
    account: { grantId: 'live-grant', subject: accountId },
    keys: {} as CryptoKeyPair,
    kind: 'active' as const,
    organizationId,
    refreshToken,
  };
}

function revokingRecord(organizationId: string, refreshToken: string) {
  return {
    accountId,
    grantId: 'retired-grant',
    kind: 'revoking' as const,
    organizationId,
    refreshToken,
  };
}

beforeEach(() => {
  harness.deleteSawLock = [];
  harness.fetchSawLock = [];
  harness.locks.clear();
  store.deleteOrgRecord.mockReset();
  store.deleteOrgRecord.mockImplementation(async () => {
    harness.deleteSawLock.push(harness.locks.has(storeLock));
  });
  store.listOrgSessions.mockReset();
  store.listOrgSessions.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('revokeRetiredUtsOrgSessions', () => {
  it('revokes only retired records at retiring keys and holds the store lock only locally', async () => {
    store.listOrgSessions.mockResolvedValue([
      {
        key: `${accountId}:org-active`,
        record: activeRecord('org-active', 'live-token'),
      },
      {
        key: `${accountId}:org-live:revoking:retired-grant`,
        record: revokingRecord('org-live', 'retired-token'),
      },
      {
        key: `${accountId}:org-active`,
        record: revokingRecord('org-active', 'live-slot-token'),
      },
    ]);
    const revoked: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      revoked.push(new URLSearchParams(await request.text()).get('token') ?? '');
      harness.fetchSawLock.push(harness.locks.has(storeLock));
      return new Response(null, { status: 200 });
    });

    await revokeRetiredUtsOrgSessions(production, accountId);

    expect(revoked).toStrictEqual(['retired-token']);
    expect(store.deleteOrgRecord.mock.calls).toStrictEqual([
      [env, `${accountId}:org-live:revoking:retired-grant`],
    ]);
    expect(harness.fetchSawLock).toStrictEqual([false]);
    expect(harness.deleteSawLock).toStrictEqual([true]);
  });

  it('keeps a retiring record whose revocation fails and still deletes the successful ones', async () => {
    store.listOrgSessions.mockResolvedValue([
      {
        key: `${accountId}:org-a:revoking:retired-grant`,
        record: revokingRecord('org-a', 'failing-token'),
      },
      {
        key: `${accountId}:org-b:revoking:retired-grant`,
        record: revokingRecord('org-b', 'succeeding-token'),
      },
    ]);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const token = new URLSearchParams(await request.text()).get('token');
      return new Response(null, { status: token === 'failing-token' ? 500 : 200 });
    });

    await revokeRetiredUtsOrgSessions(production, accountId);

    expect(store.deleteOrgRecord.mock.calls).toStrictEqual([
      [env, `${accountId}:org-b:revoking:retired-grant`],
    ]);
  });

  it('does nothing for a null account', async () => {
    await revokeRetiredUtsOrgSessions(production, null);

    expect(store.listOrgSessions).not.toHaveBeenCalled();
  });
});
