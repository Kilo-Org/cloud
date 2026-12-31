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
  lockAttempts: new Map<string, number>(),
  lockCounts: new Map<string, number>(),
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
  harness.lockAttempts.set(name, (harness.lockAttempts.get(name) ?? 0) + 1);
  const callback = typeof input === 'function' ? input : work;
  if (callback === undefined) {
    throw new Error('Expected a lock function');
  }
  const mode: LockMode = typeof input === 'function' ? 'exclusive' : (input.mode ?? 'exclusive');
  const signal =
    typeof input === 'function'
      ? new AbortController().signal
      : (input.signal ?? new AbortController().signal);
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
  harness.lockAttempts.clear();
  harness.lockCounts.clear();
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

  it('serves repeated cached tokens without store locks or reads', async () => {
    const grant = syntheticId(20);
    const org = syntheticId(21);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('W'), grant));
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
      mintedResult(grant, options.scopes, 'fast')
    );

    const first = await utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    expect(first).toBe('fast-0');
    store.readOrgSession.mockClear();
    authWire.mintTokens.mockClear();
    harness.lockAttempts.clear();

    const tokens = await Promise.all(
      Array.from({ length: 5 }, () =>
        utsOrgAccessToken(
          production,
          accountId,
          org,
          scopeA,
          expected,
          new AbortController().signal
        )
      )
    );

    expect(tokens).toStrictEqual(Array.from({ length: 5 }, () => 'fast-0'));
    expect(store.readOrgSession).not.toHaveBeenCalled();
    expect(harness.lockAttempts.get(storeLock) ?? 0).toBe(0);
    expect(authWire.mintTokens).not.toHaveBeenCalled();
  });

  it('revalidates the stored grant under the store lock when the verified cache expires', async () => {
    const base = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      const grant = syntheticId(22);
      const org = syntheticId(23);
      const expected = { grantId: grant, subject: accountId };
      store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('X'), grant));
      authWire.mintTokens.mockImplementation(async (_target, _keys, options) =>
        mintedResult(grant, options.scopes, 'ttl')
      );

      await expect(
        utsOrgAccessToken(
          production,
          accountId,
          org,
          scopeA,
          expected,
          new AbortController().signal
        )
      ).resolves.toBe('ttl-0');
      store.readOrgSession.mockClear();
      authWire.mintTokens.mockClear();
      harness.lockAttempts.clear();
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
      ).resolves.toBe('ttl-0');
      // eslint-disable-next-line vitest/prefer-called-once -- the installed linter also requires CalledTimes
      expect(store.readOrgSession).toHaveBeenCalledTimes(1);
      expect(harness.lockAttempts.get(storeLock) ?? 0).toBeGreaterThan(0);
      expect(authWire.mintTokens).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('drops cached tokens and verified grants when the document visibility changes', async () => {
    const visibility = new EventTarget();
    vi.stubGlobal('document', visibility);
    try {
      const grant = syntheticId(24);
      const org = syntheticId(25);
      const expected = { grantId: grant, subject: accountId };
      store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('Y'), grant));
      let calls = 0;
      authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
        calls += 1;
        return mintedResult(grant, options.scopes, `vis${String(calls)}`);
      });

      await expect(
        utsOrgAccessToken(
          production,
          accountId,
          org,
          scopeA,
          expected,
          new AbortController().signal
        )
      ).resolves.toBe('vis1-0');
      await expect(
        utsOrgAccessToken(
          production,
          accountId,
          org,
          scopeA,
          expected,
          new AbortController().signal
        )
      ).resolves.toBe('vis1-0');
      store.readOrgSession.mockClear();
      harness.lockAttempts.clear();
      visibility.dispatchEvent(new Event('visibilitychange'));

      await expect(
        utsOrgAccessToken(
          production,
          accountId,
          org,
          scopeA,
          expected,
          new AbortController().signal
        )
      ).resolves.toBe('vis2-0');
      expect(store.readOrgSession).toHaveBeenCalledWith(env, accountId, org);
      expect(harness.lockAttempts.get(storeLock) ?? 0).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps an in-flight token mint when the document visibility changes', async () => {
    const visibility = new EventTarget();
    vi.stubGlobal('document', visibility);
    try {
      const grant = syntheticId(1);
      const org = syntheticId(41);
      const expected = { grantId: grant, subject: accountId };
      store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('V'), grant));
      const releaseMint = Promise.withResolvers<MintedTokens>();
      const mintStarted = Promise.withResolvers<void>();
      authWire.mintTokens.mockImplementation(async () => {
        harness.mintSawLock.push(harness.locks.has(storeLock));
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
      visibility.dispatchEvent(new Event('visibilitychange'));
      releaseMint.resolve(mintedResult(grant, [scopeA], 'visible'));

      await expect(pending).resolves.toBe('visible-0');
      expect(harness.mintSawLock).toStrictEqual([false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps an in-flight session check when the document visibility changes', async () => {
    const visibility = new EventTarget();
    vi.stubGlobal('document', visibility);
    try {
      const grant = syntheticId(1);
      const org = syntheticId(42);
      store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('W'), grant));
      const releaseMint = Promise.withResolvers<MintedTokens>();
      const mintStarted = Promise.withResolvers<void>();
      authWire.mintTokens.mockImplementation(async () => {
        mintStarted.resolve();
        return releaseMint.promise;
      });

      const pending = checkUtsOrgSession(production, accountId, org, new AbortController().signal);
      await mintStarted.promise;
      visibility.dispatchEvent(new Event('visibilitychange'));
      releaseMint.resolve(mintedResult(grant, EXTENSION_ORG_AGENT_SCOPES, 'checked'));

      const status = await pending;
      expect(status).toMatchObject({
        grantId: grant,
        kind: 'signedIn',
        organizationId: org,
        subject: accountId,
      });
      expect(status.kind === 'signedIn' && Number.isFinite(status.recheckAt)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('drops cached tokens and verified grants on a cross-document change notification', async () => {
    const grant = syntheticId(26);
    const org = syntheticId(27);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('Z'), grant));
    let calls = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      calls += 1;
      return mintedResult(grant, options.scopes, `doc${String(calls)}`);
    });

    await expect(
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal)
    ).resolves.toBe('doc1-0');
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
    store.readOrgSession.mockClear();

    await expect(
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal)
    ).resolves.toBe('doc2-0');
    expect(store.readOrgSession).toHaveBeenCalledWith(env, accountId, org);
  });

  it('coalesces concurrent misses into one deduplicated mint', async () => {
    const grant = syntheticId(28);
    const org = syntheticId(29);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('A'), grant));
    const requested: ExtensionUtsScope[][] = [];
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      requested.push([...options.scopes]);
      return mintedResult(grant, options.scopes, 'coalesced');
    });

    const [first, second, third] = await Promise.all([
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal),
      utsOrgAccessToken(production, accountId, org, scopeB, expected, new AbortController().signal),
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal),
    ]);

    expect(first).toBe(third);
    expect(second).not.toBe(first);
    expect(requested).toStrictEqual([[scopeA, scopeB]]);
    expect(store.readOrgSession).toHaveBeenCalledTimes(2);
  });

  it('awaits an in-flight mint for a late caller requesting the same scope', async () => {
    const grant = syntheticId(30);
    const org = syntheticId(31);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('B'), grant));
    const release = Promise.withResolvers<MintedTokens>();
    const started = Promise.withResolvers<void>();
    const requested: ExtensionUtsScope[][] = [];
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      requested.push([...options.scopes]);
      started.resolve();
      return release.promise;
    });

    const firstPromise = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    await started.promise;
    const secondPromise = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      expected,
      new AbortController().signal
    );
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((harness.lockAttempts.get(storeLock) ?? 0) >= 2) {
        break;
      }
      await Promise.resolve();
    }
    expect(requested).toStrictEqual([[scopeA]]);
    release.resolve(mintedResult(grant, [scopeA], 'joined'));
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first).toBe('joined-0');
    expect(second).toBe('joined-0');
    expect(requested).toHaveLength(1);
  });

  it('splits more than eight missing scopes into bounded mint requests', async () => {
    const grant = syntheticId(32);
    const org = syntheticId(33);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('C'), grant));
    const requested: ExtensionUtsScope[][] = [];
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      requested.push([...options.scopes]);
      return mintedResult(grant, options.scopes, `chunk${String(requested.length)}`);
    });

    const tokens = await Promise.all(
      EXTENSION_UTS_SCOPE_LIST.map(scope =>
        utsOrgAccessToken(production, accountId, org, scope, expected, new AbortController().signal)
      )
    );

    expect(tokens).toHaveLength(EXTENSION_UTS_SCOPE_LIST.length);
    expect(EXTENSION_UTS_SCOPE_LIST.length).toBeGreaterThan(8);
    expect(requested.map(scopes => scopes.length)).toStrictEqual([
      8,
      EXTENSION_UTS_SCOPE_LIST.length - 8,
    ]);
    expect(requested.flat().toSorted()).toStrictEqual([...EXTENSION_UTS_SCOPE_LIST].toSorted());
  });

  it('rejects an aborted caller without aborting or minting for its sibling', async () => {
    const grant = syntheticId(34);
    const org = syntheticId(35);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('D'), grant));
    const requested: ExtensionUtsScope[][] = [];
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      requested.push([...options.scopes]);
      return mintedResult(grant, options.scopes, 'sibling');
    });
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
    expect(requested).toStrictEqual([[scopeB]]);
  });

  it('never merges concurrent requests for different expected grants', async () => {
    const grant = syntheticId(36);
    const staleGrant = syntheticId(37);
    const org = syntheticId(38);
    const activeExpected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('E'), grant));
    const requested: ExtensionUtsScope[][] = [];
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      requested.push([...options.scopes]);
      return mintedResult(grant, options.scopes, 'isolated');
    });

    const active = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeA,
      activeExpected,
      new AbortController().signal
    );
    const stale = utsOrgAccessToken(
      production,
      accountId,
      org,
      scopeB,
      { grantId: staleGrant, subject: accountId },
      new AbortController().signal
    );

    await expect(stale).rejects.toMatchObject({ reason: 'expired' });
    await expect(active).resolves.toBe('isolated-0');
    expect(requested).toStrictEqual([[scopeA]]);
  });

  it('releases a failed batch so a later caller can mint again', async () => {
    const grant = syntheticId(39);
    const org = syntheticId(40);
    const expected = { grantId: grant, subject: accountId };
    store.readOrgSession.mockResolvedValue(activeRecord(org, refreshTokenFor('F'), grant));
    let calls = 0;
    authWire.mintTokens.mockImplementation(async (_target, _keys, options) => {
      calls += 1;
      if (calls === 1) {
        throw new UtsAuthError('issuer');
      }
      return mintedResult(grant, options.scopes, 'retry');
    });

    const failed = await Promise.allSettled([
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal),
      utsOrgAccessToken(production, accountId, org, scopeB, expected, new AbortController().signal),
    ]);

    expect(failed).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
    await expect(
      utsOrgAccessToken(production, accountId, org, scopeA, expected, new AbortController().signal)
    ).resolves.toBe('retry-0');
    expect(calls).toBe(2);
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
