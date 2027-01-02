import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  SIDEBAR_GRANT_PATH,
  WorkspaceParentBindingSchema,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from './cloud-agent-authority.js';
import type { SessionMetadata } from './persistence/session-metadata.js';
import type { Env } from './types.js';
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

type MintBindingFixture = {
  mintTokens: (request: MintRequest, proof: string) => Promise<MintResult>;
};

function mintedResult(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued' as const,
      audience,
      scope,
      token: 'fixture-uts-service-token',
      jti: 'fixture-uts-jti',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function grantEnv(binding: MintBindingFixture) {
  return {
    ENVIRONMENT: 'development',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    STS_ENVIRONMENT: 'development',
    STS: binding as unknown as NonNullable<Env['STS']>,
  };
}

function readySts() {
  const mintTokens = vi.fn(async (request: MintRequest) => mintedResult(request));
  return { binding: { mintTokens }, mintTokens };
}

function unreadResponse(status: number, options: { cancelMode?: 'reject' | 'throw' } = {}) {
  let cancelCalls = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([123, 125]));
    },
    cancel() {
      cancelCalls += 1;
      if (options.cancelMode === 'reject') return Promise.reject(new Error('cancel refused'));
      if (options.cancelMode === 'throw') throw new Error('cancel threw');
      return undefined;
    },
  });
  return { response: new Response(stream, { status }), cancelCalls: () => cancelCalls };
}

async function runWithTimers<T>(promise: Promise<T>) {
  let done = false;
  const settled = promise.then(
    value => {
      done = true;
      return { status: 'fulfilled' as const, value };
    },
    reason => {
      done = true;
      return { status: 'rejected' as const, reason };
    }
  );
  for (let step = 0; step < 20 && !done; step += 1) {
    await vi.advanceTimersByTimeAsync(10);
  }
  if (!done) throw new Error('workspace grant did not settle');
  return settled;
}

describe('workspace grant deadlines and response bodies', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    // Keep broker proof minting on microtasks so fake-timer advancement alone settles the test.
    vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new ArrayBuffer(32));
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
    vi.spyOn(crypto.subtle, 'sign').mockResolvedValue(new ArrayBuffer(32));
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('stops waiting on a stalled mint at the deadline, dispatches no fetch, and recovers later', async () => {
    const minted = Promise.withResolvers<MintResult>();
    const mintStarted = Promise.withResolvers<void>();
    const requests: MintRequest[] = [];
    const mintTokens = vi.fn((request: MintRequest) => {
      requests.push(request);
      mintStarted.resolve();
      return minted.promise;
    });
    const envWithSts = grantEnv({ mintTokens });
    const execution = { waitUntil: vi.fn<(promise: Promise<unknown>) => void>() };

    const pending = callWorkspaceUtsGrant(envWithSts, execution, SIDEBAR_GRANT_PATH, {
      action: 'status',
    });
    const outcomePromise = pending.then(
      () => ({ status: 'fulfilled' as const }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    );
    await vi.advanceTimersByTimeAsync(10);
    await mintStarted.promise;
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    const outcome = await Promise.race([
      outcomePromise,
      Promise.resolve({ status: 'pending' as const }),
    ]);
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') {
      expect(outcome.reason).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execution.waitUntil).toHaveBeenCalledTimes(1);

    minted.resolve(mintedResult(requests[0]!));
    await Promise.all(execution.waitUntil.mock.calls.map(([handed]) => handed));
    fetchMock.mockResolvedValueOnce(Response.json({ allowed: true }));
    const recovered = await callWorkspaceUtsGrant(envWithSts, execution, SIDEBAR_GRANT_PATH, {
      action: 'status',
    });
    await expect(recovered.json()).resolves.toEqual({ allowed: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shares one deadline with a delayed grant fetch and recovers on a later request', async () => {
    const { binding, mintTokens } = readySts();
    const envWithSts = grantEnv(binding);
    const execution = { waitUntil: vi.fn<(promise: Promise<unknown>) => void>() };
    const fetchStarted = Promise.withResolvers<void>();
    fetchMock.mockImplementationOnce((_input, init) => {
      fetchStarted.resolve();
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const pending = callWorkspaceUtsGrant(envWithSts, execution, SIDEBAR_GRANT_PATH, {
      action: 'status',
    });
    const outcomePromise = pending.then(
      () => ({ status: 'fulfilled' as const }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    );
    await vi.advanceTimersByTimeAsync(10);
    await fetchStarted.promise;
    expect(mintTokens).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestSignal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    expect(requestSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    const outcome = await outcomePromise;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') {
      expect(outcome.reason).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mintTokens).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(Response.json({ allowed: true }));
    const recovered = await callWorkspaceUtsGrant(envWithSts, execution, SIDEBAR_GRANT_PATH, {
      action: 'status',
    });
    await expect(recovered.json()).resolves.toEqual({ allowed: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mintTokens).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, 'FORBIDDEN'],
    [429, 'SERVICE_UNAVAILABLE'],
    [502, 'SERVICE_UNAVAILABLE'],
    [302, 'SERVICE_UNAVAILABLE'],
  ] as const)('cancels unread %i response bodies with the %s mapping', async (status, code) => {
    const { binding } = readySts();
    const { response, cancelCalls } = unreadResponse(status);
    fetchMock.mockResolvedValueOnce(response);

    const outcome = await runWithTimers(
      callWorkspaceUtsGrant(grantEnv(binding), ctx, SIDEBAR_GRANT_PATH, { action: 'status' })
    );
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') {
      expect(outcome.reason).toMatchObject({ code });
      if (status === 403) {
        expect(outcome.reason).toMatchObject({ message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED });
      }
    }
    expect(cancelCalls()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['reject', 'throw'] as const)(
    'keeps the failed response mapping when body cancellation %ss',
    async cancelMode => {
      const { binding } = readySts();
      const { response, cancelCalls } = unreadResponse(502, { cancelMode });
      fetchMock.mockResolvedValueOnce(response);

      const outcome = await runWithTimers(
        callWorkspaceUtsGrant(grantEnv(binding), ctx, SIDEBAR_GRANT_PATH, { action: 'status' })
      );
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      }
      expect(cancelCalls()).toBe(1);
    }
  );

  it('clears the deadline timer on an early token failure', async () => {
    const outcome = await callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, {
      action: 'status',
    }).then(
      () => ({ status: 'fulfilled' as const }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    );
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') {
      expect(outcome.reason).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a successful response body readable past the deadline', async () => {
    const { binding } = readySts();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 200 }));

    const outcome = await runWithTimers(
      callWorkspaceUtsGrant(grantEnv(binding), undefined, SIDEBAR_GRANT_PATH, {
        action: 'status',
      })
    );
    expect(outcome.status).toBe('fulfilled');
    if (outcome.status !== 'fulfilled') return;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    streamController?.enqueue(new TextEncoder().encode(JSON.stringify({ allowed: true })));
    streamController?.close();
    await expect(outcome.value.json()).resolves.toEqual({ allowed: true });
  });

  it('returns a successful response for its JSON consumer', async () => {
    const { binding } = readySts();
    let cancelCalls = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ allowed: true })));
        controller.close();
      },
      cancel() {
        cancelCalls += 1;
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 200 }));

    const outcome = await runWithTimers(
      callWorkspaceUtsGrant(grantEnv(binding), ctx, SIDEBAR_GRANT_PATH, { action: 'status' })
    );
    expect(outcome.status).toBe('fulfilled');
    if (outcome.status === 'fulfilled') {
      await expect(outcome.value.json()).resolves.toEqual({ allowed: true });
    }
    expect(cancelCalls).toBe(0);
  });

  it('discards the response body of a successful sidebar registration', async () => {
    const { binding } = readySts();
    const { response, cancelCalls } = unreadResponse(200);
    fetchMock.mockResolvedValueOnce(response);

    const outcome = await runWithTimers(
      acceptSidebarParent(grantEnv(binding), ctx, admission, metadata(), authorization)
    );
    expect(outcome.status).toBe('fulfilled');
    if (outcome.status === 'fulfilled') {
      expect(outcome.value).toMatchObject({
        authorizationId: authorization.id,
        workspaceSessionId: sessionId,
        worktreeId,
      });
    }
    expect(cancelCalls()).toBe(1);
  });

  it('discards the response body of a sidebar replay even when cancellation refuses', async () => {
    const { binding } = readySts();
    const parent = WorkspaceParentBindingSchema.parse({
      grantId: '00000000-0000-4000-8000-000000000001',
      authorizationId: authorization.id,
      workspaceSessionId: sessionId,
      worktreeId,
      ownerId: 'oauth/fixture-user',
      organizationId: null,
      deadline: Math.floor(now.getTime() / 1000) + 3600,
    });
    const { response, cancelCalls } = unreadResponse(200, { cancelMode: 'reject' });
    fetchMock.mockResolvedValueOnce(response);

    const outcome = await runWithTimers(
      replaySidebarParent(grantEnv(binding), ctx, admission, metadata(), authorization, parent)
    );
    expect(outcome).toMatchObject({ status: 'fulfilled', value: undefined });
    expect(cancelCalls()).toBe(1);
  });
});
