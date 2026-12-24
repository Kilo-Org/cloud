import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import { WORKER_ATTEMPT_TIMEOUT_MS } from '@kilocode/service-token-client';
import { SIDEBAR_GRANT_PATH } from '@kilocode/worker-utils/workspace-sidebar-grant';
import type * as StsSender from '@kilocode/worker-utils/sts-sender';
import type { SessionMetadata } from './persistence/session-metadata.js';
import {
  acceptSidebarParent,
  callWorkspaceUtsGrant,
  replaySidebarParent,
} from './workspace-uts-grants.js';

const readStsToken = vi.hoisted(() => vi.fn<typeof StsSender.readStsToken>());
vi.mock('@kilocode/worker-utils/sts-sender', async importActual => ({
  ...(await importActual<typeof StsSender>()),
  readStsToken,
}));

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

function trackableResponse(
  status: number,
  options: { cancel?: () => Promise<void> | void; body?: string } = {}
): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.body !== undefined) controller.enqueue(new TextEncoder().encode(options.body));
    },
    cancel() {
      cancelled = true;
      return options.cancel?.();
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'application/json' },
    }),
    cancelled: () => cancelled,
  };
}

// A real Response body converts a synchronous throw from its stream source into a rejected cancel
// promise, so only a Response-like body can exercise the synchronous-throw guard directly.
function responseWithThrowingCancel(status: number): {
  response: Response;
  cancelled: () => boolean;
} {
  let cancelled = false;
  return {
    response: {
      status,
      ok: status >= 200 && status < 300,
      body: {
        cancel() {
          cancelled = true;
          throw new Error('cancel threw');
        },
      },
    } as unknown as Response,
    cancelled: () => cancelled,
  };
}

beforeEach(() => {
  readStsToken.mockReset();
  readStsToken.mockImplementation(async binding =>
    binding === undefined
      ? { kind: 'unavailable', reason: 'sts_binding_missing' }
      : { kind: 'token', token: 'fixture-sts-token' }
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

describe('workspace UTS grant transport', () => {
  it('bounds a stalled STS token mint by the deadline without calling fetch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    readStsToken.mockImplementation(
      (_binding, _request, _ctx, options) =>
        new Promise(resolve => {
          const timer = setTimeout(
            () => resolve({ kind: 'token', token: 'late-fixture-token' }),
            10_000
          );
          options.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve({ kind: 'unavailable', reason: 'token_unavailable' });
            },
            { once: true }
          );
        })
    );
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    let outcome = 'pending';
    const call = callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, { action: 'status' }).then(
      () => {
        outcome = 'resolved';
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(WORKER_ATTEMPT_TIMEOUT_MS - 1);
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('rejected');
    await call;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives STS its full mint window and starts the UTS fetch deadline once a token is held', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    readStsToken.mockImplementation(async (_binding, _request, _ctx, options) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 6_000);
        options.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('mint aborted'));
          },
          { once: true }
        );
      });
      return { kind: 'token', token: 'fixture-sts-token' };
    });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    let outcome = 'pending';
    const call = callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, { action: 'status' }).then(
      () => {
        outcome = 'resolved';
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('rejected');
    await call;
  });

  it('does not call fetch when STS minting consumes the full attempt window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    readStsToken.mockImplementation(
      () =>
        new Promise(resolve =>
          setTimeout(
            () => resolve({ kind: 'token', token: 'late-fixture-token' }),
            WORKER_ATTEMPT_TIMEOUT_MS
          )
        )
    );
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    let outcome = 'pending';
    const call = callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, { action: 'status' }).then(
      () => {
        outcome = 'resolved';
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(WORKER_ATTEMPT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe('rejected');
    await call;
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates caller abort to an in-flight STS mint without calling fetch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    readStsToken.mockImplementation(
      (_binding, _request, _ctx, options) =>
        new Promise(resolve => {
          const timer = setTimeout(
            () => resolve({ kind: 'token', token: 'late-fixture-token' }),
            1_000
          );
          options.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve({ kind: 'unavailable', reason: 'token_unavailable' });
            },
            { once: true }
          );
        })
    );
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const controller = new AbortController();
    let outcome = 'pending';
    const call = callWorkspaceUtsGrant(
      env,
      ctx,
      SIDEBAR_GRANT_PATH,
      { action: 'status' },
      { signal: controller.signal }
    ).then(
      () => {
        outcome = 'resolved';
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error('caller cancelled'));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe('rejected');
    await call;
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed without minting or fetching when the caller signal is already aborted', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    await expect(
      callWorkspaceUtsGrant(
        env,
        ctx,
        SIDEBAR_GRANT_PATH,
        { action: 'status' },
        { signal: controller.signal }
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(readStsToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates caller abort to the in-flight UTS fetch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    readStsToken.mockResolvedValue({ kind: 'token', token: 'fixture-sts-token' });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const timer = setTimeout(() => resolve(new Response('{}', { status: 200 })), 2_000);
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const controller = new AbortController();
    let outcome = 'pending';
    const call = callWorkspaceUtsGrant(
      env,
      ctx,
      SIDEBAR_GRANT_PATH,
      { action: 'status' },
      { signal: controller.signal }
    ).then(
      () => {
        outcome = 'resolved';
      },
      () => {
        outcome = 'rejected';
      }
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort(new Error('caller cancelled'));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe('rejected');
    await call;
  });

  it.each([
    [403, 'FORBIDDEN'],
    [429, 'SERVICE_UNAVAILABLE'],
    [502, 'SERVICE_UNAVAILABLE'],
    [302, 'SERVICE_UNAVAILABLE'],
  ] as const)('cancels unread %i response bodies and fails closed', async (status, code) => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'fixture-sts-token' });
    const { response, cancelled } = trackableResponse(status);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, { action: 'status' })
    ).rejects.toMatchObject({ code });
    expect(cancelled()).toBe(true);
  });

  it.each([
    ['stalled', () => new Promise<void>(() => {})],
    ['rejecting', () => Promise.reject(new Error('cancel failed'))],
  ] as const)('does not stall or alter failure for a %s body cancel', async (_name, cancel) => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'fixture-sts-token' });
    const { response } = trackableResponse(502, { cancel });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, { action: 'status' })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Workspace authority is temporarily unavailable',
    });
  });

  it('does not alter failure when a body cancel throws synchronously', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'fixture-sts-token' });
    const { response, cancelled } = responseWithThrowingCancel(502);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, { action: 'status' })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Workspace authority is temporarily unavailable',
    });
    expect(cancelled()).toBe(true);
  });

  it('cancels discarded registration response bodies in accept and replay', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'fixture-sts-token' });
    const accepted = trackableResponse(200, { body: '{}' });
    const replayed = trackableResponse(200, { body: '{}' });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(accepted.response)
      .mockResolvedValueOnce(replayed.response);
    vi.stubGlobal('fetch', fetchMock);

    const parent = await acceptSidebarParent(env, ctx, admission, metadata(), authorization);
    expect(accepted.cancelled()).toBe(true);
    await replaySidebarParent(env, ctx, admission, metadata(), authorization, parent);
    expect(replayed.cancelled()).toBe(true);
  });

  it('still registers when discarding a response body throws synchronously', async () => {
    readStsToken.mockResolvedValue({ kind: 'token', token: 'fixture-sts-token' });
    const accepted = responseWithThrowingCancel(200);
    const replayed = responseWithThrowingCancel(200);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(accepted.response)
      .mockResolvedValueOnce(replayed.response);
    vi.stubGlobal('fetch', fetchMock);

    const parent = await acceptSidebarParent(env, ctx, admission, metadata(), authorization);
    await expect(
      replaySidebarParent(env, ctx, admission, metadata(), authorization, parent)
    ).resolves.toBeUndefined();
    expect(accepted.cancelled()).toBe(true);
    expect(replayed.cancelled()).toBe(true);
  });
});
