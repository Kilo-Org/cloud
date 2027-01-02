import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import { controlError, requireReady } from './sandbox-ready.js';
import { refreshSandbox, type SandboxHandle } from './workspaces.js';
import type * as WorkspacePeer from './workspace-peer.js';
import type * as AdmissionModule from './admission.js';
import { getPgDb } from '../db/pg.js';
import { hashToSandboxId } from '../sandbox-id.js';
import { getV1WorkspaceControl } from './workspace-peer.js';
import { V1Failure } from './errors.js';
import {
  CONTROL_REFUSALS,
  CONTROL_REFUSAL_STATUS,
  controlRefusal,
  controlRefusalStatus,
  type ControlRefusal,
} from '../shared/control-refusal-status.js';
import {
  assertWorkspaceEntitled,
  loadWorkspaceDeletionForOwner,
  loadWorkspaceForOwner,
} from './admission.js';

vi.mock('../db/pg.js', () => ({
  getPgDb: vi.fn(() => {
    throw new Error('Postgres must not be queried directly while polling readiness');
  }),
}));
vi.mock('../sandbox-id.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  hashToSandboxId: vi.fn(),
}));
vi.mock('./workspace-peer.js', async importOriginal => {
  const actual = await importOriginal<typeof WorkspacePeer>();
  return { ...actual, getV1WorkspaceControl: vi.fn(actual.getV1WorkspaceControl) };
});
vi.mock('./admission.js', async importOriginal => {
  const actual = await importOriginal<typeof AdmissionModule>();
  return {
    ...actual,
    assertWorkspaceEntitled: vi.fn(actual.assertWorkspaceEntitled),
    loadWorkspaceDeletionForOwner: vi.fn(),
    loadWorkspaceForOwner: vi.fn(),
  };
});

const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001';
const orgId = 'org-1';
const env = { SANDBOX_V1_MANAGED_COMPUTE_IDS: 'user-1' } as Env;

const auth = {
  principal: { userId: 'user-1', orgId: null },
  token: 'token',
} as unknown as V1Auth;

const factory = {
  grantId: 'grant-1',
  workflowId: 'workflow-1',
  workspaceId,
  repository: 'o/r',
  activationVersion: 'v1',
};

function spec(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'repository',
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed',
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-1' },
    placement: {},
    repositories: [{ fullName: 'o/r', branch: 'main' }],
    environment: null,
    environmentId: null,
    profileId: null,
    ...overrides,
  };
}

function summary(
  status: 'active' | 'sleeping' | 'starting' | 'stopping' | 'error' | 'unreachable',
  overrides: Record<string, unknown> = {}
) {
  return {
    status,
    workspace: {
      workspaceId,
      contract: 'sandbox_v1',
      desiredState: 'ready',
      lastError: null,
      spec: spec(),
      ...overrides,
    },
  };
}

function makeControl(runtime = summary('starting')) {
  return {
    wakeWorkspaceSandbox: vi.fn(async () => ({ preparing: false })),
    getV1WorkspaceSummary: vi.fn(async () => runtime),
  };
}

function makeHandle(
  status: SandboxHandle['status'],
  control: ReturnType<typeof makeControl>,
  runtime: ReturnType<typeof summary> | null = summary('starting')
): SandboxHandle {
  return {
    row: {
      worktreeId: workspaceId,
      userId: 'user-1',
      orgId: null,
      runtimeLocations: [],
      gitUrl: 'https://github.com/o/r',
      gitBranch: 'main',
      deletionStartedAt: null,
      deletionCompletedAt: null,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    control: control as unknown as SandboxHandle['control'],
    status,
    sandboxId: 'ses' as SandboxHandle['sandboxId'],
    runtime: runtime as unknown as SandboxHandle['runtime'],
    summaryUnavailable: false,
  };
}

function request(waitSeconds?: number, signal?: AbortSignal): Request {
  return new Request('https://example.test/v1/sandboxes', {
    headers: waitSeconds === undefined ? {} : { prefer: `wait=${waitSeconds}` },
    ...(signal === undefined ? {} : { signal }),
  });
}

function settle<T>(promise: Promise<T>) {
  return promise.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
}

async function flushMicrotasks(turns = 32): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function expectRequestAborted(
  result: { ok: true; value: SandboxHandle } | { ok: false; error: unknown }
): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBeInstanceOf(V1Failure);
    expect(result.error).toMatchObject({
      status: 499,
      code: 'request_aborted',
      options: { retryable: false, details: { dispatched: false } },
    });
  }
}

function expectSandboxStarting(
  result: { ok: true; value: SandboxHandle } | { ok: false; error: unknown }
): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBeInstanceOf(V1Failure);
    expect(result.error).toMatchObject({
      status: 503,
      code: 'sandbox_starting',
      options: {
        retryable: true,
        retryAfterSeconds: 2,
        details: { dispatched: false },
      },
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadWorkspaceForOwner).mockReset();
  vi.mocked(loadWorkspaceDeletionForOwner).mockReset();
  vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValue({
    deletionStartedAt: null,
    deletionCompletedAt: null,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('reading readiness without re-resolving ownership', () => {
  it('returns a running sandbox immediately without extra RPCs', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('running', control, summary('active'));
    await expect(requireReady(env, auth, handle, request())).resolves.toBe(handle);
    expect(assertWorkspaceEntitled).toHaveBeenCalledExactlyOnceWith(
      env,
      auth.principal,
      handle.runtime?.workspace ?? null
    );
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
    expect(control.wakeWorkspaceSandbox).not.toHaveBeenCalled();
    expect(loadWorkspaceDeletionForOwner).not.toHaveBeenCalled();
  });

  it('refreshes through the existing control stub after a wake without re-resolving ownership', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('stopped', control, summary('sleeping'));
    const ready = await requireReady(env, auth, handle, request());
    expect(ready.status).toBe('running');
    expect(assertWorkspaceEntitled).toHaveBeenCalledExactlyOnceWith(
      env,
      auth.principal,
      handle.runtime?.workspace ?? null
    );
    expect(control.wakeWorkspaceSandbox).toHaveBeenCalledOnce();
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledOnce();
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledExactlyOnceWith(
      env,
      auth.principal,
      workspaceId
    );
    expect(loadWorkspaceForOwner).not.toHaveBeenCalled();
    expect(getPgDb).not.toHaveBeenCalled();
    expect(hashToSandboxId).not.toHaveBeenCalled();
    expect(getV1WorkspaceControl).not.toHaveBeenCalled();
  });

  it('starts at 400ms, backs off, and clamps the final sleep to the wait deadline', async () => {
    vi.useFakeTimers();
    const control = makeControl(summary('starting'));
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(1)));

    await vi.advanceTimersByTimeAsync(399);
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(1);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
    // The second poll is inside the deletion-check interval, so it skips the origin read.
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(1);

    const result = await outcome;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        status: 503,
        code: 'sandbox_starting',
        options: {
          retryable: true,
          retryAfterSeconds: 2,
          details: { dispatched: false },
        },
      });
    }
    expect(getPgDb).not.toHaveBeenCalled();
    expect(hashToSandboxId).not.toHaveBeenCalled();
    expect(getV1WorkspaceControl).not.toHaveBeenCalled();
  });

  it('refuses an unentitled stopped sandbox without waking it', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('stopped', control, summary('sleeping'));
    vi.mocked(assertWorkspaceEntitled).mockRejectedValueOnce(
      new V1Failure(403, 'byoc_or_paid_compute_required', 'Compute entitlement is required')
    );
    await expect(requireReady(env, auth, handle, request())).rejects.toMatchObject({
      status: 403,
      code: 'byoc_or_paid_compute_required',
    });
    expect(assertWorkspaceEntitled).toHaveBeenCalledOnce();
    expect(control.wakeWorkspaceSandbox).not.toHaveBeenCalled();
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it('caps polling RPCs during a 20 second wait', async () => {
    vi.useFakeTimers();
    const control = makeControl(summary('starting'));
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(20)));

    await vi.advanceTimersByTimeAsync(20_000);
    const result = await outcome;
    expect(result.ok).toBe(false);
    // Backoff (400, 800, 1600, then 2000 capped) yields twelve reads, not fifty fixed ticks.
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(12);
    // Deletion intent is checked on the first poll and at most every four seconds.
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(5);
    expect(vi.mocked(loadWorkspaceDeletionForOwner).mock.calls.length).toBeLessThan(
      control.getV1WorkspaceSummary.mock.calls.length
    );
    expect(loadWorkspaceForOwner).not.toHaveBeenCalled();
    expect(getPgDb).not.toHaveBeenCalled();
  });

  it('keeps polling transient summary failures for a non-factory caller until recovery', async () => {
    vi.useFakeTimers();
    const control = makeControl();
    control.getV1WorkspaceSummary
      .mockRejectedValueOnce(new Error('Durable Object unavailable'))
      .mockResolvedValueOnce(summary('active'));
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(1)));

    await vi.advanceTimersByTimeAsync(1000);
    const result = await outcome;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.status).toBe('running');
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(2);
    expect(loadWorkspaceForOwner).not.toHaveBeenCalled();
  });

  it('reports a failed start observed during polling with its bounded reason', async () => {
    vi.useFakeTimers();
    const control = makeControl(
      summary('error', {
        lastError: 'repository_access_denied',
        spec: spec({ repositories: [] }),
      })
    );
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(1)));

    await vi.advanceTimersByTimeAsync(1000);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        status: 409,
        code: 'sandbox_start_failed',
        options: { retryable: false, details: { reason: 'repository_access_denied' } },
      });
    }
  });

  it('reports quota_exceeded observed during polling as 403 quota_exceeded', async () => {
    vi.useFakeTimers();
    const control = makeControl(summary('sleeping', { lastError: 'quota_exceeded' }));
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(1)));

    await vi.advanceTimersByTimeAsync(1000);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ status: 403, code: 'quota_exceeded' });
    }
  });
});

describe('request abort propagation and bounded readiness refresh', () => {
  it('rejects a pre-aborted request before entitlement, wake, or refresh even when running', async () => {
    const controller = new AbortController();
    controller.abort();
    const control = makeControl(summary('active'));
    const running = makeHandle('running', control, summary('active'));
    const runningResult = await settle(
      requireReady(env, auth, running, request(undefined, controller.signal))
    );
    expectRequestAborted(runningResult);
    expect(assertWorkspaceEntitled).not.toHaveBeenCalled();
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();

    const stopped = makeHandle('stopped', control, summary('sleeping'));
    const stoppedResult = await settle(
      requireReady(env, auth, stopped, request(undefined, controller.signal))
    );
    expectRequestAborted(stoppedResult);
    expect(control.wakeWorkspaceSandbox).not.toHaveBeenCalled();
    expect(loadWorkspaceDeletionForOwner).not.toHaveBeenCalled();
  });

  it('aborts during the first backoff sleep without polling or leaving timers active', async () => {
    vi.useFakeTimers();
    const control = makeControl(summary('starting'));
    const handle = makeHandle('starting', control, summary('starting'));
    const controller = new AbortController();
    const outcome = settle(requireReady(env, auth, handle, request(5, controller.signal)));

    await vi.advanceTimersByTimeAsync(200);
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await outcome;

    expectRequestAborted(result);
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it('aborts while entitlement is pending and ignores the late resolution', async () => {
    vi.useFakeTimers();
    let resolveEntitlement!: () => void;
    vi.mocked(assertWorkspaceEntitled).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveEntitlement = resolve;
        })
    );
    const control = makeControl(summary('active'));
    const handle = makeHandle('running', control, summary('active'));
    const controller = new AbortController();
    const outcome = settle(requireReady(env, auth, handle, request(undefined, controller.signal)));

    await flushMicrotasks();
    expect(assertWorkspaceEntitled).toHaveBeenCalledOnce();
    controller.abort();
    const result = await outcome;

    expectRequestAborted(result);
    resolveEntitlement();
    await flushMicrotasks();
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it('aborts while wake is pending and ignores the late wake resolution', async () => {
    vi.useFakeTimers();
    let resolveWake!: (value: { preparing: boolean }) => void;
    const control = makeControl(summary('active'));
    control.wakeWorkspaceSandbox.mockImplementationOnce(
      () =>
        new Promise<{ preparing: boolean }>(resolve => {
          resolveWake = resolve;
        })
    );
    const handle = makeHandle('stopped', control, summary('sleeping'));
    const controller = new AbortController();
    const outcome = settle(requireReady(env, auth, handle, request(5, controller.signal)));

    await flushMicrotasks();
    expect(control.wakeWorkspaceSandbox).toHaveBeenCalledOnce();
    controller.abort();
    const result = await outcome;

    expectRequestAborted(result);
    resolveWake({ preparing: false });
    await flushMicrotasks();
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it('aborts mid-refresh and ignores the late readiness response', async () => {
    vi.useFakeTimers();
    let resolveSummary!: (value: ReturnType<typeof summary>) => void;
    const control = makeControl();
    control.getV1WorkspaceSummary.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof summary>>(resolve => {
          resolveSummary = resolve;
        })
    );
    const handle = makeHandle('starting', control, summary('starting'));
    const controller = new AbortController();
    const outcome = settle(requireReady(env, auth, handle, request(5, controller.signal)));

    await vi.advanceTimersByTimeAsync(400);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledOnce();
    controller.abort();
    resolveSummary(summary('active'));
    const result = await outcome;

    expectRequestAborted(result);
  });

  it('aborts during the deletion read before issuing the summary RPC', async () => {
    vi.useFakeTimers();
    let resolveDeletion!: (value: {
      deletionStartedAt: string | null;
      deletionCompletedAt: string | null;
    }) => void;
    vi.mocked(loadWorkspaceDeletionForOwner).mockImplementationOnce(
      () =>
        new Promise<{
          deletionStartedAt: string | null;
          deletionCompletedAt: string | null;
        }>(resolve => {
          resolveDeletion = resolve;
        })
    );
    const control = makeControl(summary('active'));
    const handle = makeHandle('starting', control, summary('starting'));
    const controller = new AbortController();
    const outcome = settle(requireReady(env, auth, handle, request(5, controller.signal)));

    await vi.advanceTimersByTimeAsync(400);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledOnce();
    controller.abort();
    resolveDeletion({ deletionStartedAt: null, deletionCompletedAt: null });
    const result = await outcome;

    expectRequestAborted(result);
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it('bounds a stalled refresh to the remaining Prefer: wait deadline', async () => {
    vi.useFakeTimers();
    let resolveSummary!: (value: ReturnType<typeof summary>) => void;
    const control = makeControl();
    control.getV1WorkspaceSummary.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof summary>>(resolve => {
          resolveSummary = resolve;
        })
    );
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(1)));

    await vi.advanceTimersByTimeAsync(400);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(600);
    resolveSummary(summary('active'));
    const result = await outcome;

    expectSandboxStarting(result);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledOnce();
  });

  it('bounds a stalled final refresh clamped to the wait deadline', async () => {
    vi.useFakeTimers();
    let resolveFinal!: (value: ReturnType<typeof summary>) => void;
    const control = makeControl();
    control.getV1WorkspaceSummary.mockResolvedValueOnce(summary('starting')).mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof summary>>(resolve => {
          resolveFinal = resolve;
        })
    );
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(1)));

    await vi.advanceTimersByTimeAsync(400);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    resolveFinal(summary('active'));
    const result = await outcome;

    expectSandboxStarting(result);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
  });

  it('recovers on a later poll after a stalled refresh times out within a 20 second wait', async () => {
    vi.useFakeTimers();
    let resolveStalled!: (value: ReturnType<typeof summary>) => void;
    const control = makeControl();
    control.getV1WorkspaceSummary
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof summary>>(resolve => {
            resolveStalled = resolve;
          })
      )
      .mockResolvedValueOnce(summary('active'));
    const handle = makeHandle('starting', control, summary('starting'));
    const outcome = settle(requireReady(env, auth, handle, request(20)));

    await vi.advanceTimersByTimeAsync(400);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(800);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
    const result = await outcome;

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.status).toBe('running');
    resolveStalled(summary('starting'));
    await flushMicrotasks();
  });

  it('bounds a stalled post-wake refresh without Prefer: wait', async () => {
    vi.useFakeTimers();
    let resolveSummary!: (value: ReturnType<typeof summary>) => void;
    const control = makeControl();
    control.getV1WorkspaceSummary.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof summary>>(resolve => {
          resolveSummary = resolve;
        })
    );
    const handle = makeHandle('stopped', control, summary('sleeping'));
    let settled = false;
    const outcome = requireReady(env, auth, handle, request()).then(
      value => {
        settled = true;
        return { ok: true as const, value };
      },
      error => {
        settled = true;
        return { ok: false as const, error };
      }
    );

    await flushMicrotasks();
    expect(control.wakeWorkspaceSandbox).toHaveBeenCalledOnce();
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    resolveSummary(summary('active'));
    const result = await outcome;

    expectSandboxStarting(result);
  });

  it('clamps a stalled post-wake refresh to the Prefer: wait deadline', async () => {
    vi.useFakeTimers();
    let resolveSummary!: (value: ReturnType<typeof summary>) => void;
    const control = makeControl();
    control.getV1WorkspaceSummary.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof summary>>(resolve => {
          resolveSummary = resolve;
        })
    );
    const handle = makeHandle('stopped', control, summary('sleeping'));
    let settled = false;
    const outcome = requireReady(env, auth, handle, request(1)).then(
      value => {
        settled = true;
        return { ok: true as const, value };
      },
      error => {
        settled = true;
        return { ok: false as const, error };
      }
    );

    await flushMicrotasks();
    expect(control.wakeWorkspaceSandbox).toHaveBeenCalledOnce();
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    resolveSummary(summary('active'));
    const result = await outcome;

    expectSandboxStarting(result);
  });

  it('formats an aborted request failure with the ClientClosed 499 error kind', async () => {
    const failure = new V1Failure(499, 'request_aborted', 'The request was aborted', {
      retryable: false,
      details: { dispatched: false },
    });
    const response = failure.response();
    expect(response.status).toBe(499);
    await expect(response.json()).resolves.toEqual({
      error: {
        kind: 'ClientClosed',
        code: 'request_aborted',
        message: 'The request was aborted',
        retryable: false,
        details: { dispatched: false },
      },
    });
  });
});

describe('refreshSandbox identity and factory invariants', () => {
  it('rejects a summary whose workspace identity does not match the handle', async () => {
    const control = makeControl(
      summary('active', {
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000002',
      })
    );
    const handle = makeHandle('starting', control);
    await expect(refreshSandbox(env, auth, handle)).rejects.toMatchObject({
      status: 403,
      code: 'workspace_not_programmable',
    });
  });

  it('fails a factory caller with 503 on an unreadable summary', async () => {
    const control = makeControl();
    control.getV1WorkspaceSummary.mockRejectedValue(new Error('offline'));
    const handle = makeHandle('starting', control);
    await expect(
      refreshSandbox(env, { ...auth, factory } as unknown as V1Auth, handle)
    ).rejects.toMatchObject({ status: 503, code: 'workspace_unavailable' });
  });

  it('checks the factory grant before reporting a deleted summary', async () => {
    const deleted = summary('active', { desiredState: 'deleted' });
    const control = makeControl(deleted);
    const handle = makeHandle('starting', control);
    await expect(
      refreshSandbox(env, { ...auth, factory } as unknown as V1Auth, handle)
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('fails fast with workspace_deleting when the DO summary says deleted', async () => {
    const control = makeControl(summary('active', { desiredState: 'deleted' }));
    const handle = makeHandle('starting', control);
    await expect(refreshSandbox(env, auth, handle)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_deleting',
    });
  });

  it('preserves the factory grant check and deleted fail-fast for a matching grant', async () => {
    const grantSpec = spec({
      factoryGrantId: factory.grantId,
      owner: { userId: 'user-1', orgId },
      payer: { type: 'org', id: orgId },
    });
    const active = summary('active', { spec: grantSpec });
    const control = makeControl(active);
    const handle = makeHandle('starting', control);
    handle.row.orgId = orgId;
    const factoryAuth = { ...auth, factory } as unknown as V1Auth;
    await expect(refreshSandbox(env, factoryAuth, handle)).resolves.toMatchObject({
      status: 'running',
    });
    control.getV1WorkspaceSummary.mockResolvedValue(
      summary('active', { spec: grantSpec, desiredState: 'deleted' })
    );
    await expect(refreshSandbox(env, factoryAuth, handle)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_deleting',
    });
  });
});

describe('deletion intent recorded outside the workspace DO', () => {
  it('rejects a refresh that would otherwise return a running handle', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('starting', control);
    vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValueOnce({
      deletionStartedAt: '2026-12-18T00:00:00.000Z',
      deletionCompletedAt: null,
    });
    await expect(refreshSandbox(env, auth, handle)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_deleting',
    });
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it('answers not found once a deletion started outside the workspace DO completed', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('starting', control);
    vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValueOnce({
      deletionStartedAt: '2026-12-18T00:00:00.000Z',
      deletionCompletedAt: '2026-12-18T00:01:00.000Z',
    });
    await expect(refreshSandbox(env, auth, handle)).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it('refuses the post-wake refresh once the worktree deletion starts', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('stopped', control, summary('sleeping'));
    vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValue({
      deletionStartedAt: '2026-12-18T00:00:00.000Z',
      deletionCompletedAt: null,
    });
    await expect(requireReady(env, auth, handle, request())).rejects.toMatchObject({
      status: 409,
      code: 'workspace_deleting',
    });
    expect(control.wakeWorkspaceSandbox).toHaveBeenCalledOnce();
  });

  it('detects an out-of-band deletion at the next scheduled check', async () => {
    vi.useFakeTimers();
    const control = makeControl(summary('starting'));
    const handle = makeHandle('starting', control, summary('starting'));
    vi.mocked(loadWorkspaceDeletionForOwner)
      .mockResolvedValueOnce({ deletionStartedAt: null, deletionCompletedAt: null })
      .mockResolvedValue({
        deletionStartedAt: '2026-12-18T00:00:00.000Z',
        deletionCompletedAt: null,
      });
    const outcome = settle(requireReady(env, auth, handle, request(20)));

    await vi.advanceTimersByTimeAsync(2_800);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(3);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await outcome;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ status: 409, code: 'workspace_deleting' });
    }
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(2);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(3);
  });

  it('detects deletion started immediately before a throttled poll reports readiness', async () => {
    vi.useFakeTimers();
    const control = makeControl();
    control.getV1WorkspaceSummary
      .mockResolvedValueOnce(summary('starting'))
      .mockResolvedValueOnce(summary('active'));
    const handle = makeHandle('starting', control, summary('starting'));
    vi.mocked(loadWorkspaceDeletionForOwner)
      .mockResolvedValueOnce({ deletionStartedAt: null, deletionCompletedAt: null })
      .mockResolvedValue({
        deletionStartedAt: '2026-12-18T00:00:00.000Z',
        deletionCompletedAt: null,
      });
    const outcome = settle(requireReady(env, auth, handle, request(20)));

    await vi.advanceTimersByTimeAsync(1_200);
    const result = await outcome;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ status: 409, code: 'workspace_deleting' });
    }
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(2);
  });

  it('answers not found when the owner-scoped deletion row is missing', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('starting', control);
    vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValueOnce(null);
    await expect(refreshSandbox(env, auth, handle)).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
  });

  it.each(['missing', 'completed'] as const)(
    'rechecks a %s deletion row before returning readiness on a throttled poll',
    async kind => {
      vi.useFakeTimers();
      const control = makeControl();
      control.getV1WorkspaceSummary
        .mockResolvedValueOnce(summary('starting'))
        .mockResolvedValueOnce(summary('active'));
      const handle = makeHandle('starting', control, summary('starting'));
      const row =
        kind === 'missing'
          ? null
          : {
              deletionStartedAt: '2026-12-18T00:00:00.000Z',
              deletionCompletedAt: '2026-12-18T00:01:00.000Z',
            };
      vi.mocked(loadWorkspaceDeletionForOwner)
        .mockResolvedValueOnce({ deletionStartedAt: null, deletionCompletedAt: null })
        .mockResolvedValueOnce(row);
      const outcome = settle(requireReady(env, auth, handle, request(20)));

      await vi.advanceTimersByTimeAsync(1_200);
      const result = await outcome;

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatchObject({ status: 404, code: 'not_found' });
      }
      expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
      expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(2);
    }
  );

  it('checks the factory grant before a throttled pre-dispatch deletion read', async () => {
    vi.useFakeTimers();
    const grantSpec = spec({
      factoryGrantId: factory.grantId,
      owner: { userId: 'user-1', orgId },
      payer: { type: 'org', id: orgId },
    });
    const control = makeControl();
    control.getV1WorkspaceSummary
      .mockResolvedValueOnce(summary('starting', { spec: grantSpec }))
      .mockResolvedValueOnce(
        summary('active', {
          spec: spec({
            factoryGrantId: 'other-grant',
            owner: { userId: 'user-1', orgId },
            payer: { type: 'org', id: orgId },
          }),
        })
      );
    const handle = makeHandle('starting', control, summary('starting'));
    handle.row.orgId = orgId;
    vi.mocked(loadWorkspaceDeletionForOwner)
      .mockResolvedValueOnce({ deletionStartedAt: null, deletionCompletedAt: null })
      .mockResolvedValue({
        deletionStartedAt: '2026-12-18T00:00:00.000Z',
        deletionCompletedAt: null,
      });
    const outcome = settle(
      requireReady(env, { ...auth, factory } as unknown as V1Auth, handle, request(20))
    );

    await vi.advanceTimersByTimeAsync(1_200);
    const result = await outcome;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ status: 404, code: 'not_found' });
    }
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(1);
  });

  it('rechecks deletion intent before a matching factory grant reports readiness', async () => {
    vi.useFakeTimers();
    const grantSpec = spec({
      factoryGrantId: factory.grantId,
      owner: { userId: 'user-1', orgId },
      payer: { type: 'org', id: orgId },
    });
    const control = makeControl();
    control.getV1WorkspaceSummary
      .mockResolvedValueOnce(summary('starting', { spec: grantSpec }))
      .mockResolvedValueOnce(summary('active', { spec: grantSpec }));
    const handle = makeHandle('starting', control, summary('starting'));
    handle.row.orgId = orgId;
    vi.mocked(loadWorkspaceDeletionForOwner)
      .mockResolvedValueOnce({ deletionStartedAt: null, deletionCompletedAt: null })
      .mockResolvedValueOnce({
        deletionStartedAt: '2026-12-18T00:00:00.000Z',
        deletionCompletedAt: null,
      });
    const outcome = settle(
      requireReady(env, { ...auth, factory } as unknown as V1Auth, handle, request(20))
    );

    await vi.advanceTimersByTimeAsync(1_200);
    const result = await outcome;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ status: 409, code: 'workspace_deleting' });
    }
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(2);
  });

  it('does not advance the deletion throttle after a timed-out refresh', async () => {
    vi.useFakeTimers();
    let resolveFirstDeletion!: (value: {
      deletionStartedAt: string | null;
      deletionCompletedAt: string | null;
    }) => void;
    vi.mocked(loadWorkspaceDeletionForOwner)
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirstDeletion = resolve;
          })
      )
      .mockResolvedValue({ deletionStartedAt: null, deletionCompletedAt: null });
    const control = makeControl(summary('starting'));
    const handle = makeHandle('starting', control, summary('starting'));
    const controller = new AbortController();
    const outcome = settle(requireReady(env, auth, handle, request(20, controller.signal)));

    await vi.advanceTimersByTimeAsync(400);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(800);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(2);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(1);
    controller.abort();
    const result = await outcome;

    expectRequestAborted(result);
    resolveFirstDeletion({ deletionStartedAt: null, deletionCompletedAt: null });
    await flushMicrotasks();
  });

  it('aborts during a pre-dispatch deletion read without returning readiness', async () => {
    vi.useFakeTimers();
    let resolveFresh!: (value: {
      deletionStartedAt: string | null;
      deletionCompletedAt: string | null;
    }) => void;
    vi.mocked(loadWorkspaceDeletionForOwner)
      .mockResolvedValueOnce({ deletionStartedAt: null, deletionCompletedAt: null })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFresh = resolve;
          })
      );
    const control = makeControl();
    control.getV1WorkspaceSummary
      .mockResolvedValueOnce(summary('starting'))
      .mockResolvedValueOnce(summary('active'));
    const handle = makeHandle('starting', control, summary('starting'));
    const controller = new AbortController();
    const outcome = settle(requireReady(env, auth, handle, request(20, controller.signal)));

    await vi.advanceTimersByTimeAsync(1_200);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);
    expect(loadWorkspaceDeletionForOwner).toHaveBeenCalledTimes(2);
    controller.abort();
    resolveFresh({ deletionStartedAt: null, deletionCompletedAt: null });
    const result = await outcome;

    expectRequestAborted(result);
  });

  it('refuses a Prefer: wait poll once the worktree deletion starts', async () => {
    vi.useFakeTimers();
    const control = makeControl(summary('starting'));
    const handle = makeHandle('starting', control, summary('starting'));
    vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValue({
      deletionStartedAt: '2026-12-18T00:00:00.000Z',
      deletionCompletedAt: null,
    });
    const outcome = settle(requireReady(env, auth, handle, request(1)));
    await vi.advanceTimersByTimeAsync(400);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ status: 409, code: 'workspace_deleting' });
    }
  });

  it('lets a factory caller with a mismatched grant see not found before the deletion intent', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('starting', control);
    vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValueOnce({
      deletionStartedAt: '2026-12-18T00:00:00.000Z',
      deletionCompletedAt: null,
    });
    await expect(
      refreshSandbox(env, { ...auth, factory } as unknown as V1Auth, handle)
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('lets a factory caller with a matching grant see workspace_deleting from the deletion intent', async () => {
    const grantSpec = spec({
      factoryGrantId: factory.grantId,
      owner: { userId: 'user-1', orgId },
      payer: { type: 'org', id: orgId },
    });
    const control = makeControl(summary('active', { spec: grantSpec }));
    const handle = makeHandle('starting', control);
    handle.row.orgId = orgId;
    vi.mocked(loadWorkspaceDeletionForOwner).mockResolvedValueOnce({
      deletionStartedAt: '2026-12-18T00:00:00.000Z',
      deletionCompletedAt: null,
    });
    await expect(
      refreshSandbox(env, { ...auth, factory } as unknown as V1Auth, handle)
    ).rejects.toMatchObject({ status: 409, code: 'workspace_deleting' });
  });
});

describe('controlError refusal status mapping', () => {
  it.each([
    ['workspace_not_ready', 409, 'workspace_not_ready'],
    ['capacity', 429, 'capacity'],
    ['not_ready', 409, 'sandbox_not_running'],
    ['sandbox_not_running', 409, 'sandbox_not_running'],
    ['quota_exceeded', 403, 'quota_exceeded'],
    ['container_limit_reached', 403, 'quota_exceeded'],
    ['invalid_path', 400, 'invalid_path'],
    ['payload_too_large', 413, 'payload_too_large'],
    ['not_found', 404, 'not_found'],
    ['idempotency_conflict', 409, 'idempotency_conflict'],
    ['conflict', 409, 'conflict'],
    ['idempotency_in_progress', 409, 'idempotency_in_progress'],
  ] as const)('maps %s to HTTP %i as %s', (code, status, expectedCode) => {
    const failure = controlError({ code, message: 'refused', retryable: false });
    expect(failure).toMatchObject({ status, code: expectedCode });
  });

  it('derives every shared refusal status and retryability from the table', () => {
    const refusals = CONTROL_REFUSALS as unknown as Record<string, ControlRefusal>;
    for (const code of Object.keys(refusals)) {
      const original = refusals[code];
      const mutatedPreservesRetryable = !original.preservesRetryable;
      refusals[code] = { status: 599, preservesRetryable: mutatedPreservesRetryable };
      try {
        const failure = controlError({ code, message: 'refused', retryable: true });
        expect(failure.status).toBe(599);
        expect(failure.code).toBe(code === 'not_ready' ? 'sandbox_not_running' : code);
        expect(failure.options.retryable).toBe(mutatedPreservesRetryable ? true : undefined);
      } finally {
        refusals[code] = original;
      }
    }
  });

  it('couples each refusal code retryability to its shared table entry', () => {
    for (const [code, entry] of Object.entries(CONTROL_REFUSALS)) {
      expect(controlRefusal(code)).toEqual(entry);
      expect(CONTROL_REFUSAL_STATUS[code]).toBe(entry.status);
      expect(controlRefusalStatus(code)).toBe(entry.status);
      for (const retryable of [false, true]) {
        const failure = controlError({ code, message: 'refused', retryable });
        expect(failure.options.retryable).toBe(entry.preservesRetryable ? retryable : undefined);
      }
    }
  });

  it('does not resolve inherited Object.prototype keys as refusal statuses', () => {
    for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(controlRefusal(code)).toBeUndefined();
      expect(controlRefusalStatus(code)).toBeUndefined();
      expect(controlError({ code, message: 'refused', retryable: false })).toMatchObject({
        status: 400,
        code,
      });
      expect(controlError({ code, message: 'later', retryable: true })).toMatchObject({
        status: 503,
        code,
      });
    }
  });

  it('preserves retryable on mapped refusals and falls back for unmapped codes', () => {
    const capacity = controlError({ code: 'capacity', message: 'busy', retryable: true });
    expect(capacity).toMatchObject({ status: 429, options: { retryable: true } });

    const retryable = controlError({ code: 'unknown_failure', message: 'later', retryable: true });
    expect(retryable).toMatchObject({
      status: 503,
      code: 'unknown_failure',
      options: { retryable: true, retryAfterSeconds: 2 },
    });

    const terminal = controlError({ code: 'unknown_failure', message: 'never', retryable: false });
    expect(terminal).toMatchObject({ status: 400, code: 'unknown_failure' });
  });
});
