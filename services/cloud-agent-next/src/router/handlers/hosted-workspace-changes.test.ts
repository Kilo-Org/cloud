import type { CloudAgentWorkspaceSummary } from '@kilocode/session-ingest-contracts';
import type { WorktreeChangesSnapshot } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '../../types.js';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getDb: vi.fn(),
  hasOrganizationAccess: vi.fn(),
}));

vi.mock('../../sandbox-session/session-stub', () => ({
  getSandboxSessionStub: mocks.getSession,
}));
vi.mock('../../db/pg', () => ({ getPgDb: mocks.getDb }));
vi.mock('@kilocode/worker-utils', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, hasOrganizationAccess: mocks.hasOrganizationAccess };
});

import { router } from '../auth.js';
import {
  getHostedWorkspaceChangeFile,
  getHostedWorkspaceChanges,
  refreshHostedWorkspaceChanges,
} from './hosted-workspace-changes.js';

const userId = 'usr_owner';
const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111' as const;
const firstSession = 'workspace_11111111-1111-4111-8111-111111111111';
const secondSession = 'workspace_22222222-2222-4222-8222-222222222222';
const capturedAt = '2026-11-13T16:00:00.000Z';
const comparison = {
  baseRef: 'refs/remotes/origin/main',
  mergeBase: 'a'.repeat(40),
  head: 'b'.repeat(40),
};

function workspace(
  overrides: Partial<CloudAgentWorkspaceSummary> = {}
): CloudAgentWorkspaceSummary {
  return {
    workspaceId,
    userId,
    organizationId: null,
    name: null,
    repositoryProvider: 'github',
    gitUrl: 'https://github.com/Kilo-Org/cloud',
    gitBranch: 'feature/diffs',
    profileId: null,
    deletionState: 'active',
    created: 1_760_000_000_000,
    updated: 1_760_000_001_000,
    lastActivity: 1_760_000_002_000,
    sessions: [
      {
        kiloSessionId: 'ses_11111111111111111111111111',
        cloudAgentSessionId: firstSession,
        workspaceId,
        userId,
        organizationId: null,
        title: null,
        gitUrl: null,
        gitBranch: null,
        profileId: null,
        createdOnPlatform: 'cloud-agent-web',
        created: 1_760_000_000_000,
        updated: 1_760_000_001_000,
      },
      {
        kiloSessionId: 'ses_22222222222222222222222222',
        cloudAgentSessionId: secondSession,
        workspaceId,
        userId,
        organizationId: null,
        title: null,
        gitUrl: null,
        gitBranch: null,
        profileId: null,
        createdOnPlatform: 'cloud-agent-web',
        created: 1_760_000_000_000,
        updated: 1_760_000_001_000,
      },
    ],
    nextSessionCursor: null,
    ...overrides,
  };
}

function snapshot(
  files: WorktreeChangesSnapshot['files'],
  overrides: Partial<WorktreeChangesSnapshot> = {}
): WorktreeChangesSnapshot {
  return {
    schemaVersion: 2,
    revision: 7,
    capturedAt,
    comparison,
    files,
    truncated: false,
    ...overrides,
  };
}

function savedFile(
  path: string,
  overrides: Partial<WorktreeChangesSnapshot['files'][number]> = {}
): WorktreeChangesSnapshot['files'][number] {
  return {
    path,
    revision: 7,
    status: 'modified',
    additions: 1,
    deletions: 1,
    tracked: true,
    binary: false,
    countsComplete: true,
    ...overrides,
  };
}

function statesFor(files: WorktreeChangesSnapshot['files']) {
  return files.map(file => ({
    path: file.path,
    ...(file.scope === undefined ? {} : { scope: file.scope }),
    revision: file.revision,
    diff: { status: 'available' as const },
    content: { status: 'available' as const, source: 'current' as const },
  }));
}

function stub(overrides: Record<string, unknown> = {}) {
  return {
    getWorktreeChangeStates: vi.fn().mockResolvedValue({ snapshot: null, states: [] }),
    getWorktreeFile: vi.fn(),
    refreshWorktreeChanges: vi.fn(),
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

function sessionWithId(cloudAgentSessionId: string, index: number) {
  return {
    ...workspace().sessions[0]!,
    kiloSessionId: `ses_sibling_${index}`,
    cloudAgentSessionId,
  };
}

function fixture(
  options: {
    workspace?: CloudAgentWorkspaceSummary | null;
    stubs?: Record<string, ReturnType<typeof stub>>;
    organizationAccess?: boolean;
  } = {}
) {
  const getCloudAgentWorkspace = vi.fn(async () =>
    options.workspace === undefined ? workspace() : options.workspace
  );
  const stubs = options.stubs ?? { [firstSession]: stub(), [secondSession]: stub() };
  mocks.getSession.mockImplementation((_env, _owner, sessionId: string) => {
    const selected = stubs[sessionId];
    if (!selected) throw new Error(`unexpected session ${sessionId}`);
    return selected;
  });
  mocks.getDb.mockReturnValue({});
  mocks.hasOrganizationAccess.mockResolvedValue(options.organizationAccess ?? true);
  const context = {
    env: { SESSION_INGEST: { getCloudAgentWorkspace } } as never,
    userId,
    authToken: 'test-token',
    request: new Request('https://worker.test/trpc'),
  } satisfies TRPCContext;
  const caller = router({
    getHostedWorkspaceChanges,
    refreshHostedWorkspaceChanges,
    getHostedWorkspaceChangeFile,
  }).createCaller(context);
  return { caller, getCloudAgentWorkspace, stubs };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('getHostedWorkspaceChanges', () => {
  it('reads one canonical snapshot from a sibling session without preparing compute', async () => {
    const files = [savedFile('src/app.ts')];
    const second = stub({
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValue({ snapshot: snapshot(files), states: statesFor(files) }),
    });
    const test = fixture({
      stubs: { [firstSession]: stub(), [secondSession]: second },
    });

    const result = await test.caller.getHostedWorkspaceChanges({ workspaceId });

    expect(test.stubs[firstSession]?.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    expect(second.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: 'captured',
      workspaceId,
      revision: 7,
      capturedAt,
      truncated: false,
      comparisons: [
        {
          repository: null,
          comparison,
          truncated: false,
          files: [
            {
              path: 'src/app.ts',
              status: 'modified',
              additions: 1,
              deletions: 1,
              tracked: true,
              binary: false,
              countsComplete: true,
              revision: 7,
              repository: null,
              diff: { status: 'available' },
              content: { status: 'available', source: 'current' },
            },
          ],
        },
      ],
    });
  });

  it('returns a flat not-captured envelope when no root has a saved snapshot', async () => {
    const test = fixture();

    await expect(test.caller.getHostedWorkspaceChanges({ workspaceId })).resolves.toEqual({
      status: 'not_captured',
      workspaceId,
      revision: null,
      capturedAt: null,
      truncated: false,
      comparisons: null,
    });
  });

  it('keeps multi-repository comparisons separate instead of merging files', async () => {
    const files = [savedFile('src/app.ts'), savedFile('web/src/page.tsx')];
    const saved: WorktreeChangesSnapshot = snapshot(files, {
      repositories: [
        { path: '', repoFullName: 'acme/mono', comparison, truncated: false },
        { path: 'web', repoFullName: 'acme/web', comparison, truncated: false },
      ],
    });
    const test = fixture({
      stubs: {
        [firstSession]: stub({
          getWorktreeChangeStates: vi
            .fn()
            .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
        }),
      },
    });

    const result = await test.caller.getHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('captured');
    expect(result.comparisons).toHaveLength(2);
    expect(result.comparisons?.[0]).toMatchObject({
      repository: { path: '', repoFullName: 'acme/mono' },
      files: [{ path: 'src/app.ts' }],
    });
    expect(result.comparisons?.[1]).toMatchObject({
      repository: { path: 'web', repoFullName: 'acme/web' },
      files: [{ path: 'web/src/page.tsx' }],
    });
  });

  it('assigns nested repositories by longest path prefix while preserving output order', async () => {
    const files = [
      savedFile('web/packages/app/src/index.ts'),
      savedFile('web/pages/docs.tsx'),
      savedFile('web-other/readme.md'),
      savedFile('src/app.ts'),
    ];
    const repositories: NonNullable<WorktreeChangesSnapshot['repositories']> = [
      { path: 'web', repoFullName: 'acme/web', comparison, truncated: false },
      { path: '', repoFullName: 'acme/mono', comparison, truncated: false },
      { path: 'web/packages/app', repoFullName: 'acme/app', comparison, truncated: false },
    ];
    const saved = snapshot(files, { repositories });
    const test = fixture({
      stubs: {
        [firstSession]: stub({
          getWorktreeChangeStates: vi
            .fn()
            .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
        }),
      },
    });

    const result = await test.caller.getHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('captured');
    expect(
      result.comparisons?.map(entry => ({
        path: entry.repository?.path,
        files: entry.files.map(file => file.path),
      }))
    ).toEqual([
      { path: 'web', files: ['web/pages/docs.tsx'] },
      { path: '', files: ['web-other/readme.md', 'src/app.ts'] },
      { path: 'web/packages/app', files: ['web/packages/app/src/index.ts'] },
    ]);
  });

  it('sorts repository matchers once outside the per-file loop', async () => {
    const repositories: NonNullable<WorktreeChangesSnapshot['repositories']> = Array.from(
      { length: 8 },
      (_, index) => ({
        path: index === 0 ? '' : `repo-${index}`,
        repoFullName: `acme/repo-${index}`,
        comparison,
        truncated: false,
      })
    );
    const files = Array.from({ length: 25 }, (_, index) =>
      savedFile(
        index % 2 === 0 ? `repo-${1 + (index % 7)}/file-${index}.ts` : `src/file-${index}.ts`
      )
    );
    const saved = snapshot(files, { repositories });
    const test = fixture({
      stubs: {
        [firstSession]: stub({
          getWorktreeChangeStates: vi
            .fn()
            .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
        }),
      },
    });
    const sortSpy = vi.spyOn(Array.prototype, 'sort');
    try {
      const result = await test.caller.getHostedWorkspaceChanges({ workspaceId });
      expect(result.status).toBe('captured');
      expect(sortSpy).toHaveBeenCalledTimes(1);
    } finally {
      sortSpy.mockRestore();
    }
  });

  it('preserves save-time truncation on every multi-repository comparison', async () => {
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files, {
      truncated: true,
      repositories: [
        { path: '', repoFullName: 'acme/mono', comparison, truncated: false },
        { path: 'web', repoFullName: 'acme/web', comparison, truncated: false },
      ],
    });
    const test = fixture({
      stubs: {
        [firstSession]: stub({
          getWorktreeChangeStates: vi
            .fn()
            .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
        }),
      },
    });

    const result = await test.caller.getHostedWorkspaceChanges({ workspaceId });

    expect(result.truncated).toBe(true);
    expect(result.comparisons?.map(entry => entry.truncated)).toEqual([true, true]);
  });

  it('fails closed when a multi-repository file matches no repository', async () => {
    const files = [savedFile('outside.ts')];
    const saved = snapshot(files, {
      repositories: [{ path: 'web', repoFullName: 'acme/web', comparison, truncated: false }],
    });
    const test = fixture({
      stubs: {
        [firstSession]: stub({
          getWorktreeChangeStates: vi
            .fn()
            .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
        }),
      },
    });

    await expect(test.caller.getHostedWorkspaceChanges({ workspaceId })).resolves.toMatchObject({
      status: 'inconsistent',
      comparisons: null,
    });
  });

  it('probes siblings concurrently in bounded batches and picks the first hit', async () => {
    const siblings = Array.from({ length: 7 }, (_, index) =>
      sessionWithId(`workspace_sibling_${index}`, index)
    );
    type ProbeResult = {
      snapshot: WorktreeChangesSnapshot | null;
      states: ReturnType<typeof statesFor>;
    };
    const gates = siblings.map(() => deferred<ProbeResult>());
    const stubs: Record<string, ReturnType<typeof stub>> = { [firstSession]: stub() };
    siblings.forEach((session, index) => {
      stubs[session.cloudAgentSessionId] = stub({
        getWorktreeChangeStates: vi.fn(() => gates[index]!.promise),
      });
    });
    const test = fixture({
      workspace: workspace({ sessions: [workspace().sessions[0]!, ...siblings] }),
      stubs,
    });

    const pending = test.caller.getHostedWorkspaceChanges({ workspaceId });
    await flushMicrotasks();

    for (let index = 0; index < 6; index += 1) {
      const sibling = siblings[index]!;
      expect(stubs[sibling.cloudAgentSessionId]?.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    }
    const seventh = siblings[6]!;
    expect(stubs[seventh.cloudAgentSessionId]?.getWorktreeChangeStates).not.toHaveBeenCalled();

    const firstFiles = [savedFile('first-sibling.ts')];
    const thirdFiles = [savedFile('third-sibling.ts')];
    for (let index = 0; index < 6; index += 1) {
      if (index === 0) {
        gates[index]!.resolve({ snapshot: snapshot(firstFiles), states: statesFor(firstFiles) });
      } else if (index === 2) {
        gates[index]!.resolve({ snapshot: snapshot(thirdFiles), states: statesFor(thirdFiles) });
      } else {
        gates[index]!.resolve({ snapshot: null, states: [] });
      }
    }

    const result = await pending;
    expect(result.comparisons?.[0]?.files[0]?.path).toBe('first-sibling.ts');
    expect(stubs[seventh.cloudAgentSessionId]?.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it('returns the first batch hit without waiting for slower siblings', async () => {
    const siblings = [
      sessionWithId('workspace_sibling_fast', 0),
      sessionWithId('workspace_sibling_slow', 1),
    ];
    type ProbeResult = {
      snapshot: WorktreeChangesSnapshot | null;
      states: ReturnType<typeof statesFor>;
    };
    const slow = deferred<ProbeResult>();
    const files = [savedFile('fast-sibling.ts')];
    const stubs: Record<string, ReturnType<typeof stub>> = {
      [firstSession]: stub(),
      [siblings[0]!.cloudAgentSessionId]: stub({
        getWorktreeChangeStates: vi.fn().mockResolvedValue({
          snapshot: snapshot(files),
          states: statesFor(files),
        }),
      }),
      [siblings[1]!.cloudAgentSessionId]: stub({
        getWorktreeChangeStates: vi.fn(() => slow.promise),
      }),
    };
    const test = fixture({
      workspace: workspace({ sessions: [workspace().sessions[0]!, ...siblings] }),
      stubs,
    });

    const result = await test.caller.getHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('captured');
    expect(result.comparisons?.[0]?.files[0]?.path).toBe('fast-sibling.ts');
  });

  it('falls back to a healthy sibling when one root read fails', async () => {
    const files = [savedFile('src/app.ts')];
    const test = fixture({
      stubs: {
        [firstSession]: stub({
          getWorktreeChangeStates: vi.fn().mockRejectedValue(new Error('DO unavailable')),
        }),
        [secondSession]: stub({
          getWorktreeChangeStates: vi
            .fn()
            .mockResolvedValue({ snapshot: snapshot(files), states: statesFor(files) }),
        }),
      },
    });

    await expect(test.caller.getHostedWorkspaceChanges({ workspaceId })).resolves.toMatchObject({
      status: 'captured',
      comparisons: [{ files: [{ path: 'src/app.ts' }] }],
    });
  });

  it('propagates a read failure instead of reporting an empty workspace', async () => {
    const failing = stub({
      getWorktreeChangeStates: vi.fn().mockRejectedValue(new Error('DO unavailable')),
    });
    const test = fixture({
      stubs: { [firstSession]: failing, [secondSession]: failing },
    });

    await expect(test.caller.getHostedWorkspaceChanges({ workspaceId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('rejects a workspace owned by another user as not found', async () => {
    const test = fixture({ workspace: null });

    await expect(test.caller.getHostedWorkspaceChanges({ workspaceId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(test.stubs[firstSession]?.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it('matches a workspace organization scope case-insensitively', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const test = fixture({ workspace: workspace({ organizationId }) });

    await expect(
      test.caller.getHostedWorkspaceChanges({
        workspaceId,
        kilocodeOrganizationId: organizationId.toUpperCase(),
      })
    ).resolves.toMatchObject({ status: 'not_captured', workspaceId });
    expect(mocks.hasOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: userId,
      organizationId,
    });
  });

  it('rejects an organization scope that names another tenant', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    const test = fixture({ workspace: workspace({ organizationId }) });

    await expect(
      test.caller.getHostedWorkspaceChanges({
        workspaceId,
        kilocodeOrganizationId: otherOrganizationId,
      })
    ).rejects.toBeInstanceOf(TRPCError);
    await expect(
      test.caller.getHostedWorkspaceChanges({
        workspaceId,
        kilocodeOrganizationId: otherOrganizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(test.stubs[firstSession]?.getWorktreeChangeStates).not.toHaveBeenCalled();
  });
});

describe('getHostedWorkspaceChangeFile', () => {
  it('proxies the revision-fenced file read from the canonical session', async () => {
    const file = {
      schemaVersion: 1 as const,
      revision: 7,
      path: 'src/app.ts',
      diff: { status: 'available' as const, patch: 'diff --git a b\n' },
      content: { status: 'available' as const, source: 'current' as const, text: 'x' },
    };
    const first = stub({
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValue({ snapshot: snapshot([savedFile('src/app.ts')]), states: [] }),
      getWorktreeFile: vi
        .fn()
        .mockResolvedValue({ status: 'available', file, capturedAt, comparison }),
    });
    const test = fixture({ stubs: { [firstSession]: first } });

    const result = await test.caller.getHostedWorkspaceChangeFile({
      workspaceId,
      path: 'src/app.ts',
      expectedRevision: 7,
    });

    expect(first.getWorktreeFile).toHaveBeenCalledWith({
      path: 'src/app.ts',
      expectedRevision: 7,
    });
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'available',
      file,
      capturedAt,
      comparison,
      currentRevision: null,
    });
  });

  it('probes sessions with file reads only and falls back to a sibling capture', async () => {
    const first = stub({
      getWorktreeFile: vi.fn().mockResolvedValue({ status: 'not_captured' }),
    });
    const second = stub({
      getWorktreeFile: vi.fn().mockResolvedValue({ status: 'stale', currentRevision: 9 }),
    });
    const test = fixture({ stubs: { [firstSession]: first, [secondSession]: second } });

    await expect(
      test.caller.getHostedWorkspaceChangeFile({
        workspaceId,
        path: 'src/app.ts',
        expectedRevision: 7,
      })
    ).resolves.toEqual({
      status: 'stale',
      file: null,
      capturedAt: null,
      comparison: null,
      currentRevision: 9,
    });
    expect(first.getWorktreeFile).toHaveBeenCalledTimes(1);
    expect(second.getWorktreeFile).toHaveBeenCalledTimes(1);
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
    expect(second.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it('returns not_captured without full-state RPCs when no session has a capture', async () => {
    const first = stub({
      getWorktreeFile: vi.fn().mockResolvedValue({ status: 'not_captured' }),
    });
    const second = stub({
      getWorktreeFile: vi.fn().mockResolvedValue({ status: 'not_captured' }),
    });
    const test = fixture({ stubs: { [firstSession]: first, [secondSession]: second } });

    await expect(
      test.caller.getHostedWorkspaceChangeFile({
        workspaceId,
        path: 'src/app.ts',
        expectedRevision: 7,
      })
    ).resolves.toEqual({
      status: 'not_captured',
      file: null,
      capturedAt: null,
      comparison: null,
      currentRevision: null,
    });
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
    expect(second.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it('propagates file read failures without full-state RPCs', async () => {
    const failing = stub({
      getWorktreeFile: vi.fn().mockRejectedValue(new Error('DO unavailable')),
    });
    const test = fixture({
      stubs: { [firstSession]: failing, [secondSession]: failing },
    });

    await expect(
      test.caller.getHostedWorkspaceChangeFile({
        workspaceId,
        path: 'src/app.ts',
        expectedRevision: 7,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(failing.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it('returns a distinct stale result with the current revision', async () => {
    const first = stub({
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValue({ snapshot: snapshot([savedFile('src/app.ts')]), states: [] }),
      getWorktreeFile: vi.fn().mockResolvedValue({ status: 'stale', currentRevision: 9 }),
    });
    const test = fixture({ stubs: { [firstSession]: first } });

    await expect(
      test.caller.getHostedWorkspaceChangeFile({
        workspaceId,
        path: 'src/app.ts',
        expectedRevision: 7,
      })
    ).resolves.toEqual({
      status: 'stale',
      file: null,
      capturedAt: null,
      comparison: null,
      currentRevision: 9,
    });
  });
});

describe('refreshHostedWorkspaceChanges', () => {
  it('returns bundled states from the session refresh without a second state read', async () => {
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files);
    const first = stub({
      refreshWorktreeChanges: vi
        .fn()
        .mockResolvedValue({ status: 'refreshed', snapshot: saved, states: statesFor(files) }),
    });
    const test = fixture({ stubs: { [firstSession]: first } });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('refreshed');
    expect(result.changes).toMatchObject({
      status: 'captured',
      revision: 7,
      comparisons: [
        {
          files: [
            {
              path: 'src/app.ts',
              diff: { status: 'available' },
              content: { status: 'available', source: 'current' },
            },
          ],
        },
      ],
    });
    expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(first.refreshWorktreeChanges).toHaveBeenCalledWith({ includeChangeStates: true });
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it.each(['offline', 'failed'] as const)(
    'returns bundled states for a %s saved snapshot without a fallback state read',
    async status => {
      const files = [savedFile('src/app.ts')];
      const saved = snapshot(files);
      const first = stub({
        refreshWorktreeChanges: vi
          .fn()
          .mockResolvedValue({ status, snapshot: saved, states: statesFor(files) }),
      });
      const test = fixture({ stubs: { [firstSession]: first } });

      const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

      expect(result.status).toBe(status);
      expect(result.changes.status).toBe('captured');
      expect(result.changes.revision).toBe(7);
      expect(result.changes.comparisons?.[0]?.files[0]).toMatchObject({
        path: 'src/app.ts',
        diff: { status: 'available' },
      });
      expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
      expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
    }
  );

  it('returns bundled inconsistent states for missing records without a fallback read', async () => {
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files);
    const first = stub({
      refreshWorktreeChanges: vi.fn().mockResolvedValue({
        status: 'refreshed',
        snapshot: saved,
        states: [
          {
            path: 'src/app.ts',
            revision: 7,
            diff: { status: 'omitted', reason: 'inconsistent' },
            content: { status: 'unavailable', reason: 'inconsistent' },
          },
        ],
      }),
    });
    const test = fixture({ stubs: { [firstSession]: first } });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.changes.comparisons?.[0]?.files[0]).toMatchObject({
      path: 'src/app.ts',
      diff: { status: 'omitted', reason: 'inconsistent' },
      content: { status: 'unavailable', reason: 'inconsistent' },
    });
    expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it('returns bundled empty states for an empty capture without a state read', async () => {
    const first = stub({
      refreshWorktreeChanges: vi
        .fn()
        .mockResolvedValue({ status: 'refreshed', snapshot: snapshot([]), states: [] }),
    });
    const test = fixture({
      workspace: workspace({ sessions: [workspace().sessions[0]!] }),
      stubs: { [firstSession]: first },
    });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('refreshed');
    expect(result.changes.status).toBe('captured');
    expect(result.changes.comparisons).toEqual([
      { repository: null, comparison, truncated: false, files: [] },
    ]);
    expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
  });

  it('refreshes a canonical sibling with bundled states without a post-refresh read', async () => {
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files);
    const first = stub({
      refreshWorktreeChanges: vi.fn().mockResolvedValue({ status: 'offline', snapshot: null }),
      getWorktreeChangeStates: vi.fn().mockResolvedValue({ snapshot: null, states: [] }),
    });
    const second = stub({
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
      refreshWorktreeChanges: vi
        .fn()
        .mockResolvedValue({ status: 'refreshed', snapshot: saved, states: statesFor(files) }),
    });
    const test = fixture({ stubs: { [firstSession]: first, [secondSession]: second } });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('refreshed');
    expect(result.changes.status).toBe('captured');
    expect(second.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(second.refreshWorktreeChanges).toHaveBeenCalledWith({ includeChangeStates: true });
    expect(second.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
  });

  it('falls back to a state read when a legacy refresh response lacks bundled states', async () => {
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files);
    const first = stub({
      refreshWorktreeChanges: vi.fn().mockResolvedValue({ status: 'refreshed', snapshot: saved }),
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
    });
    const test = fixture({ stubs: { [firstSession]: first } });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('refreshed');
    expect(result.changes.comparisons?.[0]?.files[0]).toMatchObject({
      path: 'src/app.ts',
      diff: { status: 'available' },
    });
    expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(first.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
  });

  it('does not pair bundled states that belong to a different snapshot', async () => {
    const newFiles = [savedFile('src/new.ts', { revision: 8 })];
    const newSaved = snapshot(newFiles, { revision: 8 });
    const first = stub({
      refreshWorktreeChanges: vi.fn().mockResolvedValue({
        status: 'refreshed',
        snapshot: newSaved,
        states: statesFor([savedFile('src/old.ts')]),
      }),
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValue({ snapshot: newSaved, states: statesFor(newFiles) }),
    });
    const test = fixture({ stubs: { [firstSession]: first } });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.changes.revision).toBe(8);
    expect(result.changes.comparisons?.[0]?.files).toEqual([
      expect.objectContaining({
        path: 'src/new.ts',
        revision: 8,
        diff: { status: 'available' },
      }),
    ]);
    expect(first.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
  });

  it('keeps the previous snapshot and reports offline when compute is stopped', async () => {
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files);
    const first = stub({
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValueOnce({ snapshot: saved, states: statesFor(files) })
        .mockResolvedValueOnce({ snapshot: saved, states: statesFor(files) }),
      refreshWorktreeChanges: vi.fn().mockResolvedValue({ status: 'offline', snapshot: saved }),
    });
    const test = fixture({ stubs: { [firstSession]: first } });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('offline');
    expect(result.changes.status).toBe('captured');
    expect(result.changes.revision).toBe(7);
    expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(first.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
  });

  it('skips post-refresh state reads for empty and null snapshots', async () => {
    const first = stub({
      refreshWorktreeChanges: vi
        .fn()
        .mockResolvedValueOnce({ status: 'refreshed', snapshot: snapshot([]) })
        .mockResolvedValueOnce({ status: 'offline', snapshot: null }),
    });
    const test = fixture({
      workspace: workspace({ sessions: [workspace().sessions[0]!] }),
      stubs: { [firstSession]: first },
    });

    const empty = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });
    expect(empty.status).toBe('refreshed');
    expect(empty.changes.status).toBe('captured');
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();

    const offline = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });
    expect(offline.status).toBe('offline');
    expect(offline.changes.status).toBe('not_captured');
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
    expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(2);
  });

  it('probes siblings concurrently and refreshes only the canonical sibling', async () => {
    const siblings = Array.from({ length: 3 }, (_, index) =>
      sessionWithId(`workspace_sibling_${index}`, index)
    );
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files);
    type ProbeResult = {
      snapshot: WorktreeChangesSnapshot | null;
      states: ReturnType<typeof statesFor>;
    };
    const gates = siblings.map(() => deferred<ProbeResult>());
    const first = stub({
      refreshWorktreeChanges: vi.fn().mockRejectedValue(new Error('DO unavailable')),
    });
    const stubs: Record<string, ReturnType<typeof stub>> = { [firstSession]: first };
    siblings.forEach((session, index) => {
      stubs[session.cloudAgentSessionId] = stub({
        getWorktreeChangeStates: vi.fn(() => gates[index]!.promise),
        refreshWorktreeChanges: vi.fn().mockResolvedValue({ status: 'offline', snapshot: saved }),
      });
    });
    const test = fixture({
      workspace: workspace({ sessions: [workspace().sessions[0]!, ...siblings] }),
      stubs,
    });

    const pending = test.caller.refreshHostedWorkspaceChanges({ workspaceId });
    await flushMicrotasks();

    for (const sibling of siblings) {
      expect(stubs[sibling.cloudAgentSessionId]?.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    }
    expect(first.refreshWorktreeChanges).toHaveBeenCalledTimes(1);

    for (let index = 0; index < siblings.length; index += 1) {
      if (index === 1) {
        gates[index]!.resolve({ snapshot: saved, states: statesFor(files) });
      } else {
        gates[index]!.resolve({ snapshot: null, states: [] });
      }
    }

    const result = await pending;
    expect(result.status).toBe('offline');
    expect(result.changes.status).toBe('captured');
    expect(result.changes.comparisons?.[0]?.files[0]).toMatchObject({
      path: 'src/app.ts',
      diff: { status: 'available' },
    });
    const canonical = siblings[1]!;
    expect(stubs[canonical.cloudAgentSessionId]?.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(stubs[canonical.cloudAgentSessionId]?.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    expect(stubs[siblings[0]!.cloudAgentSessionId]?.refreshWorktreeChanges).not.toHaveBeenCalled();
    expect(stubs[siblings[2]!.cloudAgentSessionId]?.refreshWorktreeChanges).not.toHaveBeenCalled();
  });

  it('falls back to refreshing a sibling when the first refresh returns no snapshot', async () => {
    const files = [savedFile('src/app.ts')];
    const saved = snapshot(files);
    const first = stub({
      refreshWorktreeChanges: vi.fn().mockResolvedValue({ status: 'offline', snapshot: null }),
    });
    const second = stub({
      getWorktreeChangeStates: vi
        .fn()
        .mockResolvedValue({ snapshot: saved, states: statesFor(files) }),
      refreshWorktreeChanges: vi.fn().mockResolvedValue({ status: 'refreshed', snapshot: saved }),
    });
    const test = fixture({ stubs: { [firstSession]: first, [secondSession]: second } });

    const result = await test.caller.refreshHostedWorkspaceChanges({ workspaceId });

    expect(result.status).toBe('refreshed');
    expect(result.changes.status).toBe('captured');
    expect(first.getWorktreeChangeStates).not.toHaveBeenCalled();
    expect(second.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(second.getWorktreeChangeStates).toHaveBeenCalledTimes(2);
  });

  it('propagates an undefined refresh failure instead of reporting an empty workspace', async () => {
    const first = stub({
      refreshWorktreeChanges: vi.fn(() => Promise.reject(undefined)),
    });
    const test = fixture({ stubs: { [firstSession]: first, [secondSession]: stub() } });

    await expect(test.caller.refreshHostedWorkspaceChanges({ workspaceId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });
});
