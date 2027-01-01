import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RuntimeAuthorizationSchema,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  admitSandboxGrant,
  mintSandboxGrantToken,
  recordSandboxAttempt,
  retireSandboxGrants,
  sandboxGrantRetryAt,
  sandboxStateAfterStop,
  sandboxStateForAttempt,
  sandboxGrantScope,
  SANDBOX_TOKEN_CACHE_LIMIT,
  UTS_SANDBOX_GRANT_KEY,
} from './uts-sandbox-grant.js';

const request = vi.hoisted(() => vi.fn());
vi.mock('./uts-local-credentials.js', async original => ({
  ...(await original<object>()),
  requestUtsLocalCredential: request,
}));

/** The reserved key and grant id of the current binding, as storage holds them. */
async function sandboxGrantPending(storage: Memory) {
  const state = await storage.get<{
    current: { sessionKey: string; grantId: string | null } | null;
  }>(UTS_SANDBOX_GRANT_KEY);
  return state?.current
    ? { sessionKey: state.current.sessionKey, grantId: state.current.grantId }
    : null;
}

const NOW = Date.parse('2026-12-03T00:00:00Z');
/** The expiry UTS persisted, in epoch seconds: half an hour, not the requested hour. */
const EXPIRES = NOW / 1000 + 1800;
const GRANT = '11111111-1111-4111-8111-111111111111';
const NEXT = '22222222-2222-4222-8222-222222222222';
const env = {
  ENVIRONMENT: 'development',
  RUNTIME_HANDLE_ISSUER: 'uts',
  SANDBOX_GRANT_ISSUER: 'uts',
} as const;

function authorization(patch: Partial<RuntimeAuthorization> = {}): RuntimeAuthorization {
  return RuntimeAuthorizationSchema.parse({
    version: 1,
    id: '33333333-3333-4333-8333-333333333333',
    resourceKind: 'cloud-agent-next',
    resourceId: 'session-1',
    userId: 'user-1',
    authorizationUserId: 'user-1',
    issuedAt: new Date(NOW).toISOString(),
    delegationExpiresAt: new Date(NOW + 3_600_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
    source: { admissionSource: 'user' },
    ...patch,
  });
}

type MintInput = Parameters<typeof mintSandboxGrantToken>[0];

type Memory = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  writes: string[];
};

function memory(): Memory {
  const map = new Map<string, unknown>();
  const writes: string[] = [];
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => {
      writes.push(key);
      map.set(key, structuredClone(value));
    },
    writes,
  };
}

function retiringBinding(index: number) {
  return {
    sessionKey: `session-1:${index}`,
    sub: 'user-1',
    org: null,
    authorizationId: authorization().id,
    allocationId: `alloc-${index}`,
    attemptId: 'attempt-1',
    grantId: GRANT,
    expiresAt: EXPIRES * 1000,
  };
}

/** Admits for the current route attempt `attempt-1`, as the session's route makes it current. */
async function admit(storage: Memory, allocationId: string, auth = authorization()) {
  await recordSandboxAttempt(storage, 'attempt-1');
  return admitSandboxGrant({
    env,
    storage,
    sessionId: 'session-1',
    authorization: auth,
    allocationId,
    attemptId: 'attempt-1',
    now: NOW,
  });
}

const mint = (storage: Memory, patch: Partial<MintInput> = {}) =>
  mintSandboxGrantToken({
    env,
    storage,
    scope: 'kilo-gateway:inference',
    authorization: authorization(),
    allocationId: 'alloc-1',
    now: NOW,
    ...patch,
  });

const token = {
  access_token: 'minted',
  token_type: 'Bearer',
  expires_in: 300,
  audience: 'kilo-gateway',
  scope: 'kilo-gateway:inference',
};

beforeEach(() => request.mockReset());

afterEach(() => {
  vi.useRealTimers();
});

describe('sandbox grant selection', () => {
  it('serves only the gateway', () => {
    expect(sandboxGrantScope(env, 'kilo-gateway')).toBe('kilo-gateway:inference');
    expect(sandboxGrantScope(env, 'kilo-api')).toBeNull();
    expect(sandboxGrantScope(env, 'session-ingest')).toBeNull();
    expect(sandboxGrantScope(env, undefined)).toBeNull();
  });

  it('serves nothing while the grant gate is off', () => {
    expect(sandboxGrantScope({ ENVIRONMENT: 'development' }, 'kilo-gateway')).toBeNull();
  });
});

describe('admitSandboxGrant', () => {
  it('binds the persisted owner, authorization, allocation and original deadline', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    expect(
      await admit(
        storage,
        'alloc-1',
        authorization({ organizationId: '44444444-4444-4444-8444-444444444444' })
      )
    ).toEqual({ sessionKey: expect.any(String) });
    expect(request).toHaveBeenCalledWith(
      env,
      '/internal/sandbox-grants',
      'uts:sandbox-grant.issue',
      {
        sub: 'user-1',
        session_id: 'session-1:0',
        authorization_id: '33333333-3333-4333-8333-333333333333',
        allocation_id: 'alloc-1',
        org: '44444444-4444-4444-8444-444444444444',
        scopes: ['kilo-gateway:inference'],
        ttl: 3600,
      },
      undefined
    );
  });

  it('keeps the recorded grant until the expiry UTS persisted, then issues again', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1');
    const stored = await storage.get<{ current: { expiresAt: number } }>(UTS_SANDBOX_GRANT_KEY);
    expect(stored?.current.expiresAt).toBe(EXPIRES * 1000);
    expect(await admit(storage, 'alloc-1')).toEqual({ sessionKey: expect.any(String) });
    expect(request).toHaveBeenCalledTimes(1);

    request.mockResolvedValueOnce({
      status: 'ok',
      body: { grant_id: NEXT, expires_at: EXPIRES + 1800 },
    });
    expect(
      await admitSandboxGrant({
        env,
        storage,
        sessionId: 'session-1',
        authorization: authorization(),
        allocationId: 'alloc-1',
        attemptId: 'attempt-1',
        now: EXPIRES * 1000,
      })
    ).toEqual({ sessionKey: expect.any(String) });
    expect(request.mock.calls[1][3]).toMatchObject({ session_id: 'session-1:1' });
  });

  it('supersedes a new allocation under a fresh key and retires the old grant', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1');
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: NEXT, expires_at: EXPIRES } });
    expect(await admit(storage, 'alloc-2')).toEqual({ sessionKey: expect.any(String) });
    expect(request.mock.calls[1][3]).toMatchObject({
      session_id: 'session-1:1',
      allocation_id: 'alloc-2',
    });
    expect(await mint(storage)).toBeNull();

    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBeNull();
    expect(request.mock.calls[2]).toEqual([
      env,
      '/internal/sandbox-grants',
      'uts:sandbox-grant.issue',
      {
        session_id: 'session-1:0',
        authorization_id: '33333333-3333-4333-8333-333333333333',
        allocation_id: 'alloc-1',
      },
      undefined,
      'DELETE',
      { signal: expect.any(AbortSignal) },
    ]);
  });

  it.each([
    ['a delegated actor', authorization({ authorizationUserId: 'user-2' })],
    ['a revoked authorization', authorization({ state: 'revoked' })],
    [
      'a deadline under a minute away',
      authorization({ delegationExpiresAt: new Date(NOW + 30_000).toISOString() }),
    ],
  ])('materializes nothing for %s', async (_, auth) => {
    expect(await admit(memory(), 'alloc-1', auth)).toBe('refused');
    expect(request).not.toHaveBeenCalled();
  });

  it('fails the launch on a named grant refusal and moves past the refused key', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({
      status: 'denied',
      error: 'access_denied',
      description: 'account_inactive',
    });
    expect(await admit(storage, 'alloc-1')).toBe('refused');
    expect(await sandboxGrantRetryAt(storage)).toBe(NOW);
    request.mockResolvedValueOnce({ status: 'unavailable' });
    expect(await admit(storage, 'alloc-1')).toBe('unavailable');
    expect(request.mock.calls[1][3]).toMatchObject({ session_id: 'session-1:1' });
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBeNull();
    expect(request.mock.calls[2][3]).toMatchObject({ session_id: 'session-1:0' });
    expect(request.mock.calls[2][5]).toBe('DELETE');
    request.mockReset();
  });

  it('keeps the reservation when access is denied without a grant reason', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'denied', error: 'access_denied', description: null });
    expect(await admit(storage, 'alloc-1')).toBe('unavailable');
    expect(await sandboxGrantPending(storage)).toEqual({
      sessionKey: 'session-1:0',
      grantId: null,
    });
  });
});

describe('admitSandboxGrant before an answer', () => {
  it('reserves the key before asking, and a lost answer re-asks under the same key', async () => {
    const storage = memory();
    request.mockImplementationOnce(async () => {
      expect(await sandboxGrantPending(storage)).toEqual({
        sessionKey: 'session-1:0',
        grantId: null,
      });
      return { status: 'unavailable', dispatched: true };
    });
    expect(await admit(storage, 'alloc-1')).toBe('unavailable');
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    expect(await admit(storage, 'alloc-1')).toEqual({ sessionKey: expect.any(String) });
    expect(request.mock.calls[1][3]).toMatchObject({ session_id: 'session-1:0' });
  });

  it('keeps the reservation when UTS refuses the caller rather than the grant', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'denied', error: 'insufficient_scope' });
    expect(await admit(storage, 'alloc-1')).toBe('unavailable');
    expect(await sandboxGrantPending(storage)).toEqual({
      sessionKey: 'session-1:0',
      grantId: null,
    });
  });
});

describe('the current attempt and a stop', () => {
  it('derives a grant-state update only when the stored attempt changes', async () => {
    const storage = memory();
    expect(await sandboxStateForAttempt(storage, null)).toBeNull();
    const set = await sandboxStateForAttempt(storage, 'attempt-1');
    expect(set).toMatchObject({
      key: UTS_SANDBOX_GRANT_KEY,
      value: { attempt: 'attempt-1' },
    });
    await storage.put(set!.key, set!.value);
    expect(await sandboxStateForAttempt(storage, 'attempt-1')).toBeNull();
    const clear = await sandboxStateForAttempt(storage, null);
    expect(clear).toMatchObject({
      key: UTS_SANDBOX_GRANT_KEY,
      value: { attempt: null },
    });
    await storage.put(clear!.key, clear!.value);
    storage.writes.length = 0;
    await recordSandboxAttempt(storage, 'attempt-1');
    await recordSandboxAttempt(storage, 'attempt-1');
    expect(storage.writes).toEqual([UTS_SANDBOX_GRANT_KEY]);
  });

  it('admits only the current attempt', async () => {
    const storage = memory();
    await recordSandboxAttempt(storage, 'attempt-2');
    expect(
      await admitSandboxGrant({
        env,
        storage,
        sessionId: 'session-1',
        authorization: authorization(),
        allocationId: 'alloc-1',
        attemptId: 'attempt-1',
        now: NOW,
      })
    ).toBe('unavailable');
    expect(request).not.toHaveBeenCalled();
  });

  it('retires only the stopped attempt and its grant', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1');
    expect(await sandboxStateAfterStop(storage, 'attempt-0', NOW)).toBeNull();
    const named = await sandboxStateAfterStop(storage, 'attempt-1', NOW);
    const unnamed = await sandboxStateAfterStop(storage, undefined, NOW);
    // An unnamed stop fails closed onto the current attempt.
    expect(unnamed).toEqual(named);
    const after = named;
    expect(after?.value).toMatchObject({
      attempt: null,
      current: null,
      retiring: [{ attemptId: 'attempt-1', grantId: GRANT }],
      retryAt: NOW,
    });
  });
});

describe('a lost issue answer', () => {
  it('retires the reserved key without issuing again', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'unavailable', dispatched: true });
    await admit(storage, 'alloc-1');
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1].slice(1)).toEqual([
      '/internal/sandbox-grants',
      'uts:sandbox-grant.issue',
      {
        session_id: 'session-1:0',
        authorization_id: '33333333-3333-4333-8333-333333333333',
        allocation_id: 'alloc-1',
      },
      undefined,
      'DELETE',
      { signal: expect.any(AbortSignal) },
    ]);
  });

  it('keeps retrying an end while UTS is unreachable, however late', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1');
    request.mockResolvedValue({ status: 'unavailable', dispatched: true });
    const late = NOW + 7 * 86_400_000;
    expect(await retireSandboxGrants({ env, storage, all: true, now: late })).toBe(late + 60_000);
    request.mockReset();
  });
});

describe('mintSandboxGrantToken', () => {
  async function admitted() {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1');
    return storage;
  }

  it('mints the exact destination scope from the live grant', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    expect(request.mock.calls[1].slice(1, 4)).toEqual([
      '/internal/sandbox-tokens',
      'uts:sandbox-token.mint',
      { grant_id: GRANT, scope: 'kilo-gateway:inference' },
    ]);
  });

  it.each([
    ['another allocation', { allocationId: 'alloc-2' }],
    ['no allocation', { allocationId: null }],
    [
      'another authorization',
      { authorization: authorization({ id: '55555555-5555-4555-8555-555555555555' }) },
    ],
    ['a revoked authorization', { authorization: authorization({ state: 'revoked' }) }],
    ['no authorization', { authorization: null }],
    ['a grant past the expiry UTS persisted', { now: EXPIRES * 1000 }],
  ])('denies %s without asking UTS', async (_, patch) => {
    const storage = await admitted();
    expect(await mint(storage, patch)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('denies an ended grant and a mismatched answer, and throws when UTS is unavailable', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'denied', error: 'access_denied' });
    expect(await mint(storage)).toBeNull();
    request.mockResolvedValueOnce({
      status: 'ok',
      body: { ...token, scope: 'kilo-api:profile.read' },
    });
    expect(await mint(storage)).toBeNull();
    request.mockResolvedValueOnce({ status: 'unavailable' });
    await expect(mint(storage)).rejects.toThrow('unavailable');
  });

  it('denies after the grant is retired', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBeNull();
    expect(await mint(storage)).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reuses a cached token for the same grant, scope and environment', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    expect(await mint(storage)).toBe('minted');
    expect(await mint(storage, { now: NOW + 1_000 })).toBe('minted');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('scopes cached tokens per storage and environment', async () => {
    const storage = await admitted();
    const other = memory();
    await other.put(UTS_SANDBOX_GRANT_KEY, await storage.get<unknown>(UTS_SANDBOX_GRANT_KEY));
    request.mockResolvedValue({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    expect(await mint(storage)).toBe('minted');
    expect(await mint(storage, { env: { ...env, ENVIRONMENT: 'staging' } })).toBe('minted');
    expect(await mint(other)).toBe('minted');
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('bounds cached tokens per storage with oldest-entry eviction', async () => {
    const storage = await admitted();
    const base = (await storage.get<{ current: Record<string, unknown> }>(UTS_SANDBOX_GRANT_KEY))!;
    const grantIdFor = (index: number) =>
      `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    const setGrant = (index: number) =>
      storage.put(UTS_SANDBOX_GRANT_KEY, {
        ...base,
        current: { ...base.current, grantId: grantIdFor(index) },
      });
    request.mockResolvedValue({ status: 'ok', body: token });
    for (let index = 0; index <= SANDBOX_TOKEN_CACHE_LIMIT; index++) {
      await setGrant(index);
      expect(await mint(storage)).toBe('minted');
    }
    const callsAfterFill = 1 + SANDBOX_TOKEN_CACHE_LIMIT + 1;
    expect(request).toHaveBeenCalledTimes(callsAfterFill);
    await setGrant(SANDBOX_TOKEN_CACHE_LIMIT);
    expect(await mint(storage)).toBe('minted');
    expect(request).toHaveBeenCalledTimes(callsAfterFill);
    await setGrant(0);
    expect(await mint(storage)).toBe('minted');
    expect(request).toHaveBeenCalledTimes(callsAfterFill + 1);
  });

  it('prunes expired cached tokens on insert instead of evicting live ones', async () => {
    const storage = await admitted();
    const base = (await storage.get<{ current: Record<string, unknown> }>(UTS_SANDBOX_GRANT_KEY))!;
    const grantIdFor = (index: number) =>
      `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    const setGrant = (index: number, patch: Record<string, unknown> = {}) =>
      storage.put(UTS_SANDBOX_GRANT_KEY, {
        ...base,
        current: { ...base.current, grantId: grantIdFor(index), ...patch },
      });
    request.mockResolvedValue({ status: 'ok', body: token });
    for (let index = 0; index < SANDBOX_TOKEN_CACHE_LIMIT - 1; index++) {
      await setGrant(index);
      expect(await mint(storage)).toBe('minted');
    }
    await setGrant(SANDBOX_TOKEN_CACHE_LIMIT - 1, { expiresAt: NOW + 5_000 });
    expect(await mint(storage)).toBe('minted');
    const callsAfterFill = 1 + SANDBOX_TOKEN_CACHE_LIMIT;
    expect(request).toHaveBeenCalledTimes(callsAfterFill);
    const later = NOW + 10_000;
    await setGrant(SANDBOX_TOKEN_CACHE_LIMIT);
    expect(await mint(storage, { now: later })).toBe('minted');
    expect(request).toHaveBeenCalledTimes(callsAfterFill + 1);
    await setGrant(0);
    expect(await mint(storage, { now: later })).toBe('minted');
    expect(request).toHaveBeenCalledTimes(callsAfterFill + 1);
  });

  it('refreshes after the token renewal buffer', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    expect(await mint(storage, { now: NOW + 269_999 })).toBe('minted');
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage, { now: NOW + 270_000 })).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('does not cache a token whose lifetime ends inside the renewal buffer', async () => {
    const storage = await admitted();
    request.mockResolvedValue({ status: 'ok', body: { ...token, expires_in: 30 } });
    expect(await mint(storage)).toBe('minted');
    expect(await mint(storage)).toBe('minted');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('caps the cached token at the persisted grant expiry', async () => {
    const storage = await admitted();
    const state = (await storage.get<{ current: Record<string, unknown> }>(UTS_SANDBOX_GRANT_KEY))!;
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      ...state,
      current: { ...state.current, expiresAt: NOW + 60_000 },
    });
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      ...state,
      current: { ...state.current, expiresAt: NOW + 1_000_000 },
    });
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage, { now: NOW + 60_000 })).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('caps the cached token at the delegation deadline', async () => {
    const storage = await admitted();
    const shortDelegation = authorization({
      delegationExpiresAt: new Date(NOW + 120_000).toISOString(),
    });
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage, { authorization: shortDelegation })).toBe('minted');
    expect(await mint(storage, { authorization: shortDelegation, now: NOW + 100_000 })).toBe(
      'minted'
    );
    const extendedDelegation = authorization({
      delegationExpiresAt: new Date(NOW + 3_600_000).toISOString(),
    });
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage, { authorization: extendedDelegation, now: NOW + 120_000 })).toBe(
      'fresh'
    );
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('invalidates cached tokens on a stop that closes another attempt', async () => {
    const storage = await admitted();
    await recordSandboxAttempt(storage, 'attempt-0');
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    const stop = await sandboxStateAfterStop(storage, undefined, NOW, 'attempt-1');
    expect(stop).not.toBeNull();
    await storage.put(stop!.key, stop!.value);
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage)).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('invalidates cached tokens on mint denial and invalid responses', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    request.mockResolvedValueOnce({ status: 'denied', error: 'access_denied' });
    expect(await mint(storage, { scope: 'kilo-api:profile.read' })).toBeNull();
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    request.mockResolvedValueOnce({
      status: 'ok',
      body: { ...token, scope: 'kilo-api:profile.write' },
    });
    expect(await mint(storage, { scope: 'kilo-api:profile.read' })).toBeNull();
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('does not cache a mint that completes after full retirement invalidated it', async () => {
    const storage = await admitted();
    const saved = await storage.get<unknown>(UTS_SANDBOX_GRANT_KEY);
    let release!: (value: unknown) => void;
    request.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        })
    );
    const minting = mint(storage);
    await Promise.resolve();
    await Promise.resolve();
    expect(release).toBeTypeOf('function');
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBeNull();
    release({ status: 'ok', body: { ...token, access_token: 'late' } });
    expect(await minting).toBe('late');
    await storage.put(UTS_SANDBOX_GRANT_KEY, saved);
    request.mockReset();
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage)).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached tokens on grant supersede and refusal', async () => {
    const storage = await admitted();
    const saved = await storage.get<unknown>(UTS_SANDBOX_GRANT_KEY);
    request.mockResolvedValueOnce({ status: 'ok', body: token });
    expect(await mint(storage)).toBe('minted');
    request.mockResolvedValueOnce({
      status: 'denied',
      error: 'access_denied',
      description: 'account_inactive',
    });
    expect(await admit(storage, 'alloc-2')).toBe('refused');
    await storage.put(UTS_SANDBOX_GRANT_KEY, saved);
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage)).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(4);
  });
});

describe('retireSandboxGrants', () => {
  it('keeps an unconfirmed end for retry and ends it once', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1');
    request.mockResolvedValueOnce({ status: 'unavailable' });
    expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBe(NOW + 60_000);
    expect(await sandboxGrantRetryAt(storage)).toBe(NOW + 60_000);
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: true, now: NOW + 60_000 })).toBeNull();
    expect(await retireSandboxGrants({ env, storage, all: true, now: NOW + 60_000 })).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('keeps an end queued on every refusal and drops it only on 204', async () => {
    const storage = memory();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1');
    const delays = [60_000, 120_000, 240_000, 480_000];
    for (const [index, refusal] of [
      { error: 'insufficient_scope', description: null },
      { error: null, description: null },
      { error: 'access_denied', description: null },
      { error: 'access_denied', description: 'session_conflict' },
    ].entries()) {
      request.mockResolvedValueOnce({ status: 'denied', ...refusal });
      expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBe(
        NOW + delays[index]
      );
    }
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBeNull();
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [],
      retryAt: null,
      retryFailures: 0,
    });
  });

  it('keeps an earlier refused end when a later end is confirmed in the same pass', async () => {
    const storage = memory();
    const bindings = [0, 1].map(retiringBinding);
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 2,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    request.mockReset();
    request
      .mockResolvedValueOnce({
        status: 'denied',
        error: 'access_denied',
        description: 'session_conflict',
      })
      .mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(NOW + 60_000);
    expect(request).toHaveBeenCalledTimes(2);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[0]],
      retryAt: NOW + 60_000,
      retryFailures: 0,
    });
    request.mockReset();
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW + 60_000 })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [],
      retryAt: null,
      retryFailures: 0,
    });
  });

  it('keeps an earlier refused end in the checkpoint before a mid-loop crash', async () => {
    const storage = memory();
    const bindings = [0, 1, 2].map(retiringBinding);
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 3,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    request.mockReset();
    request
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null })
      .mockResolvedValueOnce({ status: 'ok', body: null })
      .mockRejectedValueOnce(new Error('simulated Durable Object crash'));
    await expect(retireSandboxGrants({ env, storage, all: false, now: NOW })).rejects.toThrow(
      'simulated Durable Object crash'
    );
    expect(request).toHaveBeenCalledTimes(3);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[0], bindings[2]],
      retryAt: NOW + 60_000,
      retryFailures: 0,
    });
    request.mockReset();
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW + 60_000 })).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [],
      retryAt: null,
      retryFailures: 0,
    });
  });

  it('bounds fractional Retry-After delays to an integer retry time', async () => {
    const storage = memory();
    const bindings = [retiringBinding(0)];
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 1,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    request.mockReset();
    request.mockResolvedValueOnce({
      status: 'unavailable',
      dispatched: true,
      retryAfterMs: 90_000.25,
    });
    const retryAt = await retireSandboxGrants({ env, storage, all: false, now: NOW });
    expect(retryAt).toBe(NOW + 90_001);
    expect(Number.isInteger(retryAt)).toBe(true);
    await expect(sandboxGrantRetryAt(storage)).resolves.toBe(NOW + 90_001);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: bindings,
      retryAt: NOW + 90_001,
      retryFailures: 1,
    });
  });

  it('bounds total retirement work and preserves unattempted and unconfirmed ends', async () => {
    vi.useFakeTimers();
    const storage = memory();
    const bindings = [0, 1, 2, 3, 4, 5].map(index => ({
      sessionKey: `session-1:${index}`,
      sub: 'user-1',
      org: null,
      authorizationId: authorization().id,
      allocationId: `alloc-${index}`,
      attemptId: 'attempt-1',
      grantId: GRANT,
      expiresAt: EXPIRES * 1000,
    }));
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 3,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    let calls = 0;
    request.mockImplementation((...args) => {
      calls++;
      const options = args[6] as { signal?: AbortSignal } | undefined;
      if (calls === 1) {
        return new Promise(resolve =>
          setTimeout(() => resolve({ status: 'ok', body: null }), 3_000)
        );
      }
      const signal = options?.signal;
      if (signal === undefined) return Promise.resolve({ status: 'unavailable' });
      return new Promise(resolve => {
        if (signal.aborted) {
          resolve({ status: 'unavailable' });
          return;
        }
        signal.addEventListener('abort', () => resolve({ status: 'unavailable' }), { once: true });
      });
    });
    const retiring = retireSandboxGrants({ env, storage, all: false, now: NOW });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(4);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toBe(4);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await retiring).toBe(NOW + 60_000);
    expect(request).toHaveBeenCalledTimes(4);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: bindings.slice(1),
      retryAt: NOW + 60_000,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does nothing without a grant', async () => {
    expect(await retireSandboxGrants({ env: {}, storage: memory(), all: true })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('reads a persisted grant state written before retryFailures existed', async () => {
    const storage = memory();
    const bindings = [retiringBinding(0)];
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 1,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    request.mockResolvedValueOnce({ status: 'unavailable', dispatched: true });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(NOW + 60_000);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: bindings,
      retryAt: NOW + 60_000,
      retryFailures: 1,
    });
  });

  const outages: [string, { status: 'unavailable'; dispatched: true; retryAfterMs?: number }][] = [
    ['a 429 outage', { status: 'unavailable', dispatched: true, retryAfterMs: 90_000 }],
    ['a 502 outage', { status: 'unavailable', dispatched: true, retryAfterMs: 5_000 }],
    ['a timed-out request', { status: 'unavailable', dispatched: true }],
  ];
  it.each(outages)(
    'breaks the retirement pass on %s and keeps every binding',
    async (_, failure) => {
      const storage = memory();
      const bindings = [0, 1, 2].map(retiringBinding);
      await storage.put(UTS_SANDBOX_GRANT_KEY, {
        generation: 3,
        attempt: 'attempt-1',
        current: null,
        retiring: bindings,
        retryAt: NOW,
      });
      request.mockReset();
      request.mockResolvedValue(failure);
      const expectedDelay = Math.max(60_000, failure.retryAfterMs ?? 0);
      expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(
        NOW + expectedDelay
      );
      expect(request).toHaveBeenCalledTimes(3);
      await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
        retiring: bindings,
        retryAt: NOW + expectedDelay,
        retryFailures: 1,
      });
    }
  );

  it('treats Retry-After as a bounded floor over the scheduled retry', async () => {
    const storage = memory();
    const bindings = [retiringBinding(0)];
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 1,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    request.mockReset();
    request.mockResolvedValueOnce({
      status: 'unavailable',
      dispatched: true,
      retryAfterMs: 90_000,
    });
    const firstRetryAt = NOW + 90_000;
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(firstRetryAt);
    request.mockResolvedValueOnce({
      status: 'unavailable',
      dispatched: true,
      retryAfterMs: 24 * 60 * 60_000,
    });
    expect(await retireSandboxGrants({ env, storage, all: false, now: firstRetryAt })).toBe(
      firstRetryAt + 3_600_000
    );
  });

  it('backs off exponentially without progress, then resets and clears on progress', async () => {
    const storage = memory();
    const bindings = [0, 1, 2].map(retiringBinding);
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 3,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    request.mockReset();
    request.mockResolvedValue({ status: 'unavailable', dispatched: true });
    let at = NOW;
    let passes = 0;
    for (const delay of [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000]) {
      passes += 1;
      expect(await retireSandboxGrants({ env, storage, all: false, now: at })).toBe(at + delay);
      at += delay;
      expect(request).toHaveBeenCalledTimes(passes * 3);
      expect(await sandboxGrantRetryAt(storage)).toBe(at);
    }
    request.mockReset();
    request
      .mockResolvedValueOnce({ status: 'ok', body: null })
      .mockResolvedValue({ status: 'unavailable', dispatched: true });
    expect(await retireSandboxGrants({ env, storage, all: false, now: at })).toBe(at + 60_000);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[1], bindings[2]],
      retryAt: at + 60_000,
      retryFailures: 0,
    });
    request.mockReset();
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: at + 60_000 })).toBeNull();
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [],
      retryAt: null,
      retryFailures: 0,
    });
  });

  it('persists confirmed ends in a batch checkpoint before rethrowing a rejection', async () => {
    const storage = memory();
    const bindings = [0, 1, 2].map(retiringBinding);
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 3,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    storage.writes.length = 0;
    request.mockReset();
    request
      .mockResolvedValueOnce({ status: 'ok', body: null })
      .mockRejectedValueOnce(new Error('simulated Durable Object crash'))
      .mockResolvedValueOnce({ status: 'ok', body: null });
    await expect(retireSandboxGrants({ env, storage, all: false, now: NOW })).rejects.toThrow(
      'simulated Durable Object crash'
    );
    expect(request).toHaveBeenCalledTimes(3);
    expect(storage.writes).toHaveLength(1);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[1]],
      retryAt: NOW + 60_000,
      retryFailures: 0,
    });
    request.mockClear();
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW + 60_000 })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map(call => call[3])).toEqual([
      {
        session_id: 'session-1:1',
        authorization_id: authorization().id,
        allocation_id: 'alloc-1',
      },
    ]);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [],
      retryAt: null,
      retryFailures: 0,
    });
  });

  it('drains retiring grants in bounded concurrent batches with batched checkpoints', async () => {
    const storage = memory();
    const bindings = Array.from({ length: 10 }, (_, index) => retiringBinding(index));
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 10,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    storage.writes.length = 0;
    request.mockReset();
    let inFlight = 0;
    let maxInFlight = 0;
    request.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return { status: 'ok', body: null };
    });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBeNull();
    expect(request).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBe(4);
    expect(storage.writes).toEqual([
      UTS_SANDBOX_GRANT_KEY,
      UTS_SANDBOX_GRANT_KEY,
      UTS_SANDBOX_GRANT_KEY,
    ]);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [],
      retryAt: null,
      retryFailures: 0,
    });
  });

  it('stops before later batches on unavailable and preserves unconfirmed order', async () => {
    const storage = memory();
    const bindings = Array.from({ length: 6 }, (_, index) => retiringBinding(index));
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 6,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    storage.writes.length = 0;
    request.mockReset();
    let call = 0;
    request.mockImplementation(async () => {
      call += 1;
      if (call === 1) return { status: 'ok', body: null };
      if (call === 2) {
        return { status: 'unavailable', dispatched: true, retryAfterMs: 90_000 };
      }
      if (call === 3) return { status: 'denied', error: null, description: null };
      return { status: 'ok', body: null };
    });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(NOW + 90_000);
    expect(request).toHaveBeenCalledTimes(4);
    expect(storage.writes).toHaveLength(1);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[1], bindings[2], bindings[4], bindings[5]],
      retryAt: NOW + 90_000,
      retryFailures: 0,
    });
  });
});

describe('persisted sandbox grant binding ids', () => {
  it('preserves state whose binding uses 256-code-point non-BMP identifiers', async () => {
    const storage = memory();
    const astralId = '😀'.repeat(256);
    const astralSessionKey = '😀'.repeat(254) + ':0';
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 1,
      attempt: 'attempt-1',
      current: {
        sessionKey: astralSessionKey,
        sub: 'user-1',
        org: null,
        authorizationId: astralId,
        allocationId: astralId,
        attemptId: 'attempt-1',
        grantId: null,
        expiresAt: null,
      },
      retiring: [],
      retryAt: NOW + 60_000,
    });
    expect(await sandboxGrantRetryAt(storage)).toBe(NOW + 60_000);
  });
});
