/* eslint-disable jest/no-hooks, max-lines, no-await-in-loop, no-continue, no-unmodified-loop-condition, promise/always-return, promise/avoid-new, promise/no-multiple-resolved, promise/prefer-await-to-callbacks, promise/prefer-await-to-then, require-await, typescript/no-unsafe-type-assertion, typescript/require-await, unicorn/no-useless-undefined, vitest/max-expects, vitest/no-conditional-in-test, vitest/no-hooks, vitest/prefer-describe-function-title, vitest/require-top-level-describe -- The fixture mocks stand in for the store modules and each test drives one retirement pass. */
import { UTS_REFRESH_TOKEN_PREFIX } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_STORES_LOCK } from './account-lifecycle';
import type { MintedTokens, authorize, generateDeviceKey, mintTokens } from './uts-auth-wire';
import { UtsAuthError } from './uts-auth-wire';
import type {
  deleteOrgRecord,
  listOrgSessions,
  listRetiringOrgSessions,
  moveOrgSessionToRetiring,
  readOrgSession,
  writeOrgSession,
  writeRetiringOrgSession,
} from './uts-org-session-store';
import { orgRecordKey, orgSessionChanges, utsOrgSessionStore } from './uts-org-session-store';
import {
  checkUtsOrgSession,
  retireUtsOrgSessions,
  revokeRetiredUtsOrgSessions,
  signInUtsOrg,
  utsOrgAccessToken,
} from './uts-org-session';
import type { ExtensionUtsScope } from './uts-scopes';
import {
  EXTENSION_ORG_AGENT_SCOPES,
  EXTENSION_UTS_SCOPE_LIST,
  EXTENSION_UTS_SCOPES,
} from './uts-scopes';
import type { readSession } from './uts-session-store';
import { UTS_TARGETS } from './uts-target';

const store = vi.hoisted(() => ({
  deleteOrgRecord: vi.fn<typeof deleteOrgRecord>(),
  listOrgSessions: vi.fn<typeof listOrgSessions>(),
  listRetiringOrgSessions: vi.fn<typeof listRetiringOrgSessions>(),
  moveOrgSessionToRetiring: vi.fn<typeof moveOrgSessionToRetiring>(),
  readOrgSession: vi.fn<typeof readOrgSession>(),
  writeOrgSession: vi.fn<typeof writeOrgSession>(),
  writeRetiringOrgSession: vi.fn<typeof writeRetiringOrgSession>(),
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

type LockMode = 'exclusive' | 'shared';
interface LockOptions {
  readonly mode?: LockMode;
  readonly signal?: AbortSignal;
}
interface LockEntry {
  readonly cleanup: () => void;
  readonly mode: LockMode;
  readonly reject: (reason: Error) => void;
  readonly resolve: (value: unknown) => void;
  readonly signal: AbortSignal;
  readonly work: () => Promise<unknown>;
}

const harness = vi.hoisted(() => ({
  activeLocks: new Map<string, { readers: number; writer: boolean }>(),
  deleteSawLock: [] as boolean[],
  fetchSawAccountLock: [] as boolean[],
  fetchSawLock: [] as boolean[],
  lockCounts: new Map<string, number>(),
  lockRequests: 0,
  locks: new Set<string>(),
  mintSawAccountLock: [] as boolean[],
  mintSawLock: [] as boolean[],
  queues: new Map<string, LockEntry[]>(),
  scheduled: new Set<string>(),
}));

const { production } = UTS_TARGETS;
const env = production.environment;
const accountId = 'synthetic-account';
const storeLock = `kilo-uts-org-${env}`;

function markLockHeld(name: string): void {
  harness.locks.add(name);
  harness.lockCounts.set(name, (harness.lockCounts.get(name) ?? 0) + 1);
}

function markLockReleased(name: string): void {
  const remaining = (harness.lockCounts.get(name) ?? 0) - 1;
  if (remaining > 0) {
    harness.lockCounts.set(name, remaining);
    return;
  }
  harness.lockCounts.delete(name);
  harness.locks.delete(name);
}

function canGrantLock(name: string, mode: LockMode): boolean {
  const state = harness.activeLocks.get(name);
  if (state === undefined) {
    return true;
  }
  return mode === 'shared' ? !state.writer : !state.writer && state.readers === 0;
}

function releaseLock(name: string, mode: LockMode): void {
  const state = harness.activeLocks.get(name);
  if (state === undefined) {
    return;
  }
  if (mode === 'shared') {
    state.readers -= 1;
  } else {
    state.writer = false;
  }
  if (state.readers === 0 && !state.writer) {
    harness.activeLocks.delete(name);
  }
  markLockReleased(name);
}

function scheduleLockFlush(name: string): void {
  if (harness.scheduled.has(name)) {
    return;
  }
  const queue = harness.queues.get(name);
  if (queue === undefined || queue.length === 0) {
    harness.queues.delete(name);
    return;
  }
  harness.scheduled.add(name);
  queueMicrotask(() => {
    harness.scheduled.delete(name);
    flushQueuedLocks(name);
  });
}

function flushQueuedLocks(name: string): void {
  const queue = harness.queues.get(name);
  if (queue === undefined) {
    return;
  }
  while (queue.length > 0) {
    const [entry] = queue;
    if (entry === undefined) {
      break;
    }
    if (entry.signal.aborted) {
      queue.shift();
      entry.reject(
        entry.signal.reason instanceof Error ? entry.signal.reason : new Error('aborted')
      );
      continue;
    }
    if (!canGrantLock(name, entry.mode)) {
      break;
    }
    queue.shift();
    entry.cleanup();
    const state = harness.activeLocks.get(name) ?? { readers: 0, writer: false };
    if (entry.mode === 'shared') {
      state.readers += 1;
    } else {
      state.writer = true;
    }
    harness.activeLocks.set(name, state);
    markLockHeld(name);
    // eslint-disable-next-line init-declarations -- assigned by the work call before use.
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(entry.work());
    } catch (error) {
      releaseLock(name, entry.mode);
      entry.reject(error instanceof Error ? error : new Error(String(error)));
      continue;
    }
    void result.then(
      value => {
        releaseLock(name, entry.mode);
        entry.resolve(value);
        scheduleLockFlush(name);
      },
      error => {
        releaseLock(name, entry.mode);
        entry.reject(error instanceof Error ? error : new Error(String(error)));
        scheduleLockFlush(name);
      }
    );
  }
  if (queue.length === 0) {
    harness.queues.delete(name);
  }
}

function requestLock(
  name: string,
  input: LockOptions | (() => Promise<unknown>),
  work?: () => Promise<unknown>
): Promise<unknown> {
  const callback = typeof input === 'function' ? input : work;
  if (callback === undefined) {
    throw new Error('Expected a lock function');
  }
  const mode: LockMode = typeof input === 'function' ? 'exclusive' : (input.mode ?? 'exclusive');
  const signal =
    typeof input === 'function'
      ? new AbortController().signal
      : (input.signal ?? new AbortController().signal);
  harness.lockRequests += 1;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    function onAbort(): void {
      const queue = harness.queues.get(name);
      const index = queue?.indexOf(entry) ?? -1;
      if (index === -1) {
        return;
      }
      queue?.splice(index, 1);
      entry.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      scheduleLockFlush(name);
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const entry: LockEntry = {
      cleanup,
      mode,
      reject: reason => {
        cleanup();
        reject(reason);
      },
      resolve: value => {
        cleanup();
        resolve(value);
      },
      signal,
      work: callback,
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const queue = harness.queues.get(name) ?? [];
    queue.push(entry);
    harness.queues.set(name, queue);
    scheduleLockFlush(name);
  });
}

Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: requestLock } });

// eslint-disable-next-line max-params -- organization, token, grant and subject are separate fixture inputs.
function activeRecord(
  organizationId: string,
  refreshToken: string,
  grantId = 'live-grant',
  subject = accountId
) {
  return {
    account: { grantId, subject },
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

// eslint-disable-next-line max-params -- grant, scopes, token prefix and optional refresh token are separate inputs.
function mintedResult(
  grantId: string,
  scopes: readonly ExtensionUtsScope[],
  tokenPrefix: string,
  refreshToken?: string
): MintedTokens {
  const expiresAt = Date.now() + 600_000;
  const tokens = new Map<ExtensionUtsScope, { expiresAt: number; token: string }>();
  for (const [index, item] of scopes.entries()) {
    tokens.set(item, { expiresAt, token: `${tokenPrefix}-${String(index)}` });
  }
  return {
    account: { expiresAt, grantId, subject: accountId },
    refreshToken,
    tokens,
  };
}

beforeEach(() => {
  harness.activeLocks.clear();
  harness.deleteSawLock = [];
  harness.fetchSawAccountLock = [];
  harness.fetchSawLock = [];
  harness.lockCounts.clear();
  harness.lockRequests = 0;
  harness.locks.clear();
  harness.mintSawAccountLock = [];
  harness.mintSawLock = [];
  harness.queues.clear();
  harness.scheduled.clear();
  store.deleteOrgRecord.mockReset();
  store.deleteOrgRecord.mockImplementation(async () => {
    harness.deleteSawLock.push(harness.locks.has(storeLock));
  });
  store.listOrgSessions.mockReset();
  store.listOrgSessions.mockResolvedValue([]);
  store.listRetiringOrgSessions.mockReset();
  store.listRetiringOrgSessions.mockResolvedValue([]);
  store.moveOrgSessionToRetiring.mockReset();
  store.moveOrgSessionToRetiring.mockResolvedValue(undefined);
  store.readOrgSession.mockReset();
  store.readOrgSession.mockResolvedValue(undefined);
  store.writeOrgSession.mockReset();
  store.writeOrgSession.mockResolvedValue(undefined);
  store.writeRetiringOrgSession.mockReset();
  store.writeRetiringOrgSession.mockResolvedValue(undefined);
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
    const retired = {
      key: `${accountId}:org-live:revoking:retired-grant`,
      record: revokingRecord('org-live', 'retired-token'),
    };
    store.listOrgSessions.mockResolvedValue([
      {
        key: `${accountId}:org-active`,
        record: activeRecord('org-active', 'live-token'),
      },
      retired,
      {
        key: `${accountId}:org-active`,
        record: revokingRecord('org-active', 'live-slot-token'),
      },
    ]);
    store.listRetiringOrgSessions.mockResolvedValue([retired]);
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
    const failing = {
      key: `${accountId}:org-a:revoking:retired-grant`,
      record: revokingRecord('org-a', 'failing-token'),
    };
    const succeeding = {
      key: `${accountId}:org-b:revoking:retired-grant`,
      record: revokingRecord('org-b', 'succeeding-token'),
    };
    store.listOrgSessions.mockResolvedValue([failing, succeeding]);
    store.listRetiringOrgSessions.mockResolvedValue([failing, succeeding]);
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
    let live: ReturnType<typeof activeRecord> | undefined = undefined;
    store.listOrgSessions.mockResolvedValue([retiring]);
    store.listRetiringOrgSessions.mockResolvedValue([retiring]);
    store.readOrgSession.mockImplementation(async () => live);
    store.writeOrgSession.mockImplementation(async (_environment, _identity, record) => {
      if (record?.kind === 'active') {
        live = record;
      }
    });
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

const syntheticId = (sequence: number): string =>
  `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
const refreshTokenFor = (letter: string): string =>
  `${UTS_REFRESH_TOKEN_PREFIX}${letter.repeat(65)}`;

describe('utsOrgAccessToken', () => {
  const scopeA = EXTENSION_UTS_SCOPES.gatewayInference;
  const scopeB = EXTENSION_UTS_SCOPES.cloudAgentRead;

  it('mints without holding the store lock and lets another organization mint in parallel', async () => {
    const grant = syntheticId(1);
    const orgA = syntheticId(3);
    const orgB = syntheticId(4);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockImplementation((_environment, _account, organizationId) =>
      Promise.resolve(activeRecord(organizationId, refreshTokenFor('E'), grant))
    );
    const releaseFirst = Promise.withResolvers<MintedTokens>();
    const firstStarted = Promise.withResolvers<void>();
    let firstPending = true;
    let secondStartedWhileFirstPending = false;
    let calls = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      calls += 1;
      harness.mintSawLock.push(harness.locks.has(storeLock));
      harness.mintSawAccountLock.push(harness.locks.has(ACCOUNT_STORES_LOCK));
      if (options.organizationId === orgA) {
        firstStarted.resolve();
        try {
          return await releaseFirst.promise;
        } finally {
          firstPending = false;
        }
      }
      secondStartedWhileFirstPending = firstPending;
      return mintedResult(grant, options.scopes, 'peer');
    });

    const first = utsOrgAccessToken(
      production,
      accountId,
      orgA,
      scopeA,
      expected,
      new AbortController().signal
    );
    await firstStarted.promise;
    const second = utsOrgAccessToken(
      production,
      accountId,
      orgB,
      scopeB,
      expected,
      new AbortController().signal
    );
    let secondSettled = false;
    void second.then(
      () => {
        secondSettled = true;
      },
      () => {
        secondSettled = true;
      }
    );
    for (let attempt = 0; attempt < 100 && !secondSettled; attempt += 1) {
      await Promise.resolve();
    }
    const overlapped = secondStartedWhileFirstPending;
    releaseFirst.resolve(mintedResult(grant, [scopeA], 'first'));
    const [firstToken, secondToken] = await Promise.all([first, second]);

    expect(harness.mintSawLock).toStrictEqual([false, false]);
    expect(harness.mintSawAccountLock).toStrictEqual([false, false]);
    expect(overlapped).toBe(true);
    expect(firstToken).toBe('first-0');
    expect(secondToken).toBe('peer-0');
    expect(calls).toBe(2);
  });

  it('serves a cached token while another organization mint is in flight', async () => {
    const grant = syntheticId(1);
    const orgA = syntheticId(5);
    const orgB = syntheticId(6);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockImplementation((_environment, _account, organizationId) =>
      Promise.resolve(activeRecord(organizationId, refreshTokenFor('F'), grant))
    );
    const releaseMint = Promise.withResolvers<MintedTokens>();
    const mintStarted = Promise.withResolvers<void>();
    let firstPending = true;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      if (options.organizationId === orgA) {
        harness.mintSawLock.push(harness.locks.has(storeLock));
        harness.mintSawAccountLock.push(harness.locks.has(ACCOUNT_STORES_LOCK));
        mintStarted.resolve();
        try {
          return await releaseMint.promise;
        } finally {
          firstPending = false;
        }
      }
      return mintedResult(grant, options.scopes, 'cached');
    });

    const primed = await utsOrgAccessToken(
      production,
      accountId,
      orgB,
      scopeB,
      expected,
      new AbortController().signal
    );
    expect(primed).toBe('cached-0');
    authWire.mintTokens.mockClear();
    harness.mintSawLock = [];
    harness.mintSawAccountLock = [];

    const pendingMint = utsOrgAccessToken(
      production,
      accountId,
      orgA,
      scopeA,
      expected,
      new AbortController().signal
    );
    await mintStarted.promise;
    let cacheResolved = false;
    const cacheHit = utsOrgAccessToken(
      production,
      accountId,
      orgB,
      scopeB,
      expected,
      new AbortController().signal
    ).then(token => {
      cacheResolved = true;
      return token;
    });
    for (let attempt = 0; attempt < 100 && !cacheResolved; attempt += 1) {
      await Promise.resolve();
    }
    const servedWhilePending = cacheResolved && firstPending;
    releaseMint.resolve(mintedResult(grant, [scopeA], 'fresh'));
    const [freshToken, cachedToken] = await Promise.all([pendingMint, cacheHit]);

    expect(harness.mintSawLock).toStrictEqual([false]);
    expect(harness.mintSawAccountLock).toStrictEqual([false]);
    expect(servedWhilePending).toBe(true);
    expect(freshToken).toBe('fresh-0');
    expect(cachedToken).toBe('cached-0');
    // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
    expect(authWire.mintTokens).toHaveBeenCalledTimes(1);
  });

  it('rejects an in-flight mint after retirement without clearing or caching', async () => {
    const grant = syntheticId(1);
    const org = syntheticId(7);
    const refreshToken = refreshTokenFor('G');
    const expected = { grantId: grant, subject: accountId };
    let live: ReturnType<typeof activeRecord> | undefined = activeRecord(org, refreshToken, grant);
    store.readOrgSession.mockImplementation(async () => live);
    store.listOrgSessions.mockResolvedValue([
      { key: orgRecordKey(accountId, org), record: activeRecord(org, refreshToken, grant) },
    ]);
    store.moveOrgSessionToRetiring.mockImplementation(async () => {
      live = undefined;
    });
    const releaseMint = Promise.withResolvers<MintedTokens>();
    const mintStarted = Promise.withResolvers<void>();
    authWire.mintTokens.mockImplementation(async () => {
      harness.mintSawLock.push(harness.locks.has(storeLock));
      harness.mintSawAccountLock.push(harness.locks.has(ACCOUNT_STORES_LOCK));
      mintStarted.resolve();
      return releaseMint.promise;
    });

    const pending = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    await mintStarted.promise;
    let retired = false;
    const retirement = retireUtsOrgSessions(production, accountId).then(() => {
      retired = true;
    });
    for (let attempt = 0; attempt < 100 && !retired; attempt += 1) {
      await Promise.resolve();
    }
    const retiredWhileMintPending = retired;
    releaseMint.resolve(mintedResult(grant, [scopeA], 'stale'));
    const outcome = await pending.then(
      token => ({ ok: true as const, token }),
      (error: unknown) => ({ error, ok: false as const })
    );
    await retirement;

    expect(retiredWhileMintPending).toBe(true);
    expect(outcome).toMatchObject({ error: { reason: 'expired' }, ok: false });
    expect(harness.mintSawLock).toStrictEqual([false]);
    expect(harness.mintSawAccountLock).toStrictEqual([false]);
    expect(store.moveOrgSessionToRetiring).toHaveBeenCalledWith(
      env,
      { accountId, organizationId: org },
      expect.objectContaining({ kind: 'revoking' })
    );
    await expect(
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal)
    ).rejects.toMatchObject({ reason: 'expired' });
    // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
    expect(authWire.mintTokens).toHaveBeenCalledTimes(1);
  });

  it('rejects an in-flight mint invalidated by another document without clearing the live grant', async () => {
    const grant = syntheticId(1);
    const org = syntheticId(8);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('H'), grant));
    const releaseMint = Promise.withResolvers<MintedTokens>();
    const mintStarted = Promise.withResolvers<void>();
    let calls = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      calls += 1;
      harness.mintSawLock.push(harness.locks.has(storeLock));
      if (calls === 1) {
        mintStarted.resolve();
        return releaseMint.promise;
      }
      return mintedResult(grant, options.scopes, 'fresh');
    });

    const pending = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    await mintStarted.promise;
    const delivered = Promise.withResolvers<void>();
    const relay = (): void => {
      delivered.resolve();
    };
    orgSessionChanges(env).addEventListener('message', relay, { once: true });
    const otherDocument = new BroadcastChannel(utsOrgSessionStore(env));
    try {
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin.
      otherDocument.postMessage({ accountId, organizationId: org });
      await delivered.promise;
    } finally {
      orgSessionChanges(env).removeEventListener('message', relay);
      otherDocument.close();
    }
    releaseMint.resolve(mintedResult(grant, [scopeA], 'stale'));
    const outcome = await pending.then(
      token => ({ ok: true as const, token }),
      (error: unknown) => ({ error, ok: false as const })
    );

    expect(outcome).toMatchObject({ error: { reason: 'expired' }, ok: false });
    expect(harness.mintSawLock).toStrictEqual([false]);
    expect(store.writeOrgSession).not.toHaveBeenCalled();
    const fresh = await utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    expect(fresh).toBe('fresh-0');
    expect(calls).toBe(2);
  });

  it('does not clear a replacement grant when an in-flight mint expires', async () => {
    const grantA = syntheticId(1);
    const grantB = syntheticId(2);
    const org = syntheticId(10);
    let live = activeRecord(org, refreshTokenFor('J'), grantA);
    store.readOrgSession.mockImplementation(async () => live);
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    authWire.mintTokens.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      throw new UtsAuthError('expired');
    });

    const pending = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      { grantId: grantA, subject: accountId },
      new AbortController().signal
    );
    await started.promise;
    live = activeRecord(org, refreshTokenFor('K'), grantB);
    release.resolve();
    const outcome = await pending.then(
      token => ({ ok: true as const, token }),
      (error: unknown) => ({ error, ok: false as const })
    );

    expect(outcome).toMatchObject({ error: { reason: 'expired' }, ok: false });
    expect(store.writeOrgSession).not.toHaveBeenCalled();
  });

  it('clears the warm cache when expiry cleanup finds a replacement grant', async () => {
    const grantA = syntheticId(1);
    const grantB = syntheticId(2);
    const org = syntheticId(126);
    let live = activeRecord(org, refreshTokenFor('3'), grantA);
    store.readOrgSession.mockImplementation(async () => live);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      calls += 1;
      if (calls === 1) {
        return mintedResult(grantA, options.scopes, 'old');
      }
      started.resolve();
      await release.promise;
      throw new UtsAuthError('expired');
    });

    await expect(
      utsOrgAccessToken(
        production,
        accountId,
        org,
        scopeA,
        { grantId: grantA, subject: accountId },
        new AbortController().signal
      )
    ).resolves.toBe('old-0');
    const pending = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeB,
      { grantId: grantA, subject: accountId },
      new AbortController().signal
    );
    await started.promise;
    live = activeRecord(org, refreshTokenFor('4'), grantB);
    release.resolve();

    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    expect(store.writeOrgSession).not.toHaveBeenCalled();
    await expect(
      utsOrgAccessToken(
        production,
        accountId,
        org,
        scopeA,
        { grantId: grantA, subject: accountId },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ reason: 'expired' });
  });

  it('clears the warm cache when expiry cleanup fails', async () => {
    const grant = syntheticId(1);
    const org = syntheticId(127);
    const live = activeRecord(org, refreshTokenFor('5'), grant);
    store.readOrgSession.mockResolvedValue(live);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      calls += 1;
      if (calls === 1) {
        return mintedResult(grant, options.scopes, 'old');
      }
      if (calls === 2) {
        started.resolve();
        await release.promise;
        throw new UtsAuthError('expired');
      }
      return mintedResult(grant, options.scopes, 'new');
    });

    await expect(
      utsOrgAccessToken(
        production,
        accountId,
        org,
        scopeA,
        { grantId: grant, subject: accountId },
        new AbortController().signal
      )
    ).resolves.toBe('old-0');
    const pending = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeB,
      { grantId: grant, subject: accountId },
      new AbortController().signal
    );
    await started.promise;
    store.readOrgSession.mockRejectedValueOnce(new Error('store unavailable'));
    release.resolve();

    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    await expect(
      utsOrgAccessToken(
        production,
        accountId,
        org,
        scopeA,
        { grantId: grant, subject: accountId },
        new AbortController().signal
      )
    ).resolves.toBe('new-0');
  });

  it('keeps the stored grant when every waiter aborts with an expired reason', async () => {
    const grant = syntheticId(1);
    const org = syntheticId(128);
    const live = activeRecord(org, refreshTokenFor('6'), grant);
    store.readOrgSession.mockResolvedValue(live);
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'after-abort')
    );
    const abort = new AbortController();

    const pending = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      { grantId: grant, subject: accountId },
      abort.signal
    );
    abort.abort(new UtsAuthError('expired'));

    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await Promise.resolve();
    }
    expect(store.writeOrgSession).not.toHaveBeenCalled();
    await expect(
      utsOrgAccessToken(
        production,
        accountId,
        org,
        scopeA,
        { grantId: grant, subject: accountId },
        new AbortController().signal
      )
    ).resolves.toBe('after-abort-0');
  });

  it('skips an all-aborted chunk while a later chunk still has a pending waiter', async () => {
    const grant = syntheticId(1);
    const org = syntheticId(129);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('7'), grant));
    const scopes = Array.from(
      { length: 17 },
      (_unused, index) => `kilo-api:synthetic-${String(index)}` as ExtensionUtsScope
    );
    const mintedScopes: ExtensionUtsScope[][] = [];
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let calls = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      calls += 1;
      mintedScopes.push([...options.scopes]);
      if (calls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return mintedResult(grant, options.scopes, `chunk${String(calls)}`);
    });
    const controllers = scopes.map(() => new AbortController());
    const pending = scopes.map((scope, index) =>
      utsOrgAccessToken(
        production,
        accountId,
        org,
        scope,
        expected,
        controllers[index]?.signal ?? new AbortController().signal
      )
    );
    await firstStarted.promise;
    for (const controller of controllers.slice(8, 16)) {
      controller.abort();
    }
    releaseFirst.resolve();
    const results = await Promise.allSettled(pending);

    expect(results.slice(0, 8).map(result => result.status)).toStrictEqual(
      Array.from({ length: 8 }, () => 'fulfilled' as const)
    );
    expect(results.slice(8, 16).map(result => result.status)).toStrictEqual(
      Array.from({ length: 8 }, () => 'rejected' as const)
    );
    expect(results[16]).toMatchObject({ status: 'fulfilled', value: 'chunk2-0' });
    expect(mintedScopes.map(scopesInCall => scopesInCall.length)).toStrictEqual([8, 1]);
    expect(mintedScopes[1]).toStrictEqual([scopes[16]]);
  });

  it('clears the live slot under the store lock when the same grant expires during mint', async () => {
    const grant = syntheticId(1);
    const org = syntheticId(11);
    let live: ReturnType<typeof activeRecord> | undefined = activeRecord(
      org,
      refreshTokenFor('L'),
      grant
    );
    const writeSawLock: boolean[] = [];
    store.readOrgSession.mockImplementation(async () => live);
    store.writeOrgSession.mockImplementation(async () => {
      writeSawLock.push(harness.locks.has(storeLock));
      live = undefined;
    });
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    authWire.mintTokens.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      throw new UtsAuthError('expired');
    });

    const pending = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      { grantId: grant, subject: accountId },
      new AbortController().signal
    );
    await started.promise;
    release.resolve();

    await expect(pending).rejects.toMatchObject({ reason: 'expired' });
    expect(writeSawLock).toStrictEqual([true]);
    expect(store.writeOrgSession).toHaveBeenCalledWith(env, { accountId, organizationId: org });
    await expect(
      utsOrgAccessToken(
        production,
        accountId,
        org,
        scopeA,
        { grantId: grant, subject: accountId },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ reason: 'expired' });
    // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
    expect(authWire.mintTokens).toHaveBeenCalledTimes(1);
  });

  it('serves a warm live token without acquiring a lock or reading the store', async () => {
    const grant = syntheticId(101);
    const org = syntheticId(102);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('W'), grant));
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'warm')
    );

    const first = await utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    store.readOrgSession.mockClear();
    authWire.mintTokens.mockClear();
    harness.lockRequests = 0;

    const second = await utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );

    expect(first).toBe('warm-0');
    expect(second).toBe(first);
    expect(store.readOrgSession).not.toHaveBeenCalled();
    expect(authWire.mintTokens).not.toHaveBeenCalled();
    expect(harness.lockRequests).toBe(0);
  });

  it('re-reads the stored grant once the fixed verified-grant TTL expires', async () => {
    const grant = syntheticId(103);
    const org = syntheticId(104);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('X'), grant));
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'ttl')
    );
    const base = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      const token = await utsOrgAccessToken(
        production,
        accountId,
        org,
        scopeA,
        expected,
        new AbortController().signal
      );
      store.readOrgSession.mockClear();
      authWire.mintTokens.mockClear();
      harness.lockRequests = 0;

      nowSpy.mockReturnValue(base + 20_000);
      await expect(
        utsOrgAccessToken(
          production,
          accountId,
          org,
          scopeA,
          expected,
          new AbortController().signal
        )
      ).resolves.toBe(token);
      expect(harness.lockRequests).toBe(0);
      expect(store.readOrgSession).not.toHaveBeenCalled();

      nowSpy.mockReturnValue(base + 30_000);
      await expect(
        utsOrgAccessToken(
          production,
          accountId,
          org,
          scopeA,
          expected,
          new AbortController().signal
        )
      ).resolves.toBe(token);
      expect(store.readOrgSession.mock.calls).toStrictEqual([[env, accountId, org]]);
      expect(authWire.mintTokens).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('drops the verified grant when a suspended document becomes visible again', async () => {
    const grant = syntheticId(105);
    const org = syntheticId(106);
    const expected = { grantId: grant, subject: accountId };
    const visibility = new EventTarget();
    vi.stubGlobal('document', visibility);
    let live: ReturnType<typeof activeRecord> | undefined = activeRecord(
      org,
      refreshTokenFor('Y'),
      grant
    );
    store.readOrgSession.mockImplementation(async () => live);
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'visible')
    );

    await utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    store.readOrgSession.mockClear();
    authWire.mintTokens.mockClear();
    harness.lockRequests = 0;
    live = undefined;
    visibility.dispatchEvent(new Event('visibilitychange'));

    await expect(
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal)
    ).rejects.toMatchObject({ reason: 'expired' });
    expect(store.readOrgSession.mock.calls).toStrictEqual([[env, accountId, org]]);
    expect(authWire.mintTokens).not.toHaveBeenCalled();
  });

  it('clears a warm cached token when another document broadcasts a change', async () => {
    const grant = syntheticId(107);
    const org = syntheticId(108);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('Z'), grant));
    let mintCount = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      mintCount += 1;
      return mintedResult(grant, options.scopes, `broadcast${String(mintCount)}`);
    });
    const primed = await utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    store.readOrgSession.mockClear();
    authWire.mintTokens.mockClear();
    const delivered = Promise.withResolvers<void>();
    const relay = (): void => {
      delivered.resolve();
    };
    orgSessionChanges(env).addEventListener('message', relay, { once: true });
    const otherDocument = new BroadcastChannel(utsOrgSessionStore(env));
    try {
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin.
      otherDocument.postMessage({ accountId, organizationId: org });
      await delivered.promise;
    } finally {
      orgSessionChanges(env).removeEventListener('message', relay);
      otherDocument.close();
    }

    const fresh = await utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );

    expect(fresh).not.toBe(primed);
    expect(store.readOrgSession.mock.calls).toStrictEqual([
      [env, accountId, org],
      [env, accountId, org],
    ]);
    expect(authWire.mintTokens).toHaveBeenCalledWith(
      production,
      expect.anything(),
      expect.objectContaining({ organizationId: org, scopes: [scopeA] })
    );
  });

  it('coalesces concurrent scopes into one deduplicated bounded mint', async () => {
    const grant = syntheticId(109);
    const org = syntheticId(110);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('A'), grant));
    const mintedScopes: ExtensionUtsScope[][] = [];
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      const { scopes } = options;
      mintedScopes.push([...scopes]);
      return mintedResult(grant, scopes, 'batch');
    });
    const { signal } = new AbortController();

    const [first, duplicate, second] = await Promise.all([
      utsOrgAccessToken(production, accountId, org, scopeA, expected, signal),
      utsOrgAccessToken(production, accountId, org, scopeA, expected, signal),
      utsOrgAccessToken(production, accountId, org, scopeB, expected, signal),
    ]);

    expect(first).toBe(duplicate);
    expect(second).not.toBe(first);
    expect(mintedScopes).toHaveLength(1);
    expect(mintedScopes[0]?.toSorted()).toStrictEqual([scopeA, scopeB].toSorted());
    expect(store.readOrgSession.mock.calls).toStrictEqual([
      [env, accountId, org],
      [env, accountId, org],
    ]);
  });

  it('splits uncached scopes into mint requests no larger than the contract limit', async () => {
    const grant = syntheticId(111);
    const org = syntheticId(112);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('B'), grant));
    const mintedScopes: ExtensionUtsScope[][] = [];
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      const { scopes } = options;
      mintedScopes.push([...scopes]);
      return mintedResult(grant, scopes, 'chunk');
    });
    const { signal } = new AbortController();

    const tokens = await Promise.all(
      EXTENSION_UTS_SCOPE_LIST.map(scope =>
        utsOrgAccessToken(production, accountId, org, scope, expected, signal)
      )
    );

    expect(tokens).toHaveLength(EXTENSION_UTS_SCOPE_LIST.length);
    expect(EXTENSION_UTS_SCOPE_LIST.length).toBeGreaterThan(8);
    expect(mintedScopes.map(scopes => scopes.length)).toStrictEqual(
      Array.from({ length: Math.ceil(EXTENSION_UTS_SCOPE_LIST.length / 8) }, (_unused, index) =>
        Math.min(8, EXTENSION_UTS_SCOPE_LIST.length - index * 8)
      )
    );
    expect(mintedScopes.flat().toSorted()).toStrictEqual([...EXTENSION_UTS_SCOPE_LIST].toSorted());
  });

  it('joins an in-flight mint for the same scope without issuing a duplicate request', async () => {
    const grant = syntheticId(113);
    const org = syntheticId(114);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('C'), grant));
    const release = Promise.withResolvers<MintedTokens>();
    const started = Promise.withResolvers<void>();
    authWire.mintTokens.mockImplementation(async () => {
      started.resolve();
      return release.promise;
    });
    const { signal } = new AbortController();

    const first = utsOrgAccessToken(production, accountId, org, scopeA, expected, signal);
    await started.promise;
    const second = utsOrgAccessToken(production, accountId, org, scopeA, expected, signal);
    await Promise.resolve();
    release.resolve(mintedResult(grant, [scopeA], 'shared'));

    const [firstToken, secondToken] = await Promise.all([first, second]);

    expect(firstToken).toBe(secondToken);
    // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
    expect(authWire.mintTokens).toHaveBeenCalledTimes(1);
    expect(store.readOrgSession.mock.calls).toStrictEqual([
      [env, accountId, org],
      [env, accountId, org],
    ]);
  });

  it('rejects only the caller whose scope was not issued', async () => {
    const grant = syntheticId(115);
    const org = syntheticId(116);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('D'), grant));
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(
        grant,
        options.scopes.filter(scope => scope !== scopeB),
        'partial'
      )
    );
    const { signal } = new AbortController();

    const first = utsOrgAccessToken(production, accountId, org, scopeA, expected, signal);
    const second = utsOrgAccessToken(production, accountId, org, scopeB, expected, signal);
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    expect(firstResult).toStrictEqual({ status: 'fulfilled', value: 'partial-0' });
    expect(secondResult).toMatchObject({ reason: { reason: 'issuer' }, status: 'rejected' });
    store.readOrgSession.mockClear();
    authWire.mintTokens.mockClear();
    harness.lockRequests = 0;
    await expect(
      utsOrgAccessToken(production, accountId, org, scopeA, expected, signal)
    ).resolves.toBe('partial-0');
    expect(store.readOrgSession).not.toHaveBeenCalled();
    expect(authWire.mintTokens).not.toHaveBeenCalled();
    expect(harness.lockRequests).toBe(0);
  });

  it('rejects only the aborted waiter in a shared batch', async () => {
    const grant = syntheticId(117);
    const org = syntheticId(118);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('E'), grant));
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'sibling')
    );
    const aborted = new AbortController();

    const first = utsOrgAccessToken(production, accountId, org, scopeA, expected, aborted.signal);
    const second = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeB,
      expected,
      new AbortController().signal
    );
    aborted.abort();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).resolves.toBe('sibling-0');
    expect(authWire.mintTokens).toHaveBeenCalledWith(
      production,
      expect.anything(),
      expect.objectContaining({ organizationId: org, scopes: [scopeB] })
    );
  });

  it('skips the queued batch without reading or minting when every waiter aborts', async () => {
    const grant = syntheticId(119);
    const org = syntheticId(120);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('F'), grant));
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();

    const first = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      firstAbort.signal
    );
    const second = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeB,
      expected,
      secondAbort.signal
    );
    firstAbort.abort();
    secondAbort.abort();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(store.readOrgSession).not.toHaveBeenCalled();
    expect(authWire.mintTokens).not.toHaveBeenCalled();
  });

  it('bounds the verified-grant cache by evicting its oldest entry', async () => {
    const grant = syntheticId(121);
    store.readOrgSession.mockImplementation((_environment, _account, organizationId) =>
      Promise.resolve(activeRecord(organizationId, refreshTokenFor('G'), grant))
    );
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'bounded')
    );
    const { signal } = new AbortController();
    for (let index = 0; index < 65; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- priming sequential cache entries keeps insertion order deterministic.
      await utsOrgAccessToken(
        production,
        accountId,
        syntheticId(200 + index),
        scopeA,
        { grantId: grant, subject: accountId },
        signal
      );
    }
    store.readOrgSession.mockClear();
    authWire.mintTokens.mockClear();
    harness.lockRequests = 0;

    await expect(
      utsOrgAccessToken(
        production,
        accountId,
        syntheticId(200),
        scopeA,
        { grantId: grant, subject: accountId },
        signal
      )
    ).resolves.toBe('bounded-0');
    expect(store.readOrgSession.mock.calls).toStrictEqual([[env, accountId, syntheticId(200)]]);
    expect(authWire.mintTokens).not.toHaveBeenCalled();
    expect(harness.lockRequests).toBeGreaterThan(0);
  });
});

describe('checkUtsOrgSession', () => {
  it('does not return or cache a minted grant when the live record was replaced', async () => {
    const grantA = syntheticId(1);
    const grantB = syntheticId(2);
    const org = syntheticId(9);
    let live = activeRecord(org, refreshTokenFor('M'), grantA);
    store.readOrgSession.mockImplementation(async () => live);
    const release = Promise.withResolvers<MintedTokens>();
    const started = Promise.withResolvers<void>();
    authWire.mintTokens.mockImplementation(async () => {
      started.resolve();
      return release.promise;
    });

    const pending = checkUtsOrgSession(production, accountId, org, new AbortController().signal);
    await started.promise;
    live = activeRecord(org, refreshTokenFor('N'), grantB);
    release.resolve(mintedResult(grantA, EXTENSION_ORG_AGENT_SCOPES, 'stale'));
    const status = await pending;

    expect(status).toStrictEqual({ kind: 'signedOut' });
    live = activeRecord(org, refreshTokenFor('M'), grantA);
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grantA, options.scopes, 'fresh')
    );
    const token = await utsOrgAccessToken(
      production,
      accountId,
      org,
      EXTENSION_ORG_AGENT_SCOPES[0],
      { grantId: grantA, subject: accountId },
      new AbortController().signal
    );
    expect(token).toBe('fresh-0');
  });

  it.each([
    ['missing', undefined],
    ['revoking', revokingRecord(syntheticId(131), refreshTokenFor('8'))],
  ])('clears the warm cache when check observes a %s live slot', async (_kind, nextRecord) => {
    const grant = syntheticId(1);
    const org = syntheticId(130);
    const [scope] = EXTENSION_ORG_AGENT_SCOPES;
    if (scope === undefined) {
      throw new Error('an organization grant names at least one scope');
    }
    const expected = { grantId: grant, subject: accountId };
    let live: ReturnType<typeof activeRecord> | ReturnType<typeof revokingRecord> | undefined =
      activeRecord(org, refreshTokenFor('9'), grant);
    store.readOrgSession.mockImplementation(async () => live);
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'prime')
    );

    await expect(
      utsOrgAccessToken(production, accountId, org, scope, expected, new AbortController().signal)
    ).resolves.toBe('prime-0');
    live = nextRecord;
    const status = await checkUtsOrgSession(
      production,
      accountId,
      org,
      new AbortController().signal
    );
    expect(status).toStrictEqual({ kind: 'signedOut' });
    store.readOrgSession.mockClear();
    authWire.mintTokens.mockClear();

    await expect(
      utsOrgAccessToken(production, accountId, org, scope, expected, new AbortController().signal)
    ).rejects.toMatchObject({ reason: 'expired' });
    expect(store.readOrgSession.mock.calls).toStrictEqual([[env, accountId, org]]);
    expect(authWire.mintTokens).not.toHaveBeenCalled();
  });

  it('recovers a revoking live record with revocation outside the store lock', async () => {
    const org = syntheticId(12);
    const token = refreshTokenFor('O');
    const retired = revokingRecord(org, token);
    store.readOrgSession.mockResolvedValue(retired);
    store.listRetiringOrgSessions.mockResolvedValue([
      { key: `${accountId}:${org}:revoking:retired-grant`, record: retired },
    ]);
    const revoked: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      revoked.push(new URLSearchParams(await request.text()).get('token') ?? '');
      harness.fetchSawLock.push(harness.locks.has(storeLock));
      harness.fetchSawAccountLock.push(harness.locks.has(ACCOUNT_STORES_LOCK));
      return new Response(null, { status: 200 });
    });

    const status = await checkUtsOrgSession(
      production,
      accountId,
      org,
      new AbortController().signal
    );

    expect(status).toStrictEqual({ kind: 'signedOut' });
    expect(revoked).toStrictEqual([token]);
    expect(harness.fetchSawLock).toStrictEqual([false]);
    expect(harness.fetchSawAccountLock).toStrictEqual([false]);
    expect(store.moveOrgSessionToRetiring).toHaveBeenCalledWith(
      env,
      { accountId, organizationId: org },
      expect.objectContaining({ grantId: 'retired-grant', kind: 'revoking' })
    );
    expect(store.deleteOrgRecord.mock.calls).toStrictEqual([
      [env, `${accountId}:${org}:revoking:retired-grant`],
    ]);
    expect(harness.deleteSawLock).toStrictEqual([true]);
  });
});

describe('signInUtsOrg', () => {
  it('revokes a retiring record during sign-in cleanup without holding a lock', async () => {
    const org = syntheticId(13);
    const newGrantId = syntheticId(1);
    const retiringToken = refreshTokenFor('P');
    const retiringKey = `${accountId}:${org}:revoking:retired-grant`;
    let live: ReturnType<typeof activeRecord> | undefined = undefined;
    store.readOrgSession.mockImplementation(async () => live);
    store.writeOrgSession.mockImplementation(async (_environment, _identity, record) => {
      if (record?.kind === 'active') {
        live = record;
      }
    });
    store.listRetiringOrgSessions.mockResolvedValue([
      { key: retiringKey, record: revokingRecord(org, retiringToken) },
    ]);
    sessionStore.readSession.mockResolvedValue({
      account: { grantId: syntheticId(2), subject: accountId },
      keys: {} as CryptoKeyPair,
      kind: 'active',
      refreshToken: refreshTokenFor('Q'),
    });
    authWire.generateDeviceKey.mockResolvedValue({} as CryptoKeyPair);
    authWire.authorize.mockResolvedValue({
      code: 'C'.repeat(43),
      code_verifier: 'verifier',
      redirect_uri: 'https://example.test/callback',
    });
    authWire.mintTokens.mockResolvedValue(
      mintedResult(newGrantId, EXTENSION_ORG_AGENT_SCOPES, 'signin', refreshTokenFor('R'))
    );
    const revoked: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      revoked.push(new URLSearchParams(await request.text()).get('token') ?? '');
      harness.fetchSawLock.push(harness.locks.has(storeLock));
      harness.fetchSawAccountLock.push(harness.locks.has(ACCOUNT_STORES_LOCK));
      return new Response(null, { status: 200 });
    });

    const status = await signInUtsOrg(
      production,
      {} as Parameters<typeof signInUtsOrg>[1],
      accountId,
      syntheticId(2),
      org,
      new AbortController().signal,
      () => Promise.resolve(false)
    );

    expect(status).toMatchObject({ grantId: newGrantId, kind: 'signedIn', organizationId: org });
    expect(revoked).toStrictEqual([retiringToken]);
    expect(harness.fetchSawLock).toStrictEqual([false]);
    expect(harness.fetchSawAccountLock).toStrictEqual([false]);
    expect(store.deleteOrgRecord.mock.calls).toStrictEqual([[env, retiringKey]]);
    expect(harness.deleteSawLock).toStrictEqual([true]);
    expect(store.writeOrgSession).toHaveBeenCalledWith(
      env,
      { accountId, organizationId: org },
      expect.objectContaining({ kind: 'active', organizationId: org }),
      expect.anything()
    );
  });

  it('returns signed out when sign-out retires the new grant while cleanup is pending', async () => {
    const org = syntheticId(14);
    const newGrantId = syntheticId(1);
    const retiringKey = `${accountId}:${org}:revoking:retired-grant`;
    const retiring = { key: retiringKey, record: revokingRecord(org, refreshTokenFor('S')) };
    let durableRetiring: (typeof retiring)[] = [retiring];
    let live: ReturnType<typeof activeRecord> | undefined = undefined;
    store.readOrgSession.mockImplementation(async () => live);
    store.writeOrgSession.mockImplementation(async (_environment, _identity, record) => {
      if (record?.kind === 'active') {
        live = record;
      }
    });
    store.listOrgSessions.mockImplementation(async () =>
      live === undefined ? [] : [{ key: orgRecordKey(accountId, org), record: live }]
    );
    store.listRetiringOrgSessions.mockImplementation(async () => durableRetiring);
    store.moveOrgSessionToRetiring.mockImplementation(async () => {
      live = undefined;
    });
    store.deleteOrgRecord.mockImplementation(async (_environment, key) => {
      harness.deleteSawLock.push(harness.locks.has(storeLock));
      durableRetiring = durableRetiring.filter(item => item.key !== key);
    });
    sessionStore.readSession.mockResolvedValue({
      account: { grantId: syntheticId(2), subject: accountId },
      keys: {} as CryptoKeyPair,
      kind: 'active',
      refreshToken: refreshTokenFor('T'),
    });
    authWire.generateDeviceKey.mockResolvedValue({} as CryptoKeyPair);
    authWire.authorize.mockResolvedValue({
      code: 'C'.repeat(43),
      code_verifier: 'verifier',
      redirect_uri: 'https://example.test/callback',
    });
    authWire.mintTokens.mockResolvedValue(
      mintedResult(newGrantId, EXTENSION_ORG_AGENT_SCOPES, 'signin', refreshTokenFor('U'))
    );
    const fetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', async () => {
      fetchStarted.resolve();
      return releaseFetch.promise;
    });

    const signingIn = signInUtsOrg(
      production,
      {} as Parameters<typeof signInUtsOrg>[1],
      accountId,
      syntheticId(2),
      org,
      new AbortController().signal,
      () => Promise.resolve(false)
    );
    await fetchStarted.promise;
    await retireUtsOrgSessions(production, accountId);
    const retiredNewGrant = live === undefined;
    releaseFetch.resolve(new Response(null, { status: 200 }));
    const status = await signingIn;

    expect(retiredNewGrant).toBe(true);
    expect(status).toStrictEqual({ kind: 'signedOut' });
  });
});

describe('cross-document revocation', () => {
  it('sends one revocation when two documents process the same retiring record', async () => {
    const org = syntheticId(15);
    const token = refreshTokenFor('V');
    const key = `${accountId}:${org}:revoking:retired-grant`;
    const retiring = { key, record: revokingRecord(org, token) };
    let durable: typeof retiring | undefined = retiring;
    store.listOrgSessions.mockImplementation(async () => (durable === undefined ? [] : [durable]));
    store.listRetiringOrgSessions.mockImplementation(async () =>
      durable === undefined ? [] : [durable]
    );
    store.deleteOrgRecord.mockImplementation(async (_environment, deletedKey) => {
      harness.deleteSawLock.push(harness.locks.has(storeLock));
      if (durable?.key === deletedKey) {
        durable = undefined;
      }
    });
    const fetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<Response>();
    let revocations = 0;
    vi.stubGlobal('fetch', async () => {
      revocations += 1;
      fetchStarted.resolve();
      return releaseFetch.promise;
    });

    const firstDocument = revokeRetiredUtsOrgSessions(production, accountId);
    await fetchStarted.promise;
    vi.resetModules();
    const secondDocument = await import('./uts-org-session');
    const secondPass = secondDocument.revokeRetiredUtsOrgSessions(production, accountId);
    let secondSettled = false;
    void secondPass.then(
      () => {
        secondSettled = true;
      },
      () => {
        secondSettled = true;
      }
    );
    for (let attempt = 0; attempt < 100 && !secondSettled; attempt += 1) {
      await Promise.resolve();
    }
    const revocationsBeforeFirstFinished = revocations;
    releaseFetch.resolve(new Response(null, { status: 200 }));
    await Promise.all([firstDocument, secondPass]);

    expect(revocationsBeforeFirstFinished).toBe(1);
    expect(revocations).toBe(1);
    expect(store.deleteOrgRecord.mock.calls).toStrictEqual([[env, key]]);
  });
});
