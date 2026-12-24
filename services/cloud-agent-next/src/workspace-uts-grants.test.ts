import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { TRPCError } from '@trpc/server';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import type { SessionMetadata } from './persistence/session-metadata.js';
import {
  acceptSidebarParent,
  callWorkspaceUtsGrant,
  replaySidebarParent,
} from './workspace-uts-grants.js';

const sessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
const worktreeId = 'worktree_12345678-1234-4234-8234-123456789abc';
const now = new Date('2026-10-13T19:00:00Z');
// No STS binding: any attempt to register at UTS fails as unavailable.
const env = {
  ENVIRONMENT: 'development',
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
} as const;
const ctx = { waitUntil() {} };
const sidebarGrantPath = '/internal/workspace-sidebar-grants' as const;
const admission = 'fixture-parent-admission';
const authorization: RuntimeAuthorization = {
  version: 1,
  id: '8a345678-1234-4234-8234-123456789abc',
  resourceKind: 'cloud-agent-next',
  resourceId: sessionId,
  userId: 'oauth/fixture-user',
  authorizationUserId: 'oauth/fixture-user',
  issuedAt: now.toISOString(),
  delegationExpiresAt: new Date(now.getTime() + 3600_000).toISOString(),
  state: 'active',
  bindings: { userPepperDigest: 'a'.repeat(64), authorizationPepperDigest: 'a'.repeat(64) },
  source: { admissionSource: 'user', createdOnPlatform: 'cloud-agent-web' },
  env: 'development',
};

function metadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    metadataSchemaVersion: 2,
    identity: { sessionId, userId: 'oauth/fixture-user', createdOnPlatform: 'cloud-agent-web' },
    auth: { kiloSessionId: 'ses_fixture' },
    allowSubagentSessions: true,
    workspace: { worktreeId },
    lifecycle: { version: now.getTime(), timestamp: now.getTime() },
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Tracked<T> = {
  state: { settled: boolean; value?: T; error?: unknown };
  promise: Promise<T>;
};

function track<T>(promise: Promise<T>): Tracked<T> {
  const state: Tracked<T>['state'] = { settled: false };
  const tracked = promise.then(
    value => {
      state.settled = true;
      state.value = value;
      return value;
    },
    error => {
      state.settled = true;
      state.error = error;
      throw error;
    }
  );
  tracked.catch(() => {});
  return { state, promise: tracked };
}

function createStsEnv(mint: (request: MintRequest) => Promise<MintResult>) {
  const mintTokens = vi.fn(async (request: MintRequest) => mint(request));
  const stsEnv = {
    ENVIRONMENT: 'development',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    STS: { mintTokens },
  } as unknown as Parameters<typeof callWorkspaceUtsGrant>[0];
  return { env: stsEnv, mintTokens };
}

function issuedMint(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(entry => ({
      status: 'issued' as const,
      audience: entry.audience,
      scope: entry.scope,
      token: 'fixture-uts-service-token',
      jti: 'fixture-jti',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function delayedMint(delayMs: number) {
  return (request: MintRequest) =>
    new Promise<MintResult>(resolve => {
      setTimeout(() => resolve(issuedMint(request)), delayMs);
    });
}

function responseWithBody(status: number, cancel: () => Promise<void> = async () => {}): Response {
  const stream = new ReadableStream<Uint8Array>({ cancel });
  return new Response(stream, { status });
}

function stalledResponseFetch() {
  return vi.fn<typeof fetch>((_input, init) => {
    const signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      if (signal === undefined || signal === null) return;
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
}

const clockEpoch = now.getTime();
// Captured before any test fakes timers so host WebCrypto work (broker proof signing and
// sha256) can finish while every scheduled timer stays under test control.
const hostSetTimeout = globalThis.setTimeout.bind(globalThis);

/**
 * Fake only the timer and Date surface the grant deadline and STS batching use.
 * Host work runs on the real event loop between deterministic timer advances.
 */
function useFaultClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(now);
}

async function advanceTo(elapsedMs: number): Promise<void> {
  const delta = elapsedMs - (Date.now() - clockEpoch);
  if (delta > 0) await vi.advanceTimersByTimeAsync(delta);
}

async function pumpHostUntil(condition: () => boolean, maxTurns = 1_000): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
    if (condition()) return;
    // A real host timer yields to the poll phase, where WebCrypto thread-pool
    // completions land, instead of spinning through setImmediate check phases.
    await new Promise<void>(resolve => hostSetTimeout(resolve, 0));
  }
  if (condition()) return;
  throw new Error('Host event loop did not satisfy the deterministic fault precondition');
}

describe('workspace grant timeout and response teardown', () => {
  it('bounds a stalled service-token mint by the grant deadline without calling the grant endpoint', async () => {
    useFaultClock();
    const { env: stsEnv, mintTokens } = createStsEnv(() => new Promise<MintResult>(() => {}));
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const call = track(callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, { action: 'status' }));

    await advanceTo(10);
    await pumpHostUntil(() => mintTokens.mock.calls.length === 1);
    await advanceTo(5_000);
    await pumpHostUntil(() => call.state.settled);

    expect(call.state.settled).toBe(true);
    expect(call.state.error).toBeInstanceOf(TRPCError);
    expect((call.state.error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('aborts a stalled token mint when the caller signal aborts', async () => {
    useFaultClock();
    const { env: stsEnv, mintTokens } = createStsEnv(() => new Promise<MintResult>(() => {}));
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const call = track(
      callWorkspaceUtsGrant(
        stsEnv,
        ctx,
        sidebarGrantPath,
        { action: 'status' },
        { signal: controller.signal }
      )
    );

    await advanceTo(10);
    await pumpHostUntil(() => mintTokens.mock.calls.length === 1);
    expect(mintTokens).toHaveBeenCalledTimes(1);

    controller.abort(new Error('caller cancelled'));
    await pumpHostUntil(() => call.state.settled);

    expect(call.state.error).toBeInstanceOf(TRPCError);
    expect((call.state.error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shares one timeout budget across a slow mint and a stalled grant fetch', async () => {
    useFaultClock();
    const { env: stsEnv, mintTokens } = createStsEnv(delayedMint(3_000));
    const fetchMock = stalledResponseFetch();
    vi.stubGlobal('fetch', fetchMock);
    const call = track(callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, { action: 'status' }));

    await advanceTo(10);
    await pumpHostUntil(() => mintTokens.mock.calls.length === 1);
    await advanceTo(3_010);
    await pumpHostUntil(() => fetchMock.mock.calls.length === 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(call.state.settled).toBe(false);

    await advanceTo(4_999);
    expect(call.state.settled).toBe(false);

    await advanceTo(5_000);
    await pumpHostUntil(() => call.state.settled);
    expect(call.state.error).toBeInstanceOf(TRPCError);
    expect((call.state.error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
  });

  it('leaves no pending timeout timer or outer abort listener after a successful call', async () => {
    useFaultClock();
    const { env: stsEnv } = createStsEnv(async request => issuedMint(request));
    const response = Response.json({ action: 'status' });
    const fetchMock = vi.fn<typeof fetch>(async () => response);
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');

    const pending = callWorkspaceUtsGrant(
      stsEnv,
      ctx,
      sidebarGrantPath,
      { action: 'status' },
      { signal: controller.signal }
    );
    await advanceTo(10);
    await pumpHostUntil(() => fetchMock.mock.calls.length === 1);
    await expect(pending).resolves.toBe(response);

    expect(vi.getTimerCount()).toBe(0);
    const abortAdds = addListener.mock.calls.filter(([type]) => type === 'abort');
    const abortRemoves = removeListener.mock.calls.filter(([type]) => type === 'abort');
    expect(abortAdds.length).toBeGreaterThan(0);
    expect(abortRemoves).toHaveLength(abortAdds.length);
    await expect(response.json()).resolves.toEqual({ action: 'status' });
  });

  it.each([
    [403, 'FORBIDDEN', 'Workspace authority denied'],
    [429, 'SERVICE_UNAVAILABLE', 'Workspace authority is temporarily unavailable'],
    [502, 'SERVICE_UNAVAILABLE', 'Workspace authority is temporarily unavailable'],
    [302, 'SERVICE_UNAVAILABLE', 'Workspace authority is temporarily unavailable'],
  ])('cancels the unread response body on status %i', async (status, code, message) => {
    useFaultClock();
    const { env: stsEnv } = createStsEnv(async request => issuedMint(request));
    const cancel = vi.fn(async () => {});
    const fetchMock = vi.fn<typeof fetch>(async () => responseWithBody(status, cancel));
    vi.stubGlobal('fetch', fetchMock);

    const rejection = callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, {
      action: 'status',
    }).catch(error => error);
    await advanceTo(10);
    await pumpHostUntil(() => cancel.mock.calls.length === 1);
    const error = await rejection;

    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code, message });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('does not wait on or mask an error body whose cancel rejects or never settles', async () => {
    useFaultClock();
    const { env: stsEnv } = createStsEnv(async request => issuedMint(request));
    const cancelImplementations = [
      vi.fn(async () => {
        throw new Error('cancel failed');
      }),
      vi.fn(() => new Promise<void>(() => {})),
    ];
    for (const [index, cancel] of cancelImplementations.entries()) {
      const fetchMock = vi.fn<typeof fetch>(async () => responseWithBody(502, cancel));
      vi.stubGlobal('fetch', fetchMock);
      const rejection = callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, {
        action: 'status',
      }).catch(error => error);
      if (index === 0) await advanceTo(10);
      await pumpHostUntil(() => cancel.mock.calls.length === 1);
      const error = await rejection;
      expect(error).toBeInstanceOf(TRPCError);
      expect((error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it('cancels discarded successful registration responses for accept and replay', async () => {
    useFaultClock();
    const { env: stsEnv, mintTokens } = createStsEnv(async request => issuedMint(request));

    const acceptCancel = vi.fn(async () => {});
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => responseWithBody(200, acceptCancel))
    );
    const accepted = acceptSidebarParent(stsEnv, ctx, admission, metadata(), authorization);
    await pumpHostUntil(() => vi.getTimerCount() > 0);
    await advanceTo(10);
    await pumpHostUntil(() => mintTokens.mock.calls.length === 1);
    await pumpHostUntil(() => acceptCancel.mock.calls.length === 1);
    const parent = await accepted;
    expect(parent).toBeDefined();
    expect(acceptCancel).toHaveBeenCalledTimes(1);

    const replayCancel = vi.fn(async () => {});
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => responseWithBody(200, replayCancel))
    );
    const replayed = replaySidebarParent(stsEnv, ctx, admission, metadata(), authorization, parent);
    await pumpHostUntil(() => replayCancel.mock.calls.length === 1);
    await replayed;
    expect(replayCancel).toHaveBeenCalledTimes(1);
  });

  it('settles concurrent calls with mixed success, status, and timeout faults independently', async () => {
    useFaultClock();
    const { env: stsEnv, mintTokens } = createStsEnv(async request => issuedMint(request));
    const cancels = new Map<string, Mock<() => Promise<void>>>();
    const successResponse = Response.json({ allowed: true });
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
      const body = JSON.parse(init.body) as { id: string; status?: number };
      if (body.id === 'timeout') {
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          if (signal === undefined || signal === null) return;
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (body.id === 'ok') return Promise.resolve(successResponse);
      const cancel = vi.fn(async () => {});
      cancels.set(body.id, cancel);
      return Promise.resolve(responseWithBody(body.status ?? 502, cancel));
    });
    vi.stubGlobal('fetch', fetchMock);

    const ok = track(callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, { id: 'ok' }));
    const forbidden = track(
      callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, { id: '403', status: 403 })
    );
    const unavailable = track(
      callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, { id: '429', status: 429 })
    );
    const redirect = track(
      callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, { id: '302', status: 302 })
    );
    const timeout = track(callWorkspaceUtsGrant(stsEnv, ctx, sidebarGrantPath, { id: 'timeout' }));

    await advanceTo(10);
    await pumpHostUntil(() => mintTokens.mock.calls.length === 1);
    await advanceTo(25);
    await pumpHostUntil(
      () =>
        ok.state.settled &&
        forbidden.state.settled &&
        unavailable.state.settled &&
        redirect.state.settled &&
        cancels.size === 3
    );

    expect(ok.state.settled).toBe(true);
    await expect(ok.promise).resolves.toBe(successResponse);
    expect(forbidden.state.error).toMatchObject({ code: 'FORBIDDEN' });
    expect((unavailable.state.error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
    expect((redirect.state.error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
    expect(cancels.get('403')).toHaveBeenCalledTimes(1);
    expect(cancels.get('429')).toHaveBeenCalledTimes(1);
    expect(cancels.get('302')).toHaveBeenCalledTimes(1);
    expect(timeout.state.settled).toBe(false);

    await advanceTo(4_999);
    expect(timeout.state.settled).toBe(false);
    await advanceTo(5_000);
    await pumpHostUntil(() => timeout.state.settled);
    expect((timeout.state.error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('sidebar parent registration', () => {
  it.each([
    ['a split prepare with no worktree', metadata({ workspace: undefined })],
    ['a prepare that cannot start child sessions', metadata({ allowSubagentSessions: undefined })],
  ])('registers nothing for %s and lets the prepare proceed', async (_, prepared) => {
    await expect(
      acceptSidebarParent(env, ctx, admission, prepared, authorization)
    ).resolves.toBeUndefined();
    await expect(
      replaySidebarParent(env, ctx, admission, prepared, authorization, undefined)
    ).resolves.toBeUndefined();
  });

  it('still registers a workspace anchor and fails closed when UTS is unreachable', async () => {
    await expect(
      acceptSidebarParent(env, ctx, admission, metadata(), authorization)
    ).rejects.toThrow('Workspace authority is temporarily unavailable');
    await expect(
      replaySidebarParent(env, ctx, admission, metadata(), authorization, undefined)
    ).rejects.toThrow('Cloud Agent parent authority denied');
  });
});
