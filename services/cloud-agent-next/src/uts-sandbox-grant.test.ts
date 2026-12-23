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
    const refusals = [
      { error: 'insufficient_scope', description: null },
      { error: null, description: null },
      { error: 'access_denied', description: null },
      { error: 'access_denied', description: 'session_conflict' },
    ];
    for (const [index, refusal] of refusals.entries()) {
      request.mockResolvedValueOnce({ status: 'denied', ...refusal });
      expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBe(
        NOW + 60_000 * 2 ** index
      );
    }
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(
      await retireSandboxGrants({ env, storage, all: false, now: NOW + 60_000 * 2 ** 3 })
    ).toBeNull();
  });

  it('bounds total retirement work and preserves unattempted and unconfirmed ends', async () => {
    vi.useFakeTimers();
    const storage = memory();
    const bindings = [0, 1, 2].map(index => ({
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
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await retiring).toBe(NOW + 60_000);
    expect(request).toHaveBeenCalledTimes(2);
    await expect(storage.get(UTS_SANDBOX_GRANT_KEY)).resolves.toMatchObject({
      retiring: [bindings[1], bindings[2]],
      retryAt: NOW + 60_000,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does nothing without a grant', async () => {
    expect(await retireSandboxGrants({ env: {}, storage: memory(), all: true })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('retireSandboxGrants resilience', () => {
  const bindings = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      sessionKey: `session-1:${index}`,
      sub: 'user-1',
      org: null,
      authorizationId: authorization().id,
      allocationId: `alloc-${index}`,
      attemptId: 'attempt-1',
      grantId: GRANT,
      expiresAt: EXPIRES * 1000,
    }));

  async function seeded(
    storage: Memory,
    retiring: ReturnType<typeof bindings>,
    retryAt: number | null = NOW
  ) {
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: retiring.length,
      attempt: 'attempt-1',
      current: null,
      retiring,
      retryAt,
    });
  }

  it('stops on the first 429 and honors delta-seconds Retry-After across a backlog', async () => {
    const storage = memory();
    const backlog = bindings(3);
    await seeded(storage, backlog, null);
    request.mockResolvedValueOnce({
      status: 'unavailable',
      dispatched: true,
      retryAfterMs: 120_000,
    });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(NOW + 120_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: backlog,
      retryAt: NOW + 120_000,
      retryFailures: 1,
    });
  });

  it('honors an HTTP-date Retry-After and clamps oversized hints', async () => {
    const first = memory();
    await seeded(first, bindings(1), null);
    request.mockResolvedValueOnce({
      status: 'unavailable',
      dispatched: true,
      retryAfterAt: NOW + 300_000,
    });
    expect(await retireSandboxGrants({ env, storage: first, all: false, now: NOW })).toBe(
      NOW + 300_000
    );

    const second = memory();
    await seeded(second, bindings(1), null);
    request.mockResolvedValueOnce({
      status: 'unavailable',
      dispatched: true,
      retryAfterMs: 10_000_000,
    });
    expect(await retireSandboxGrants({ env, storage: second, all: false, now: NOW })).toBe(
      NOW + 3_600_000
    );

    const third = memory();
    await seeded(third, bindings(1), null);
    request.mockResolvedValueOnce({
      status: 'unavailable',
      dispatched: true,
      retryAfterMs: 90_000.5,
    });
    expect(await retireSandboxGrants({ env, storage: third, all: false, now: NOW })).toBe(
      NOW + 90_001
    );
    expect((await third.get<{ retryAt: number }>(UTS_SANDBOX_GRANT_KEY))?.retryAt).toBe(
      NOW + 90_001
    );
  });

  it('stops immediately on insufficient_scope but keeps checking other refusals', async () => {
    const scoped = memory();
    const backlog = bindings(3);
    await seeded(scoped, backlog, null);
    request.mockResolvedValueOnce({
      status: 'denied',
      error: 'insufficient_scope',
      description: null,
    });
    expect(await retireSandboxGrants({ env, storage: scoped, all: false, now: NOW })).toBe(
      NOW + 60_000
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(await scoped.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: backlog,
      retryAt: NOW + 60_000,
      retryFailures: 1,
    });

    request.mockReset();
    const refused = memory();
    await seeded(refused, backlog, null);
    request.mockResolvedValue({ status: 'denied', error: 'access_denied', description: null });
    expect(await retireSandboxGrants({ env, storage: refused, all: false, now: NOW })).toBe(
      NOW + 60_000
    );
    expect(request).toHaveBeenCalledTimes(3);
    expect(await refused.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: backlog,
      retryAt: NOW + 60_000,
      retryFailures: 1,
    });
  });

  it('stops on the first timed-out end and backs off instead of draining the backlog', async () => {
    vi.useFakeTimers();
    const storage = memory();
    const backlog = bindings(3);
    await seeded(storage, backlog, null);
    request.mockImplementation((...args) => {
      const signal = (args[6] as { signal?: AbortSignal } | undefined)?.signal;
      return new Promise(resolve => {
        const finish = () => resolve({ status: 'unavailable', dispatched: true });
        if (signal?.aborted) finish();
        else signal?.addEventListener('abort', finish, { once: true });
      });
    });
    const pass = retireSandboxGrants({
      env,
      storage,
      all: false,
      now: NOW,
      budgetMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pass).toBe(NOW + 60_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: backlog,
      retryAt: NOW + 60_000,
      retryFailures: 1,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off exponentially on a 502/503 outage, enforces cooldown, and tears down immediately', async () => {
    const storage = memory();
    await seeded(storage, bindings(2), null);
    request.mockResolvedValue({ status: 'unavailable', dispatched: true });

    const first = await retireSandboxGrants({ env, storage, all: false, now: NOW });
    expect(first).toBe(NOW + 60_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: bindings(2),
      retryAt: NOW + 60_000,
      retryFailures: 1,
    });

    const second = await retireSandboxGrants({
      env,
      storage,
      all: false,
      now: first!,
    });
    expect(second).toBe(first! + 120_000);
    expect(request).toHaveBeenCalledTimes(2);

    const third = await retireSandboxGrants({
      env,
      storage,
      all: false,
      now: second!,
    });
    expect(third).toBe(second! + 240_000);
    expect(request).toHaveBeenCalledTimes(3);

    // A non-teardown call inside cooldown releases the queue without asking UTS.
    expect(await retireSandboxGrants({ env, storage, all: false, now: third! - 1 })).toBe(third);
    expect(request).toHaveBeenCalledTimes(3);

    request.mockResolvedValue({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: true, now: third! - 1 })).toBeNull();
    expect(request).toHaveBeenCalledTimes(5);
    const drained = await storage.get<{
      retiring: unknown[];
      retryAt: number | null;
      retryFailures?: number;
    }>(UTS_SANDBOX_GRANT_KEY);
    expect(drained?.retiring).toEqual([]);
    expect(drained?.retryAt).toBeNull();
    expect(drained?.retryFailures).toBeUndefined();
  });

  it('checkpoints each confirmed 204 so a mid-loop crash neither replays nor orphans ends', async () => {
    const storage = memory();
    const backlog = bindings(3);
    await seeded(storage, backlog, null);
    let calls = 0;
    request.mockImplementation(async () => {
      calls++;
      if (calls === 1) return { status: 'ok', body: null };
      throw new Error('simulated crash after checkpoint');
    });
    await expect(retireSandboxGrants({ env, storage, all: false, now: NOW })).rejects.toThrow(
      'simulated crash after checkpoint'
    );
    expect(request).toHaveBeenCalledTimes(2);
    const afterCrash = await storage.get<{
      retiring: unknown[];
      retryAt: number | null;
      retryFailures?: number;
    }>(UTS_SANDBOX_GRANT_KEY);
    expect(afterCrash?.retiring).toEqual([backlog[1], backlog[2]]);
    expect(afterCrash?.retryAt).toBe(NOW);
    expect(afterCrash?.retryFailures).toBeUndefined();

    request.mockReset();
    request.mockResolvedValue({ status: 'ok', body: null });
    expect(
      await retireSandboxGrants({ env, storage, all: false, now: afterCrash!.retryAt! })
    ).toBeNull();
    expect(request.mock.calls.map(call => call[3].session_id)).toEqual([
      'session-1:1',
      'session-1:2',
    ]);
    expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: [],
      retryAt: null,
    });
  });

  it('resets a stale future retryAt when teardown checkpoints a confirmed end', async () => {
    const storage = memory();
    const backlog = bindings(2);
    const future = NOW + 500_000;
    await seeded(storage, backlog, future);
    let calls = 0;
    request.mockImplementation(async () => {
      calls++;
      if (calls === 1) return { status: 'ok', body: null };
      throw new Error('simulated crash after teardown checkpoint');
    });
    await expect(retireSandboxGrants({ env, storage, all: true, now: NOW })).rejects.toThrow(
      'simulated crash after teardown checkpoint'
    );
    const afterCrash = await storage.get<{ retiring: unknown[]; retryAt: number | null }>(
      UTS_SANDBOX_GRANT_KEY
    );
    expect(afterCrash?.retiring).toEqual([backlog[1]]);
    expect(afterCrash?.retryAt).toBe(NOW);
  });

  it('continues past per-end refusals and confirms the ends that still retire', async () => {
    const storage = memory();
    const backlog = bindings(3);
    await seeded(storage, backlog, null);
    request.mockResolvedValueOnce({ status: 'unconfirmed' });
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    request.mockResolvedValueOnce({ status: 'unconfirmed' });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(NOW + 60_000);
    expect(request).toHaveBeenCalledTimes(3);
    expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: [backlog[0], backlog[2]],
      retryAt: NOW + 60_000,
      retryFailures: 1,
    });
  });

  it('resets failure progression after confirmed progress', async () => {
    const storage = memory();
    const backlog = bindings(2);
    await storage.put(UTS_SANDBOX_GRANT_KEY, {
      generation: backlog.length,
      attempt: 'attempt-1',
      current: null,
      retiring: backlog,
      retryAt: NOW,
      retryFailures: 3,
    });
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    request.mockResolvedValueOnce({ status: 'unavailable', dispatched: true });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBe(NOW + 60_000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: [backlog[1]],
      retryAt: NOW + 60_000,
      retryFailures: 1,
    });
  });

  it('preserves a future retryAt when a stop or admission queues another end', async () => {
    const [current, waiting] = bindings(2);
    const future = NOW + 500_000;

    const stopped = memory();
    await stopped.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 2,
      attempt: 'attempt-1',
      current,
      retiring: [waiting],
      retryAt: future,
    });
    const stop = await sandboxStateAfterStop(stopped, 'attempt-1', NOW);
    expect(stop?.value.retryAt).toBe(future);

    const admitted = memory();
    await admitted.put(UTS_SANDBOX_GRANT_KEY, {
      generation: 2,
      attempt: 'attempt-1',
      current,
      retiring: [waiting],
      retryAt: future,
    });
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: NEXT, expires_at: EXPIRES } });
    expect(await admit(admitted, 'alloc-new')).toEqual({ sessionKey: expect.any(String) });
    expect(await admitted.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
      retiring: [waiting, current],
      retryAt: future,
    });
  });
});
