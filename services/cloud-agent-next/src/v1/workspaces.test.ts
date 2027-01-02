import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type * as WorktreeDeletionModule from '../router/handlers/worktree-deletion.js';
import type * as AdmissionModule from './admission.js';
import type * as SandboxLayersModule from './sandbox-layers.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import type { V1WorkspaceSummary } from './workspace-peer.js';
import {
  deleteSandbox,
  requireSandbox,
  sandboxInfo,
  workspaceSpecFor,
  requireRunning,
  startOutcome,
  startSandbox,
  type SandboxHandle,
} from './workspaces.js';
import {
  deleteWorktreeResources,
  WORKTREE_DELETION_PENDING,
} from '../router/handlers/worktree-deletion.js';
import { loadWorkspaceForOwner } from './admission.js';
import { resolveSandboxLayers, type SandboxLayers } from './sandbox-layers.js';

vi.mock('../router/handlers/worktree-deletion.js', async importOriginal => ({
  ...(await importOriginal<typeof WorktreeDeletionModule>()),
  deleteWorktreeResources: vi.fn(),
}));

vi.mock('./admission.js', async importOriginal => ({
  ...(await importOriginal<typeof AdmissionModule>()),
  loadWorkspaceForOwner: vi.fn(),
}));

vi.mock('./sandbox-layers.js', async importOriginal => ({
  ...(await importOriginal<typeof SandboxLayersModule>()),
  resolveSandboxLayers: vi.fn(),
}));

const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001';
const auth = { principal: { userId: 'user-1', orgId: null }, token: 'token' } as V1Auth;
const env = {} as Env;

function handle(status: SandboxHandle['status'], lastError: string | null = null): SandboxHandle {
  const workspace = {
    workspaceId,
    contract: 'sandbox_v1',
    spec: {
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
      environmentSetupCommandCount: 0,
      environmentId: null,
      profileId: null,
      label: null,
      idleTimeoutMs: null,
    },
    lastError,
  } as WorkspaceSpecRecord;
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
    control: {} as SandboxHandle['control'],
    status,
    sandboxId: 'ses' as SandboxHandle['sandboxId'],
    runtime: { status: 'sleeping', workspace } as V1WorkspaceSummary,
    summaryUnavailable: false,
  };
}

function refusal(current: SandboxHandle): unknown {
  try {
    startOutcome(current);
  } catch (error) {
    return error;
  }
  throw new Error('Expected a refusal');
}

function deletingHandle(deletionStartedAt: string | null) {
  const base = handle('stopped');
  const deleteWorkspaceSandbox = vi.fn(async () => ({
    deleted: true as const,
    cleanup: 'complete' as const,
  }));
  return {
    handle: {
      ...base,
      row: { ...base.row, deletionStartedAt },
      control: { deleteWorkspaceSandbox } as unknown as SandboxHandle['control'],
    },
    deleteWorkspaceSandbox,
  };
}

function pendingJournal(): TRPCError {
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Worktree deletion is incomplete; retry the same worktree',
    cause: {
      error: WORKTREE_DELETION_PENDING,
      message: 'Worktree deletion is incomplete; retry the same worktree',
      retryable: true,
    },
  });
}

function intentRow(deletionStartedAt: string | null) {
  return { deletionStartedAt } as unknown as Awaited<ReturnType<typeof loadWorkspaceForOwner>>;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadWorkspaceForOwner).mockResolvedValue(
    null as unknown as Awaited<ReturnType<typeof loadWorkspaceForOwner>>
  );
});

describe('a mutation on a sandbox that is not running', () => {
  const thrown = (current: SandboxHandle) => {
    try {
      requireRunning(current);
    } catch (error) {
      return error;
    }
    return null;
  };

  it('answers a final start failure as not retryable on every later request', () => {
    expect(thrown(handle('failed', 'repository_access_denied'))).toMatchObject({
      status: 409,
      code: 'sandbox_not_running',
      options: { retryable: false },
    });
  });

  it('keeps a transient start failure and a stopped sandbox retryable', () => {
    expect(thrown(handle('failed', 'provider_admission_failed'))).toMatchObject({
      options: { retryable: true },
    });
    expect(thrown(handle('stopped'))).toMatchObject({ options: { retryable: true } });
  });
});

describe('the one readiness outcome of a start attempt', () => {
  it('dispatches to compute that is already ready', () => {
    const ready = handle('running');
    expect(startOutcome(ready)).toBe(ready);
  });

  it('reports the bounded public reason of a failed start instead of a generic retry', () => {
    expect(refusal(handle('failed', 'provider_admission_failed'))).toMatchObject({
      status: 409,
      code: 'sandbox_start_failed',
      options: {
        retryable: true,
        details: { reason: 'provider_admission_failed' },
      },
    });
  });

  it('reports a repository access refusal as final, with no retry delay', () => {
    const error = refusal(handle('failed', 'repository_access_denied'));
    expect(error).toMatchObject({
      status: 409,
      code: 'sandbox_start_failed',
      options: { retryable: false, details: { reason: 'repository_access_denied' } },
    });
    expect(error).not.toHaveProperty('options.retryAfterSeconds');
  });

  it('publishes a reason outside the known codes as prepare_failed, in the reason and the sandbox', () => {
    expect(refusal(handle('failed', 'clone refused: see https://example.test/x'))).toMatchObject({
      options: {
        details: {
          reason: 'prepare_failed',
          sandbox: { status: 'failed', errorCode: 'prepare_failed' },
        },
      },
    });
  });

  it('keeps a stopped or still-preparing workspace pending', () => {
    expect(startOutcome(handle('stopped'))).toBeNull();
    expect(startOutcome(handle('starting'))).toBeNull();
  });

  it('keeps the quota refusal for a stopped workspace over its quota', () => {
    expect(refusal(handle('stopped', 'quota_exceeded'))).toMatchObject({
      status: 403,
      code: 'quota_exceeded',
    });
  });
});

const environmentId = '44444444-4444-4444-8444-444444444444';

const environment = {
  environmentId,
  owner: { type: 'user' as const, id: 'user-1' },
  configurationRevision: 1,
  repository: { platform: 'github' as const, repoFullName: 'o/r' },
};

type PinnedSpecOverrides = {
  mode?: 'blank' | 'repository' | 'environment';
  environmentId?: string | null;
  profileId?: string | null;
};

function pinnedSpec(overrides: PinnedSpecOverrides = {}): WorkspaceSpecRecord['spec'] {
  return {
    mode: overrides.mode ?? 'environment',
    directory: '/workspace/app',
    owner: { userId: 'user-1', orgId: null },
    provider: 'kilo-managed',
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: 'user-1' },
    placement: {},
    repositories: [{ fullName: 'o/r', branch: 'main' }],
    environment,
    environmentSetupCommandCount: 0,
    environmentId: overrides.environmentId === undefined ? environmentId : overrides.environmentId,
    profileId: overrides.profileId === undefined ? null : overrides.profileId,
    label: null,
    idleTimeoutMs: null,
  };
}

describe('the sandbox projection', () => {
  it('reads the canonical idle timeout column and pinned environment over stale spec copies', () => {
    const base = handle('running');
    const workspace = base.runtime!.workspace!;
    const drifted = {
      ...workspace,
      idleTimeoutMs: 1_800_000,
      spec: {
        ...workspace.spec,
        idleTimeoutMs: 60_000,
        environment,
        environmentId: '00000000-0000-4000-8000-000000000009',
      },
    } as WorkspaceSpecRecord;
    expect(sandboxInfo(base.row, { ...base.runtime!, workspace: drifted })).toMatchObject({
      environmentId,
      idleTimeoutSeconds: 1800,
    });
  });

  it('falls back to legacy spec copies when the canonical copies are absent', () => {
    const base = handle('running');
    const workspace = base.runtime!.workspace!;
    const legacy = {
      ...workspace,
      idleTimeoutMs: null,
      spec: {
        ...workspace.spec,
        idleTimeoutMs: 600_000,
        environment: null,
        environmentId: 'legacy-environment',
      },
    } as WorkspaceSpecRecord;
    expect(sandboxInfo(base.row, { ...base.runtime!, workspace: legacy })).toMatchObject({
      environmentId: 'legacy-environment',
      idleTimeoutSeconds: 600,
    });
  });
});

function layers(): SandboxLayers {
  return {
    mode: 'environment',
    directory: '/workspace/app',
    provider: 'kilo-managed',
    allocation: 'cloudflare-containers-standard-3',
    binding: { kind: 'cloudflare-containers' },
    environment,
    environmentSetupCommandCount: 0,
    profileId: null,
    repositories: [{ fullName: 'o/r', branch: 'main' }],
    git: { url: 'https://github.com/o/r', platform: 'github' },
    roots: null,
    env: { API_URL: 'https://api.example.com' },
    networkSecrets: undefined,
    setupCommands: ['pnpm install'],
    startCommands: ['pnpm start'],
  };
}

it('persists placement without a duplicate provider field', () => {
  const spec = workspaceSpecFor({
    owner: { userId: 'user-1', orgId: null },
    label: null,
    idleTimeoutSeconds: 120,
    layers: { ...layers(), egressMode: 'allowlist', egressAllowlist: ['example.com'] },
  });
  expect(spec.provider).toBe('kilo-managed');
  expect(spec.placement).toEqual({ egressMode: 'allowlist', egressAllowlist: ['example.com'] });
  expect(spec.idleTimeoutMs).toBe(120_000);
});

it('conceals other sandboxes of the same user, tenant and repository from a Factory grant', async () => {
  const principal = { userId: 'user-1', orgId: crypto.randomUUID() };
  const factory = {
    grantId: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    repository: 'o/r',
    activationVersion: crypto.randomUUID(),
  };
  const spec = workspaceSpecFor({
    owner: principal,
    factoryGrantId: factory.grantId,
    label: null,
    idleTimeoutSeconds: undefined,
    layers: { ...layers(), mode: 'repository', environment: null },
  });
  expect(spec.payer).toEqual({ type: 'org', id: principal.orgId });
  const row = {
    ...handle('running').row,
    ...principal,
    worktreeId: workspaceId,
    deletionStartedAt: null,
    deletionCompletedAt: null,
  };
  vi.mocked(loadWorkspaceForOwner).mockResolvedValue({ ...row, readAt: new Date().toISOString() });
  const getV1WorkspaceSummary = async () => ({
    workspace: { workspaceId, contract: 'sandbox_v1', spec },
  });
  const worker = {
    SANDBOX_CONTROL: { getByName: () => ({ getV1WorkspaceSummary }) },
  } as unknown as Env;
  await expect(requireSandbox(worker, { principal, factory }, workspaceId)).resolves.toMatchObject({
    row,
  });
  for (const deletionStartedAt of [null, new Date().toISOString()]) {
    const visibleRow = { ...row, deletionStartedAt, readAt: new Date().toISOString() };
    vi.mocked(loadWorkspaceForOwner).mockResolvedValue(visibleRow);
    for (const action of ['use', 'cleanup'] as const) {
      for (const other of [{ grantId: crypto.randomUUID() }, { repository: 'o/other' }]) {
        await expect(
          requireSandbox(
            worker,
            { principal, factory: { ...factory, ...other } },
            workspaceId,
            action
          )
        ).rejects.toMatchObject({ status: 404, code: 'not_found', message: 'No such sandbox' });
      }
    }
    await expect(
      requireSandbox(worker, { principal, factory }, workspaceId, 'cleanup')
    ).resolves.toMatchObject({ row: visibleRow });
  }
  for (const caller of [{ principal, factory }, { principal }]) {
    await expect(requireSandbox(worker, caller, workspaceId)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_deleting',
    });
  }
  delete spec.factoryGrantId;
  await expect(requireSandbox(worker, { principal, factory }, workspaceId)).rejects.toMatchObject({
    status: 404,
  });
});

function startHandle(
  spec: WorkspaceSpecRecord['spec'],
  wake: ReturnType<typeof vi.fn>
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
    control: { wakeWorkspaceSandbox: wake } as unknown as SandboxHandle['control'],
    status: 'stopped',
    sandboxId: 'ses' as SandboxHandle['sandboxId'],
    runtime: {
      status: 'sleeping',
      workspace: {
        workspaceId,
        contract: 'sandbox_v1',
        harness: 'kilo2',
        origin: null,
        idleTimeoutMs: null,
        spec,
        prepareSpecJson: null,
        specRevision: 1,
        desiredState: 'ready',
        allocationGeneration: null,
        prepareAttempt: 0,
        prepareDeadlineAt: null,
        readyGeneration: null,
        setupExecutedGeneration: null,
        lastError: null,
        updatedAt: 0,
      },
    },
    summaryUnavailable: false,
  };
}

describe('starting a pinned environment or profile workspace', () => {
  const managedEnv = { SANDBOX_V1_MANAGED_COMPUTE_IDS: 'user-1' } as Env;

  beforeEach(() => {
    vi.mocked(resolveSandboxLayers).mockReset();
  });

  it('restores a layered workspace disk without reading the environment or profile', async () => {
    const wake = vi.fn(async () => ({ generation: 'generation-1', preparing: true }));

    await expect(startSandbox(managedEnv, auth, startHandle(pinnedSpec(), wake))).resolves.toEqual({
      generation: 'generation-1',
      status: 'starting',
    });

    // A verified disk restores from the persisted preparation, so an edited
    // environment or a deleted profile cannot block access to its files.
    expect(resolveSandboxLayers).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledExactlyOnceWith({});
  });

  it('rebuilds the preparation when the disk cannot restore', async () => {
    vi.mocked(resolveSandboxLayers).mockResolvedValue(layers());
    const wake = vi
      .fn()
      .mockResolvedValueOnce({
        generation: '',
        preparing: false,
        error: { code: 'credential_expired', message: 'Needs a credential', retryable: true },
      })
      .mockResolvedValueOnce({ generation: 'generation-2', preparing: true });

    await expect(startSandbox(managedEnv, auth, startHandle(pinnedSpec(), wake))).resolves.toEqual({
      generation: 'generation-2',
      status: 'starting',
    });

    expect(wake).toHaveBeenNthCalledWith(1, {});
    expect(resolveSandboxLayers).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        worktreeId: workspaceId,
        environmentId,
        placement: {
          provider: 'kilo-managed',
          allocation: 'cloudflare-containers-standard-3',
          binding: { kind: 'cloudflare-containers' },
        },
        repositories: [{ platform: 'github', fullName: 'o/r', branch: 'main' }],
      })
    );
    expect(wake).toHaveBeenNthCalledWith(2, {
      spec: expect.objectContaining({
        mode: 'environment',
        directory: '/workspace/app',
        env: { API_URL: 'https://api.example.com' },
        startCommands: ['pnpm start'],
        setupCommands: ['pnpm install'],
        branch: 'main',
      }),
      // The Sandbox DO issues the repository's placeholder; the Worker sends no Git token.
      credentials: { sessionId: `workspace_${workspaceId.slice('worktree_'.length)}` },
    });
  });

  it('rebuilds the preparation when a fresh disk needs the workspace layers', async () => {
    vi.mocked(resolveSandboxLayers).mockResolvedValue({
      ...layers(),
      networkSecrets: { SERVICE_TOKEN: { envelope: 'fixture-envelope' } },
    });
    const wake = vi
      .fn()
      .mockResolvedValueOnce({
        generation: '',
        preparing: false,
        error: {
          code: 'layers_required',
          message: 'Needs its layers',
          retryable: true,
        },
      })
      .mockResolvedValueOnce({ generation: 'generation-3', preparing: true });

    await expect(startSandbox(managedEnv, auth, startHandle(pinnedSpec(), wake))).resolves.toEqual({
      generation: 'generation-3',
      status: 'starting',
    });

    // The Durable Object decided that this allocation must prepare a fresh disk,
    // so the start rebuilds the environment and profile layers instead of
    // restarting without the variables and secrets they carry.
    expect(wake).toHaveBeenNthCalledWith(1, {});
    expect(resolveSandboxLayers).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenNthCalledWith(2, {
      spec: expect.objectContaining({
        env: { API_URL: 'https://api.example.com' },
        setupCommands: ['pnpm install'],
        startCommands: ['pnpm start'],
      }),
      credentials: {
        sessionId: `workspace_${workspaceId.slice('worktree_'.length)}`,
        networkSecrets: { SERVICE_TOKEN: { envelope: 'fixture-envelope' } },
      },
    });
  });

  it('clears the network secrets a profile dropped when it rebuilds the preparation', async () => {
    // The pinned profile no longer has a network secret, so the rebuilt layers carry none.
    vi.mocked(resolveSandboxLayers).mockResolvedValue(layers());
    const wake = vi
      .fn()
      .mockResolvedValueOnce({
        generation: '',
        preparing: false,
        error: { code: 'layers_required', message: 'Needs its layers', retryable: true },
      })
      .mockResolvedValueOnce({ generation: 'generation-4', preparing: true });

    await expect(startSandbox(managedEnv, auth, startHandle(pinnedSpec(), wake))).resolves.toEqual({
      generation: 'generation-4',
      status: 'starting',
    });

    // Credentials with no secrets make the Sandbox DO replace the old network-secret grants with
    // none. Without them, the alias of the dropped secret would stay usable.
    expect(wake).toHaveBeenNthCalledWith(2, {
      spec: expect.objectContaining({ env: { API_URL: 'https://api.example.com' } }),
      credentials: { sessionId: `workspace_${workspaceId.slice('worktree_'.length)}` },
    });
  });

  it('reports a credential refusal of a repository workspace without sending a Git token', async () => {
    const getTokenForRepo = vi.fn();
    const getCloudAgentAuthForRepo = vi.fn();
    const wake = vi.fn(async () => ({
      generation: '',
      preparing: false,
      error: { code: 'credential_expired', message: 'Needs a credential', retryable: true },
    }));
    const handle = startHandle({ ...pinnedSpec({ environmentId: null }), environment: null }, wake);

    await expect(
      startSandbox(
        {
          ...managedEnv,
          GIT_TOKEN_SERVICE: { getTokenForRepo, getCloudAgentAuthForRepo },
        } as unknown as Env,
        auth,
        handle
      )
    ).rejects.toMatchObject({ status: 409, code: 'credential_expired' });
    // The Sandbox DO issues the clone credential itself, so a retry with a Worker token is gone.
    expect(getTokenForRepo).not.toHaveBeenCalled();
    expect(getCloudAgentAuthForRepo).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledExactlyOnceWith({});
  });

  it('rebuilds a mixed-platform environment with each member platform', async () => {
    const mixedEnvironment = {
      environmentId,
      owner: { type: 'user' as const, id: 'user-1' },
      configurationRevision: 1,
      repositories: [
        {
          identity: { platform: 'github' as const, repoFullName: 'acme/web' },
          repoFullName: 'acme/web',
          leaf: 'web',
          branch: 'main',
        },
        {
          identity: {
            platform: 'gitlab' as const,
            cloneUrl: 'https://gitlab.example.com/acme/api',
          },
          repoFullName: 'acme/api',
          leaf: 'api',
          branch: 'main',
        },
      ],
    };
    const spec: WorkspaceSpecRecord['spec'] = {
      ...pinnedSpec(),
      repositories: [
        { fullName: 'acme/web', branch: 'main' },
        { fullName: 'acme/api', branch: 'main' },
      ],
      environment: mixedEnvironment,
    };
    vi.mocked(resolveSandboxLayers).mockResolvedValue({
      ...layers(),
      environment: mixedEnvironment,
      repositories: spec.repositories.map(repository => ({
        fullName: repository.fullName,
        branch: repository.branch ?? 'main',
      })),
    });
    const wake = vi
      .fn()
      .mockResolvedValueOnce({
        generation: '',
        preparing: false,
        error: { code: 'layers_required', message: 'Needs its layers', retryable: true },
      })
      .mockResolvedValueOnce({ generation: 'generation-4', preparing: true });

    await expect(startSandbox(managedEnv, auth, startHandle(spec, wake))).resolves.toEqual({
      generation: 'generation-4',
      status: 'starting',
    });

    // Each repository keeps its pinned member platform; using the launch
    // platform for all of them would refuse the GitLab member.
    expect(resolveSandboxLayers).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        repositories: [
          { platform: 'github', fullName: 'acme/web', branch: 'main' },
          { platform: 'gitlab', fullName: 'acme/api', branch: 'main' },
        ],
      })
    );
  });

  it('keeps the existing wake path for a plain sandbox', async () => {
    const wake = vi.fn(async () => ({ generation: 'generation-2', preparing: true }));
    const plain = pinnedSpec({ mode: 'repository', environmentId: null });

    await startSandbox(managedEnv, auth, startHandle(plain, wake));

    expect(resolveSandboxLayers).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledWith({});
  });
});

describe('the deferred sandbox delete', () => {
  it('answers a transient Durable Object failure as retryable on a first delete', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle(null);
    deleteWorkspaceSandbox.mockRejectedValueOnce(
      new Error('Durable Object is overloaded. Too many requests queued.')
    );

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
    expect(deleteWorktreeResources).not.toHaveBeenCalled();
  });

  it('answers the same transient Durable Object failure as retryable on a resumed delete', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle('2026-12-10T00:00:00.000Z');
    deleteWorkspaceSandbox.mockRejectedValueOnce(new Error('Network connection lost.'));

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
    expect(deleteWorktreeResources).not.toHaveBeenCalled();
  });

  it('keeps an owner or workspace mismatch terminal and never runs the journal', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle('2026-12-10T00:00:00.000Z');
    const mismatch = new Error('Sandbox owner mismatch');
    deleteWorkspaceSandbox.mockRejectedValueOnce(mismatch);

    await expect(deleteSandbox(env, auth, deleting)).rejects.toBe(mismatch);
    expect(deleteWorktreeResources).not.toHaveBeenCalled();
  });

  it('answers the deleting state for a pending journal with durable intent', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow('2026-12-10T00:00:00.000Z'));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());

    await expect(deleteSandbox(env, auth, deleting)).resolves.toBeUndefined();
    expect(deleteWorkspaceSandbox).toHaveBeenCalledExactlyOnceWith({
      workspaceId,
      kiloUserId: 'user-1',
    });
    expect(deleteWorkspaceSandbox.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deleteWorktreeResources).mock.invocationCallOrder[0] ?? 0
    );
  });

  it('reads durable intent from the reloaded row, not the loaded handle', async () => {
    // A first delete: the handle predates the journal, which records the intent during the call.
    const first = deletingHandle(null);
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow('2026-12-10T00:00:00.000Z'));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());
    await expect(deleteSandbox(env, auth, first.handle)).resolves.toBeUndefined();

    // A resumed delete whose stale handle says deleting, but whose reloaded row does not.
    const resumed = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow(null));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());
    await expect(deleteSandbox(env, auth, resumed.handle)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('answers a retryable refusal when the intent re-read fails', async () => {
    const { handle: deleting } = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(loadWorkspaceForOwner).mockRejectedValueOnce(new Error('Postgres unavailable'));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('propagates a journal tenant refusal unchanged', async () => {
    const { handle: deleting } = deletingHandle(null);
    const forbidden = new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(forbidden);

    await expect(deleteSandbox(env, auth, deleting)).rejects.toBe(forbidden);
  });

  it('answers a retryable refusal when the pending acceptance is unconfirmed', async () => {
    const { handle: deleting } = deletingHandle(null);
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow(null));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('answers a journal precondition refusal as a workspace conflict', async () => {
    const { handle: deleting } = deletingHandle(null);
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(
      new TRPCError({ code: 'PRECONDITION_FAILED', message: 'worktree_membership_changed' })
    );

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_conflict',
    });
  });
});
