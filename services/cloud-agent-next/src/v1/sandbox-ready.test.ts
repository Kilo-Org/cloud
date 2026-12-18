import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import { requireReady } from './sandbox-ready.js';
import { refreshSandbox, type SandboxHandle } from './workspaces.js';
import type * as WorkspacePeer from './workspace-peer.js';
import { getPgDb } from '../db/pg.js';
import { hashToSandboxId } from '../sandbox-id.js';
import { getV1WorkspaceControl } from './workspace-peer.js';

vi.mock('../db/pg.js', () => ({
  getPgDb: vi.fn(() => {
    throw new Error('Postgres must not be queried while polling readiness');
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

function request(waitSeconds?: number): Request {
  return new Request('https://example.test/v1/sandboxes', {
    headers: waitSeconds === undefined ? {} : { prefer: `wait=${waitSeconds}` },
  });
}

function settle<T>(promise: Promise<T>) {
  return promise.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('reading readiness without re-resolving ownership', () => {
  it('returns a running sandbox immediately without extra RPCs', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('running', control, summary('active'));
    await expect(requireReady(env, auth, handle, request())).resolves.toBe(handle);
    expect(control.getV1WorkspaceSummary).not.toHaveBeenCalled();
    expect(control.wakeWorkspaceSandbox).not.toHaveBeenCalled();
  });

  it('refreshes through the existing control stub after a wake and never touches Postgres', async () => {
    const control = makeControl(summary('active'));
    const handle = makeHandle('stopped', control, summary('sleeping'));
    const ready = await requireReady(env, auth, handle, request());
    expect(ready.status).toBe('running');
    expect(control.wakeWorkspaceSandbox).toHaveBeenCalledOnce();
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledOnce();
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
    await vi.advanceTimersByTimeAsync(600);
    expect(control.getV1WorkspaceSummary).toHaveBeenCalledTimes(2);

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

describe('refreshSandbox identity and factory invariants', () => {
  it('rejects a summary whose workspace identity does not match the handle', async () => {
    const control = makeControl(
      summary('active', {
        workspaceId: 'worktree_00000000-0000-4000-8000-000000000002',
      })
    );
    const handle = makeHandle('starting', control);
    await expect(refreshSandbox(handle, auth)).rejects.toMatchObject({
      status: 403,
      code: 'workspace_not_programmable',
    });
  });

  it('fails a factory caller with 503 on an unreadable summary', async () => {
    const control = makeControl();
    control.getV1WorkspaceSummary.mockRejectedValue(new Error('offline'));
    const handle = makeHandle('starting', control);
    await expect(
      refreshSandbox(handle, { ...auth, factory } as unknown as V1Auth)
    ).rejects.toMatchObject({ status: 503, code: 'workspace_unavailable' });
  });

  it('checks the factory grant before reporting a deleted summary', async () => {
    const deleted = summary('active', { desiredState: 'deleted' });
    const control = makeControl(deleted);
    const handle = makeHandle('starting', control);
    await expect(
      refreshSandbox(handle, { ...auth, factory } as unknown as V1Auth)
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('fails fast with workspace_deleting when the DO summary says deleted', async () => {
    const control = makeControl(summary('active', { desiredState: 'deleted' }));
    const handle = makeHandle('starting', control);
    await expect(refreshSandbox(handle, auth)).rejects.toMatchObject({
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
    await expect(refreshSandbox(handle, factoryAuth)).resolves.toMatchObject({
      status: 'running',
    });
    control.getV1WorkspaceSummary.mockResolvedValue(
      summary('active', { spec: grantSpec, desiredState: 'deleted' })
    );
    await expect(refreshSandbox(handle, factoryAuth)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_deleting',
    });
  });
});
