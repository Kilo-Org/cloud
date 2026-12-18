/* eslint-disable jest/no-hooks, promise/prefer-await-to-callbacks, require-await, typescript/no-unsafe-type-assertion, typescript/require-await, unicorn/no-useless-undefined, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-describe-function-title, vitest/require-top-level-describe -- The fixture mocks stand in for the store modules and each test drives one retirement pass. */
import { UTS_REFRESH_TOKEN_PREFIX } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MintedTokens, authorize, generateDeviceKey, mintTokens } from './uts-auth-wire';
import type {
  deleteOrgRecord,
  listOrgSessions,
  listRetiringOrgSessions,
  readOrgSession,
  writeOrgSession,
} from './uts-org-session-store';
import { revokeRetiredUtsOrgSessions, signInUtsOrg } from './uts-org-session';
import type { readSession } from './uts-session-store';
import { UTS_TARGETS } from './uts-target';

const store = vi.hoisted(() => ({
  deleteOrgRecord: vi.fn<typeof deleteOrgRecord>(),
  listOrgSessions: vi.fn<typeof listOrgSessions>(),
  listRetiringOrgSessions: vi.fn<typeof listRetiringOrgSessions>(),
  readOrgSession: vi.fn<typeof readOrgSession>(),
  writeOrgSession: vi.fn<typeof writeOrgSession>(),
}));
vi.mock(import('./uts-org-session-store'), async original => ({ ...(await original()), ...store }));

const authWire = vi.hoisted(() => ({
  authorize: vi.fn<typeof authorize>(),
  generateDeviceKey: vi.fn<typeof generateDeviceKey>(),
  mintTokens: vi.fn<typeof mintTokens>(),
}));
vi.mock(import('./uts-auth-wire'), async original => ({ ...(await original()), ...authWire }));

const sessionStore = vi.hoisted(() => ({
  readSession: vi.fn<typeof readSession>(),
}));
vi.mock(import('./uts-session-store'), async original => ({
  ...(await original()),
  ...sessionStore,
}));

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
  store.listRetiringOrgSessions.mockReset();
  store.listRetiringOrgSessions.mockResolvedValue([]);
  store.readOrgSession.mockReset();
  store.readOrgSession.mockResolvedValue(undefined);
  store.writeOrgSession.mockReset();
  store.writeOrgSession.mockResolvedValue(undefined);
  authWire.authorize.mockReset();
  authWire.generateDeviceKey.mockReset();
  authWire.mintTokens.mockReset();
  sessionStore.readSession.mockReset();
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

  it('skips an in-flight retiring record when a new authorization cleans up', async () => {
    const organizationId = 'org-reauthorize';
    const retiringKey = `${accountId}:${organizationId}:revoking:retired-grant`;
    const retiredToken = `${UTS_REFRESH_TOKEN_PREFIX}${'A'.repeat(65)}`;
    const personalGrantId = 'personal-grant';
    const retiring = { key: retiringKey, record: revokingRecord(organizationId, retiredToken) };
    store.listOrgSessions.mockResolvedValue([retiring]);
    store.listRetiringOrgSessions.mockResolvedValue([retiring]);
    sessionStore.readSession.mockResolvedValue({
      account: { grantId: personalGrantId, subject: accountId },
      keys: {} as CryptoKeyPair,
      kind: 'active',
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'B'.repeat(65)}`,
    });
    authWire.generateDeviceKey.mockResolvedValue({} as CryptoKeyPair);
    authWire.authorize.mockResolvedValue({
      code: 'C'.repeat(43),
      code_verifier: 'verifier',
      redirect_uri: 'https://example.test/callback',
    });
    const tokens: MintedTokens['tokens'] = new Map();
    authWire.mintTokens.mockResolvedValue({
      account: { expiresAt: Date.now() + 600_000, grantId: 'new-grant', subject: accountId },
      refreshToken: `${UTS_REFRESH_TOKEN_PREFIX}${'D'.repeat(65)}`,
      tokens,
    });

    const fetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<Response>();
    const requestedTokens: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const token = new URLSearchParams(await request.text()).get('token') ?? '';
      requestedTokens.push(token);
      fetchStarted.resolve();
      return releaseFetch.promise;
    });

    const revocation = revokeRetiredUtsOrgSessions(production, accountId);
    await fetchStarted.promise;
    const status = await signInUtsOrg(
      production,
      {} as Parameters<typeof signInUtsOrg>[1],
      accountId,
      personalGrantId,
      organizationId,
      new AbortController().signal,
      () => Promise.resolve(false)
    );
    releaseFetch.resolve(new Response(null, { status: 200 }));
    await revocation;

    expect(status).toMatchObject({
      grantId: 'new-grant',
      kind: 'signedIn',
      organizationId,
    });
    expect(requestedTokens).toStrictEqual([retiredToken]);
    expect(store.deleteOrgRecord.mock.calls).toStrictEqual([[env, retiringKey]]);
    expect(store.writeOrgSession).toHaveBeenCalledWith(
      env,
      { accountId, organizationId },
      expect.objectContaining({ kind: 'active', organizationId }),
      expect.anything()
    );
  });
});
