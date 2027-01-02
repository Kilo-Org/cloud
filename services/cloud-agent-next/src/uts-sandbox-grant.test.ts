import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RuntimeAuthorizationSchema,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  admitSandboxGrant,
  mintSandboxGrantToken,
  retireSandboxGrants,
  sandboxGrantRetryAt,
  sandboxStateAfterStop,
  sandboxStateForAttempt,
  sandboxGrantScope,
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
  const update = await sandboxStateForAttempt(storage, 'attempt-1');
  if (update !== null) await storage.put(update.key, update.value);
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

beforeEach(() => {
  request.mockReset();
});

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
    const first = await sandboxStateForAttempt(storage, 'attempt-1');
    expect(first).not.toBeNull();
    if (first !== null) await storage.put(first.key, first.value);
    const second = await sandboxStateForAttempt(storage, 'attempt-1');
    expect(second).toBeNull();
    if (second !== null) await storage.put(second.key, second.value);
    expect(storage.writes).toEqual([UTS_SANDBOX_GRANT_KEY]);
  });

  it('admits only the current attempt', async () => {
    const storage = memory();
    const update = await sandboxStateForAttempt(storage, 'attempt-2');
    if (update !== null) await storage.put(update.key, update.value);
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

  it('reuses a minted token until the renewal point before its lifetime ends', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'first' } });
    expect(await mint(storage)).toBe('first');
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'second' } });
    expect(await mint(storage, { now: NOW + 239_999 })).toBe('first');
    expect(request).toHaveBeenCalledTimes(2);
    expect(await mint(storage, { now: NOW + 240_000 })).toBe('second');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('caps cached tokens at the grant and delegation expiry minus renewal lead', async () => {
    const grantStorage = memory();
    request.mockResolvedValueOnce({
      status: 'ok',
      body: { grant_id: GRANT, expires_at: NOW / 1000 + 120 },
    });
    await admit(grantStorage, 'alloc-1');
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'grant' } });
    expect(await mint(grantStorage)).toBe('grant');
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'grant-next' } });
    expect(await mint(grantStorage, { now: NOW + 59_999 })).toBe('grant');
    expect(request).toHaveBeenCalledTimes(2);
    expect(await mint(grantStorage, { now: NOW + 60_000 })).toBe('grant-next');
    expect(request).toHaveBeenCalledTimes(3);

    request.mockReset();
    const delegationStorage = await admitted();
    const auth = authorization({
      delegationExpiresAt: new Date(NOW + 120_000).toISOString(),
    });
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'delegated' } });
    expect(await mint(delegationStorage, { authorization: auth })).toBe('delegated');
    request.mockResolvedValueOnce({
      status: 'ok',
      body: { ...token, access_token: 'delegated-next' },
    });
    expect(await mint(delegationStorage, { authorization: auth, now: NOW + 59_999 })).toBe(
      'delegated'
    );
    expect(await mint(delegationStorage, { authorization: auth, now: NOW + 60_000 })).toBe(
      'delegated-next'
    );
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('bounds entries per storage and evicts the oldest entry', async () => {
    const storage = await admitted();
    request.mockReset();
    request.mockImplementation((_env, _path, _scope, body) => {
      const scope = (body as { scope: string }).scope;
      return Promise.resolve({
        status: 'ok',
        body: { ...token, scope, access_token: `token:${scope}` },
      });
    });
    for (let index = 0; index < 17; index++) {
      const scope = `kilo-gateway:scope-${index}`;
      expect(await mint(storage, { scope })).toBe(`token:${scope}`);
    }
    expect(request).toHaveBeenCalledTimes(17);
    expect(await mint(storage, { scope: 'kilo-gateway:scope-16' })).toBe(
      'token:kilo-gateway:scope-16'
    );
    expect(request).toHaveBeenCalledTimes(17);
    expect(await mint(storage, { scope: 'kilo-gateway:scope-0' })).toBe(
      'token:kilo-gateway:scope-0'
    );
    expect(request).toHaveBeenCalledTimes(18);
  });

  it('invalidates cached tokens on denial and on a mismatched mint answer', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'cached' } });
    expect(await mint(storage)).toBe('cached');
    request.mockResolvedValueOnce({ status: 'denied', error: 'access_denied' });
    expect(await mint(storage, { scope: 'kilo-gateway:scope-b' })).toBeNull();
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage)).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(4);

    request.mockResolvedValueOnce({
      status: 'ok',
      body: { ...token, scope: 'kilo-api:profile.read' },
    });
    expect(await mint(storage, { scope: 'kilo-gateway:scope-b' })).toBeNull();
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh-2' } });
    expect(await mint(storage)).toBe('fresh-2');
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('invalidates cached tokens when a stop retires the current grant', async () => {
    const storage = await admitted();
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'cached' } });
    expect(await mint(storage)).toBe('cached');
    expect(await sandboxStateAfterStop(storage, 'attempt-1', NOW)).not.toBeNull();
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    // The caller has not persisted the stop state yet, so only invalidation forces a fresh mint.
    expect(await mint(storage)).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('does not repopulate the cache from a mint racing an invalidation', async () => {
    const storage = await admitted();
    let signalRequested!: () => void;
    const requested = new Promise<void>(resolve => {
      signalRequested = resolve;
    });
    let resolveMint!: (value: unknown) => void;
    request.mockReset();
    request.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveMint = resolve;
          signalRequested();
        })
    );
    const pending = mint(storage);
    await requested;
    expect(await sandboxStateAfterStop(storage, 'attempt-1', NOW)).not.toBeNull();
    resolveMint({ status: 'ok', body: { ...token, access_token: 'raced' } });
    expect(await pending).toBe('raced');
    request.mockResolvedValueOnce({ status: 'ok', body: { ...token, access_token: 'fresh' } });
    expect(await mint(storage)).toBe('fresh');
    expect(request).toHaveBeenCalledTimes(2);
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
      generation: 6,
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
      retryFailures: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checkpoints a confirmed batch before rethrowing a mid-batch rejection', async () => {
    const storage = memory();
    const bindings = [0, 1, 2, 3, 4].map(retiringBinding);
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 5,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    storage.writes.length = 0;
    request.mockReset();
    request.mockImplementation((_env, _path, _scope, body) => {
      const allocationId = (body as { allocation_id: string }).allocation_id;
      if (allocationId === 'alloc-1') return Promise.reject(new Error('simulated crash'));
      if (allocationId === 'alloc-3') {
        return Promise.resolve({ status: 'denied', error: 'access_denied', description: null });
      }
      return Promise.resolve({ status: 'ok', body: null });
    });
    await expect(retireSandboxGrants({ env, storage, all: false, now: NOW })).rejects.toThrow(
      'simulated crash'
    );
    expect(request).toHaveBeenCalledTimes(4);
    expect(storage.writes).toEqual([UTS_SANDBOX_GRANT_KEY]);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[1], bindings[3], bindings[4]],
      retryAt: NOW + 60_000,
      retryFailures: 0,
    });
    request.mockReset();
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW + 60_000 })).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
    expect(
      request.mock.calls.map(call => (call[3] as { allocation_id: string }).allocation_id)
    ).toEqual(['alloc-1', 'alloc-3', 'alloc-4']);
  });

  it('writes one checkpoint per progressing batch and no trailing checkpoint', async () => {
    const storage = memory();
    const bindings = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(retiringBinding);
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 10,
      attempt: 'attempt-1',
      current: null,
      retiring: bindings,
      retryAt: NOW,
    });
    storage.writes.length = 0;
    const pending: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    request.mockReset();
    request.mockImplementation(
      () =>
        new Promise(resolve => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          pending.push(() => {
            active -= 1;
            resolve({ status: 'ok', body: null });
          });
        })
    );
    const flush = async () => {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    };
    const retiring = retireSandboxGrants({ env, storage, all: false, now: NOW });
    for (let batch = 0; batch < 3; batch++) {
      await flush();
      const expectedBatchSize = batch < 2 ? 4 : 2;
      expect(request).toHaveBeenCalledTimes(batch * 4 + expectedBatchSize);
      expect(active).toBe(expectedBatchSize);
      expect(maxActive).toBe(4);
      expect(storage.writes).toEqual(Array.from({ length: batch }, () => UTS_SANDBOX_GRANT_KEY));
      const resolvers = pending.splice(0, pending.length);
      for (const resolve of resolvers) resolve();
      await flush();
    }
    expect(await retiring).toBeNull();
    expect(request).toHaveBeenCalledTimes(10);
    expect(maxActive).toBe(4);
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
      const bindings = [0, 1, 2, 3, 4].map(retiringBinding);
      await storage.put(UTS_SANDBOX_GRANT_KEY, {
        generation: 5,
        attempt: 'attempt-1',
        current: null,
        retiring: bindings,
        retryAt: NOW,
      });
      storage.writes.length = 0;
      request.mockReset();
      request.mockResolvedValue(failure);
      const expectedDelay = Math.max(60_000, failure.retryAfterMs ?? 0);
      expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(
        NOW + expectedDelay
      );
      expect(request).toHaveBeenCalledTimes(4);
      expect(storage.writes).toEqual([UTS_SANDBOX_GRANT_KEY]);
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
    request.mockImplementation((_env, _path, _scope, body) => {
      const allocationId = (body as { allocation_id: string }).allocation_id;
      return Promise.resolve(
        allocationId === 'alloc-0'
          ? { status: 'ok', body: null }
          : { status: 'unavailable', dispatched: true }
      );
    });
    expect(await retireSandboxGrants({ env, storage, all: false, now: at })).toBe(at + 60_000);
    expect(request).toHaveBeenCalledTimes(3);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[1], bindings[2]],
      retryAt: at + 60_000,
      retryFailures: 0,
    });
    request.mockReset();
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: at + 60_000 })).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [],
      retryAt: null,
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
