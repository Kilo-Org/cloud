import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RuntimeAuthorizationSchema,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import { RuntimeHandleClaimsSchema, UTS_RUNTIME_HANDLE_AUDIENCE } from '@kilocode/uts-contracts';
import {
  admitSandboxGrant,
  mintSandboxGrantToken,
  recordSandboxAttempt,
  retireSandboxGrants,
  sandboxGrantRetryAt,
  sandboxStateAfterStop,
  sandboxGrantScope,
  UTS_SANDBOX_GRANT_KEY,
} from './uts-sandbox-grant.js';
import {
  verifyRuntimeCredentialProxyHandleWithProof,
  verifyUtsRuntimeHandleProof,
} from './runtime-credential-proxy.js';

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
};

function memory(): Memory {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => void map.set(key, structuredClone(value)),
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

describe('sandbox grant handle invalidation', () => {
  it('invalidates verification for the grant binding by its sandbox selectors', async () => {
    const storage = memory();
    const auth = authorization();
    request.mockResolvedValueOnce({ status: 'ok', body: { grant_id: GRANT, expires_at: EXPIRES } });
    await admit(storage, 'alloc-1', auth);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const claims = RuntimeHandleClaimsSchema.parse({
      aud: UTS_RUNTIME_HANDLE_AUDIENCE,
      grantId: crypto.randomUUID(),
      sessionId: 'session-1',
      sandboxSessionKey: 'session-1:0',
      authorizationId: auth.id,
      allocationId: 'alloc-1',
      kiloSessionId: 'kilo-1',
      nonce: 'a'.repeat(43),
      mode: 'contained',
      fence: { plane: 'legacy', instanceGeneration: 1 },
      iat: nowSeconds,
      exp: nowSeconds + 300,
      userId: 'user-1',
    });
    const unrelatedClaims = RuntimeHandleClaimsSchema.parse({
      ...claims,
      grantId: GRANT,
      sandboxSessionKey: 'session-unrelated:0',
      authorizationId: crypto.randomUUID(),
      allocationId: 'alloc-unrelated',
    });
    const header = Buffer.from(
      JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
    ).toString('base64url');
    const fixture = (value: typeof claims) =>
      `${header}.${Buffer.from(JSON.stringify(value)).toString('base64url')}.fixture`;
    const handle = fixture(claims);
    const unrelatedHandle = fixture(unrelatedClaims);
    request.mockResolvedValueOnce({ status: 'ok', body: claims });
    const verified = await verifyRuntimeCredentialProxyHandleWithProof(env as never, handle);
    expect(verified?.proof).toBeDefined();
    expect(
      verifyUtsRuntimeHandleProof({ handle, proof: verified?.proof, issuer: 'uts' })
    ).toMatchObject({ exp: claims.exp });
    request.mockResolvedValueOnce({ status: 'ok', body: unrelatedClaims });
    const unrelated = await verifyRuntimeCredentialProxyHandleWithProof(
      env as never,
      unrelatedHandle
    );
    expect(unrelated?.proof).toBeDefined();
    expect(
      verifyUtsRuntimeHandleProof({
        handle: unrelatedHandle,
        proof: unrelated?.proof,
        issuer: 'uts',
      })
    ).toMatchObject({ exp: unrelatedClaims.exp });

    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBeNull();
    expect(
      verifyUtsRuntimeHandleProof({ handle, proof: verified?.proof, issuer: 'uts' })
    ).toBeNull();
    // The sandbox grant id is not a runtime handle grant id: an unrelated handle that happens to
    // carry the sandbox grant id in its claims must stay verifiable.
    expect(
      verifyUtsRuntimeHandleProof({
        handle: unrelatedHandle,
        proof: unrelated?.proof,
        issuer: 'uts',
      })
    ).toMatchObject({ exp: unrelatedClaims.exp });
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
    for (const refusal of [
      { error: 'insufficient_scope', description: null },
      { error: null, description: null },
      { error: 'access_denied', description: null },
      { error: 'access_denied', description: 'session_conflict' },
    ]) {
      request.mockResolvedValueOnce({ status: 'denied', ...refusal });
      expect(await retireSandboxGrants({ env, storage, all: true, now: NOW })).toBe(NOW + 60_000);
    }
    request.mockResolvedValueOnce({ status: 'ok', body: null });
    expect(await retireSandboxGrants({ env, storage, all: false, now: NOW })).toBeNull();
  });

  it('does nothing without a grant', async () => {
    expect(await retireSandboxGrants({ env: {}, storage: memory(), all: true })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});
