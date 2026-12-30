import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  WORKTREE_MEMBERSHIP_CHANGED,
  WORKTREE_RUNTIME_HISTORY_UNAVAILABLE,
  type BeginCloudAgentWorktreeDeletionParams,
  type CloudAgentWorktreeDeletionState,
  type CloudAgentWorktreeDeletionParams,
  type CloudAgentChildSessionLineage,
  type RecordCloudAgentWorktreeCleanupParams,
} from '@kilocode/session-ingest-contracts';
import type { TRPCContext } from '../../types';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import { router } from '../auth';
import { deleteWorktree } from './worktree-deletion';
import { withInteractiveSessionSso } from '../../interactive-session-sso';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getControl: vi.fn(),
  getDb: vi.fn(),
  diagnostic: vi.fn(),
  markWorkspaceDeleted: vi.fn(),
  getWorkspace: vi.fn(),
  invalidateWorkspaceAuthority: vi.fn(),
  admitsInteractiveOrganizationCredential: vi.fn(),
}));
vi.mock('../../control-plane/workspace/workspace-stub', () => ({
  getWorkspaceStub: mocks.getWorkspace,
}));
vi.mock('../../session/workspace-authority-renewal', () => ({
  invalidateWorkspaceAuthorityStatus: mocks.invalidateWorkspaceAuthority,
}));
vi.mock('../../sandbox-control/diagnostics', () => ({ logControlDiagnostic: mocks.diagnostic }));
vi.mock('../../sandbox-session/session-stub', () => ({
  getSandboxSessionStub: mocks.getSession,
}));
vi.mock('../../sandbox-control/stub', () => ({
  getSandboxControlStub: mocks.getControl,
}));
vi.mock('../../db/pg', () => ({ getPgDb: mocks.getDb }));
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: mocks.admitsInteractiveOrganizationCredential,
}));

const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111' as const;
const organizationId = '22222222-2222-4222-8222-222222222222';
const userId = 'oauth/google:worktree-owner';
const location = { sandboxId: 'usr-original-route', provider: 'cloudflare' as const };
const kiloId = (index: number) => `ses_${String(index).padStart(26, '0')}`;
const workspaceId = (index: number): `workspace_${string}` =>
  `workspace_${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;

function fixture(rootCount = 1, childCount = 0) {
  let state: CloudAgentWorktreeDeletionState = {
    completed: false,
    manifest: {
      version: 1,
      sessions: [
        ...Array.from({ length: rootCount }, (_, index) => ({
          sessionId: kiloId(index),
          cloudAgentSessionId: workspaceId(index),
        })),
        ...Array.from({ length: childCount }, (_, index) => ({
          sessionId: kiloId(rootCount + index),
          cloudAgentSessionId: null,
        })),
      ],
    },
    runtimeLocations: [],
  };
  const finished = new Set<string>();
  const readChildren = vi.fn<() => Promise<CloudAgentChildSessionLineage[]>>(async () => []);
  const beginSession = vi.fn(async (sessionId: string) =>
    finished.has(sessionId) ? null : location
  );
  const readRuntime = vi.fn(async () => null as object | null);
  const finishSession = vi.fn(async (sessionId: string) => {
    finished.add(sessionId);
  });
  mocks.getSession.mockImplementation((_env, ownerId: string, id: string) => {
    expect(ownerId).toBe(userId);
    return {
      getMetadata: readRuntime,
      beginWorktreeDeletion: async () => ({
        location: await beginSession(id),
        children: await readChildren(),
      }),
      finishWorktreeDeletion: () => finishSession(id),
    };
  });
  const cleanup = vi.fn(async (input: { sessionIds: string[] }) => ({
    deleted: true,
    sessionIds: input.sessionIds,
  }));
  mocks.getControl.mockReturnValue({ deleteWorktreeResources: cleanup });
  const begin = vi.fn(async (params: BeginCloudAgentWorktreeDeletionParams) => {
    if (params.inspectedRuntimeLocations) {
      state.runtimeLocations = params.inspectedRuntimeLocations.map(entry => entry.location);
    }
    return structuredClone(state);
  });
  const inspect = vi.fn(async () => structuredClone(state));
  const record = vi.fn(async (input: RecordCloudAgentWorktreeCleanupParams) => {
    state.runtimeLocations = input.runtimeLocations ?? state.runtimeLocations;
    if (
      input.completedRuntimeLocation &&
      !state.manifest.completedRuntimeLocations?.some(
        item =>
          item.sandboxId === input.completedRuntimeLocation?.sandboxId &&
          item.provider === input.completedRuntimeLocation.provider
      )
    ) {
      state.manifest.completedRuntimeLocations = [
        ...(state.manifest.completedRuntimeLocations ?? []),
        input.completedRuntimeLocation,
      ];
    }
    for (const sessionId of [
      ...(input.sessionIds ?? []),
      ...(input.childSessions ?? []).map(child => child.sessionId),
    ]) {
      if (!state.manifest.sessions.some(session => session.sessionId === sessionId)) {
        state.manifest.sessions.push({ sessionId, cloudAgentSessionId: null });
      }
    }
    return structuredClone(state);
  });
  const deleteContent = vi.fn(async (_params: CloudAgentWorktreeDeletionParams) => ({
    success: true as const,
    deletedSessionIds: state.manifest.sessions.map(session => session.sessionId),
  }));
  const complete = vi.fn(async () => {
    state = { ...state, completed: true };
    return {
      success: true as const,
      deletedSessionIds: state.manifest.sessions.map(session => session.sessionId),
    };
  });
  let membershipCondition: SQL | undefined;
  let membershipJoin: SQL | undefined;
  const membership = vi.fn(async () => [{ id: 'membership' }]);
  const query = {
    from: () => query,
    innerJoin: (_table: unknown, condition: SQL) => {
      membershipJoin = condition;
      return query;
    },
    where: (condition: SQL) => {
      membershipCondition = condition;
      return query;
    },
    limit: membership,
  };
  mocks.getDb.mockReturnValue({ select: () => query });
  const ctx: TRPCContext = {
    userId,
    authToken: 'test-auth',
    request: new Request('https://worker.test/trpc/deleteWorktree', {
      headers: { 'x-skip-balance-check': 'true' },
    }),
    env: {
      SESSION_INGEST: {
        beginCloudAgentWorktreeDeletion: begin,
        inspectCloudAgentWorktreeDeletion: inspect,
        recordCloudAgentWorktreeCleanup: record,
        deleteCloudAgentWorktreeContent: deleteContent,
        completeCloudAgentWorktreeDeletion: complete,
      },
    } as never,
  };
  return {
    caller: router({ deleteWorktree }).createCaller(ctx),
    ctx,
    begin,
    inspect,
    record,
    deleteContent,
    complete,
    cleanup,
    beginSession,
    readRuntime,
    readChildren,
    finishSession,
    membership,
    getState: () => state,
    membershipSql: () =>
      membershipCondition ? new PgDialect().sqlToQuery(membershipCondition) : undefined,
    membershipJoinSql: () =>
      membershipJoin ? new PgDialect().sqlToQuery(membershipJoin).sql : undefined,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.markWorkspaceDeleted.mockResolvedValue(undefined);
  mocks.getWorkspace.mockReturnValue({ markDeleted: mocks.markWorkspaceDeleted });
  mocks.admitsInteractiveOrganizationCredential.mockResolvedValue(true);
});

describe('deleteWorktree authorization and completion', () => {
  it('ends the workspace Cloud Agent authority once deletion begins, before content deletion', async () => {
    const f = fixture(1);
    await f.caller.deleteWorktree({ worktreeId });
    expect(mocks.getWorkspace).toHaveBeenCalledWith(
      f.ctx.env,
      f.ctx.userId,
      worktreeId.replace('worktree_', 'workspace_')
    );
    expect(mocks.markWorkspaceDeleted).toHaveBeenCalledOnce();
    expect(mocks.invalidateWorkspaceAuthority).toHaveBeenCalledWith(
      f.ctx.userId,
      worktreeId.replace('worktree_', 'workspace_')
    );
    expect(f.begin.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.markWorkspaceDeleted.mock.invocationCallOrder[0]
    );
    expect(mocks.markWorkspaceDeleted.mock.invocationCallOrder[0]).toBeLessThan(
      f.deleteContent.mock.invocationCallOrder[0]
    );
  });

  it.each([0, 1])(
    'deletes a legacy root without opening a retired session object (%i live roots)',
    async rootCount => {
      const f = fixture(rootCount);
      const legacySessionId = kiloId(rootCount);
      f.getState().manifest.sessions.push({
        sessionId: legacySessionId,
        cloudAgentSessionId: 'agent_legacy_session',
      });
      f.getState().runtimeLocations.push(location);
      const sessionIds = rootCount === 0 ? [legacySessionId] : [kiloId(0), legacySessionId];

      await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
        success: true,
        deletedSessionIds: sessionIds,
        cleanup: 'complete',
      });
      expect(mocks.getSession.mock.calls.map(([, , id]) => id)).toEqual(
        rootCount === 0 ? [] : [workspaceId(0), workspaceId(0)]
      );
      expect(f.cleanup).toHaveBeenCalledWith(expect.objectContaining({ location, sessionIds }));
    }
  );

  it.each([0, 1])(
    'refuses unresolved legacy runtime history before fencing (%i live roots)',
    async rootCount => {
      const f = fixture(rootCount);
      f.getState().manifest.sessions.push({
        sessionId: kiloId(rootCount),
        cloudAgentSessionId: 'agent_legacy_session',
      });
      const rpcError = new Error(`remote exception: ${WORKTREE_RUNTIME_HISTORY_UNAVAILABLE}`);
      f.begin.mockRejectedValueOnce(rpcError);
      if (rootCount === 0) f.inspect.mockRejectedValueOnce(rpcError);

      await expect(f.caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        cause: { error: WORKTREE_RUNTIME_HISTORY_UNAVAILABLE, retryable: false },
      });
      expect(f.begin).toHaveBeenCalledOnce();
      expect(f.readRuntime).toHaveBeenCalledTimes(rootCount);
      expect(mocks.markWorkspaceDeleted).not.toHaveBeenCalled();
      expect(f.deleteContent).not.toHaveBeenCalled();
    }
  );

  it('uses read-only discovery from a current root before beginning mixed worktree deletion', async () => {
    const f = fixture(1);
    f.getState().manifest.sessions.push({
      sessionId: kiloId(1),
      cloudAgentSessionId: 'agent_legacy_session',
    });
    f.begin.mockRejectedValueOnce(
      new Error(`remote exception: ${WORKTREE_RUNTIME_HISTORY_UNAVAILABLE}`)
    );
    f.readRuntime.mockImplementation(async () => {
      expect(mocks.markWorkspaceDeleted).not.toHaveBeenCalled();
      expect(f.beginSession).not.toHaveBeenCalled();
      return {
        identity: { sessionId: workspaceId(0), userId },
        auth: { kiloSessionId: kiloId(0) },
        workspace: { worktreeId, sandboxId: location.sandboxId },
      };
    });

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1)],
      cleanup: 'complete',
    });
    expect(f.begin).toHaveBeenLastCalledWith({
      worktreeId,
      kiloUserId: userId,
      inspectedRuntimeLocations: [
        { sessionId: kiloId(0), cloudAgentSessionId: workspaceId(0), location },
      ],
    });
    expect(mocks.markWorkspaceDeleted).toHaveBeenCalledOnce();
  });

  it('keeps deletion retryable when the workspace authority cannot be ended', async () => {
    const f = fixture(1);
    mocks.markWorkspaceDeleted.mockRejectedValue(new Error('workspace unavailable'));
    await expect(f.caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(f.deleteContent).not.toHaveBeenCalled();
  });

  it('refuses a personal worktree delete from an organization-bound legacy token', async () => {
    const f = fixture(1);
    const legacyCaller = router({ deleteWorktree }).createCaller({
      ...f.ctx,
      legacyTokenOrganizationId: '11111111-1111-4111-8111-111111111111',
    });
    await expect(legacyCaller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.begin).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'reports aggregate phase timings and pending cleanup when runtime cleanup fails=%s',
    async fail => {
      const f = fixture(2);
      let now = 1000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      f.begin.mockImplementation(async () => {
        now += 10;
        return structuredClone(f.getState());
      });
      f.cleanup.mockImplementation(async input => {
        now += 25;
        if (fail) throw new Error('cleanup unavailable');
        return { deleted: true, sessionIds: input.sessionIds };
      });
      try {
        const result = await f.caller.deleteWorktree({ worktreeId });
        expect(result).toMatchObject({
          success: true,
          cleanup: fail ? 'pending' : 'complete',
        });
        expect(f.complete).toHaveBeenCalledTimes(fail ? 0 : 1);
        const summaries = mocks.diagnostic.mock.calls.filter(
          ([event, fields]) => event === 'worktree_deletion' && fields.phase === 'finished'
        );
        expect(summaries).toHaveLength(1);
        expect(summaries[0][1]).toMatchObject({
          worktreeId,
          beginDeletionMs: 10,
          collectSessionsMs: 0,
          runtimeCleanupMs: 25,
          durationMs: 35,
          result: fail ? 'pending' : 'completed',
        });
        if (fail) expect(summaries[0][1]).not.toHaveProperty('completeDeletionMs');
        else expect(summaries[0][1]).toHaveProperty('completeDeletionMs', 0);
      } finally {
        clock.mockRestore();
      }
    }
  );

  it.each(['begin', 'finish'] as const)(
    'bounds concurrent %s operations and waits before advancing phases',
    async phase => {
      const f = fixture(17, 2);
      const gates = Array.from({ length: 17 }, () => Promise.withResolvers<void>());
      let active = 0;
      let peak = 0;
      const operation = async (id: string) => {
        active += 1;
        peak = Math.max(peak, active);
        await gates.find((_, index) => workspaceId(index) === id)?.promise;
        active -= 1;
      };
      if (phase === 'begin') {
        f.beginSession.mockImplementation(async id => {
          await operation(id);
          return location;
        });
      } else {
        f.finishSession.mockImplementation(operation);
      }
      const pending = f.caller.deleteWorktree({ worktreeId });
      const calls = phase === 'begin' ? f.beginSession : f.finishSession;
      for (const start of [0, 8, 16]) {
        const end = Math.min(start + 8, 17);
        await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(end));
        expect(active).toBe(end - start);
        expect(f.complete).not.toHaveBeenCalled();
        if (phase === 'begin') {
          expect(f.record).not.toHaveBeenCalled();
          expect(f.cleanup).not.toHaveBeenCalled();
          expect(f.finishSession).not.toHaveBeenCalled();
        } else {
          expect(f.record).toHaveBeenCalledTimes(2);
          expect(f.cleanup).toHaveBeenCalledTimes(1);
          expect(f.deleteContent).toHaveBeenCalledTimes(1);
        }
        for (const gate of gates.slice(start, end)) gate.resolve();
      }
      await expect(pending).resolves.toMatchObject({ success: true, cleanup: 'complete' });
      expect(peak).toBe(8);
      expect(active).toBe(0);
    }
  );

  it.each(['begin', 'finish'] as const)(
    'drains started %s siblings on a hard failure without starting another batch',
    async phase => {
      const f = fixture(17);
      const failed = Promise.withResolvers<void>();
      const siblings = Promise.withResolvers<void>();
      let settled = false;
      const operation = async (id: string) => {
        await (id === workspaceId(0) ? failed.promise : siblings.promise);
      };
      if (phase === 'begin') {
        f.beginSession.mockImplementation(async id => {
          await operation(id);
          return location;
        });
      } else {
        f.finishSession.mockImplementation(operation);
      }
      const pending = f.caller.deleteWorktree({ worktreeId }).catch(error => {
        settled = true;
        return error;
      });
      const calls = phase === 'begin' ? f.beginSession : f.finishSession;
      await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(8));
      failed.reject(new Error('worktree_child_lineage_conflict'));
      await failed.promise.catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(f.complete).not.toHaveBeenCalled();
      if (phase === 'begin') {
        expect(f.record).not.toHaveBeenCalled();
        expect(f.cleanup).not.toHaveBeenCalled();
        expect(f.deleteContent).not.toHaveBeenCalled();
        expect(f.finishSession).not.toHaveBeenCalled();
      }
      siblings.resolve();
      await expect(pending).resolves.toMatchObject({
        code: 'PRECONDITION_FAILED',
        cause: { error: 'WORKTREE_CHILD_LINEAGE_CONFLICT', retryable: false },
      });
      expect(calls).toHaveBeenCalledTimes(8);
      expect(f.complete).not.toHaveBeenCalled();
    }
  );

  it('records shared ingest manifests sequentially across both recording phases', async () => {
    const f = fixture(2);
    mocks.getSession.mockImplementation((_env, _ownerId, id: string) => ({
      beginWorktreeDeletion: async () => ({
        location: await f.beginSession(id),
        children: [{ sessionId: kiloId(2), parentSessionId: kiloId(0) }],
        directory: `/workspace/${id}`,
      }),
      finishWorktreeDeletion: () => f.finishSession(id),
    }));
    const record = f.record.getMockImplementation();
    if (!record) throw new Error('Missing record fixture');
    const gates = Array.from({ length: 2 }, () => Promise.withResolvers<void>());
    let active = 0;
    let peak = 0;
    let index = 0;
    f.record.mockImplementation(async input => {
      const gate = gates[index++];
      active += 1;
      peak = Math.max(peak, active);
      await gate.promise;
      const result = await record(input);
      active -= 1;
      return result;
    });
    const pending = f.caller.deleteWorktree({ worktreeId });
    for (let index = 0; index < gates.length; index++) {
      await vi.waitFor(() => expect(f.record).toHaveBeenCalledTimes(index + 1));
      expect(active).toBe(1);
      expect(f.finishSession).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.cleanup).toHaveBeenCalledTimes(index === 0 ? 0 : 1);
      gates[index].resolve();
    }
    await expect(pending).resolves.toMatchObject({
      deletedSessionIds: [kiloId(0), kiloId(1), kiloId(2)],
      cleanup: 'complete',
    });
    expect(peak).toBe(1);
    expect(f.cleanup.mock.calls[0][0].sessionIds).toContain(kiloId(2));
    expect(f.record.mock.invocationCallOrder[0]).toBeLessThan(
      f.deleteContent.mock.invocationCallOrder[0]
    );
  });

  it('journals retained child lineage before content deletion and keeps it on retry', async () => {
    const f = fixture();
    f.readChildren.mockResolvedValue([{ sessionId: kiloId(1), parentSessionId: kiloId(0) }]);
    f.cleanup.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1)],
      cleanup: 'pending',
    });
    expect(f.record.mock.calls[0][0].childSessions).toEqual([
      { sessionId: kiloId(1), parentSessionId: kiloId(0), cloudAgentSessionId: workspaceId(0) },
    ]);
    expect(f.record.mock.invocationCallOrder[0]).toBeLessThan(
      f.deleteContent.mock.invocationCallOrder[0]
    );
    expect(f.getState().manifest.sessions.map(session => session.sessionId)).toEqual([
      kiloId(0),
      kiloId(1),
    ]);
    expect(f.getState().completed).toBe(false);
    f.readChildren.mockResolvedValue([]);
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1)],
      cleanup: 'complete',
    });
    expect(f.deleteContent).toHaveBeenCalledTimes(2);
  });

  it('deletes and retries an unopened root using its registered runtime location', async () => {
    const f = fixture();
    f.getState().runtimeLocations = [location];
    f.beginSession.mockResolvedValue(null);
    f.cleanup.mockRejectedValueOnce(new Error('provider temporarily unavailable'));
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'pending',
    });
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.getState().runtimeLocations).toEqual([location]);
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'complete',
    });
    expect(mocks.getControl).toHaveBeenCalledTimes(2);
  });

  it('accepts a missing session DO when the journal already confirmed runtime cleanup', async () => {
    const f = fixture();
    f.getState().runtimeLocations = [location];
    f.getState().manifest.completedRuntimeLocations = [location];
    f.beginSession.mockResolvedValue(null);

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'complete',
    });
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.finishSession).toHaveBeenCalledTimes(1);
  });

  it('finishes cleanup after every root began deletion', async () => {
    const f = fixture(2);
    f.beginSession.mockImplementation(async id => {
      if (id === workspaceId(0)) throw new Error('DO unavailable');
      return location;
    });

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1)],
      cleanup: 'pending',
    });
    expect(f.finishSession).toHaveBeenCalledTimes(1);
    expect(f.finishSession).toHaveBeenCalledWith(workspaceId(1));
    expect(f.complete).not.toHaveBeenCalled();
  });

  it('aborts the deletion before destroying content when a phase-1 response does not parse', async () => {
    const f = fixture();
    mocks.getSession.mockImplementation((_env, _ownerId, id: string) => ({
      beginWorktreeDeletion: async () => {
        if (id === workspaceId(0)) return { location: { sandboxId: 42 }, children: [] };
        return { location, children: [] };
      },
      finishWorktreeDeletion: () => f.finishSession(id),
    }));

    await expect(f.caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(f.finishSession).not.toHaveBeenCalled();
    expect(f.deleteContent).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.getState().completed).toBe(false);
  });

  it('skips runtime locations whose successful cleanup is already journaled', async () => {
    const f = fixture();
    f.getState().runtimeLocations = [location];
    f.getState().manifest.completedRuntimeLocations = [location];

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'complete',
    });
    expect(f.cleanup).not.toHaveBeenCalled();
  });

  it('removes content but reports pending cleanup when runtime history was never recorded', async () => {
    const f = fixture();
    f.beginSession.mockResolvedValue(null);
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'pending',
    });
    expect(f.deleteContent).toHaveBeenCalledTimes(1);
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.finishSession).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.getState().manifest.sessions).toHaveLength(1);
    expect(f.getState().completed).toBe(false);
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'pending',
    });
    expect(f.deleteContent).toHaveBeenCalledTimes(2);
  });

  it('keeps content deletion authoritative when the runtime is unavailable', async () => {
    const f = fixture(2, 1);
    for (const session of f.getState().manifest.sessions) {
      if (session.cloudAgentSessionId) f.beginSession.mockRejectedValueOnce(new Error('DO down'));
    }
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1), kiloId(2)],
      cleanup: 'pending',
    });
    expect(f.deleteContent).toHaveBeenCalledTimes(1);
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
  });

  it('continues cleanup for other runtime locations and reports pending once', async () => {
    const f = fixture();
    const otherLocation = { sandboxId: 'usr-second-route', provider: 'vercel' as const };
    f.getState().runtimeLocations = [location, otherLocation];
    f.cleanup.mockRejectedValueOnce(new Error('provider unavailable'));

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'pending',
    });
    expect(f.cleanup).toHaveBeenCalledTimes(2);
    expect(f.record.mock.calls.slice(1).map(([input]) => input.completedRuntimeLocation)).toEqual([
      otherLocation,
    ]);
    expect(f.finishSession).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
  });

  it.each([
    [
      'begin',
      'worktree_unregistered_child_sessions',
      'WORKTREE_UNREGISTERED_CHILD_SESSIONS',
      'PRECONDITION_FAILED',
    ],
    [
      'record',
      'worktree_unregistered_child_sessions',
      'WORKTREE_UNREGISTERED_CHILD_SESSIONS',
      'PRECONDITION_FAILED',
    ],
    [
      'record',
      'worktree_child_lineage_conflict',
      'WORKTREE_CHILD_LINEAGE_CONFLICT',
      'PRECONDITION_FAILED',
    ],
    [
      'discovery',
      'worktree_child_lineage_conflict',
      'WORKTREE_CHILD_LINEAGE_CONFLICT',
      'PRECONDITION_FAILED',
    ],
    ['begin', 'worktree_membership_changed', 'WORKTREE_MEMBERSHIP_CHANGED', 'CONFLICT'],
    [
      'discovery',
      'Worktree identity conflict',
      'WORKTREE_IDENTITY_CONFLICT',
      'PRECONDITION_FAILED',
    ],
  ] as const)(
    'reports a non-retryable %s failure for %s before content deletion',
    async (phase, reason, errorCode, code) => {
      const f = fixture();
      const operation =
        phase === 'begin' ? f.begin : phase === 'record' ? f.record : f.beginSession;
      operation.mockRejectedValue(new Error(`remote exception: ${reason}`));

      await expect(f.caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
        code,
        cause: { error: errorCode, retryable: false },
      });
      expect(f.deleteContent).not.toHaveBeenCalled();
      expect(f.cleanup).not.toHaveBeenCalled();
      expect(f.finishSession).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(mocks.diagnostic).toHaveBeenCalledWith(
        'worktree_deletion',
        expect.objectContaining({ result: 'rejected', errorCode, retryable: false }),
        'info'
      );
    }
  );

  it('does not treat a forbidden runtime cleanup as pending success', async () => {
    const f = fixture();
    f.cleanup.mockRejectedValue(new Error('worktree_access_denied'));

    await expect(f.caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.deleteContent).toHaveBeenCalledTimes(1);
    expect(f.finishSession).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
  });

  it.each([
    ['57P01', '57P01'],
    ['ECONNRESET', undefined],
    [undefined, undefined],
  ])(
    'diagnoses pending content deletion with cause code %s without exposing error details',
    async (code, sqlState) => {
      const f = fixture();
      const cause = Object.assign(new Error('database unavailable'), { code });
      const error = new DrizzleQueryError(
        'DELETE FROM example WHERE id = $1',
        ['example-id'],
        cause
      );
      f.deleteContent.mockRejectedValueOnce(error);

      await expect(f.caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Worktree deletion is incomplete; retry the same worktree',
        cause: { error: 'WORKTREE_DELETION_PENDING', retryable: true },
      });
      expect(mocks.diagnostic).toHaveBeenCalledWith(
        'worktree_deletion',
        expect.objectContaining({
          phase: 'finished',
          stage: 'content_deletion',
          result: 'pending',
          errorCode: 'WORKTREE_DELETION_PENDING',
          errorClass: 'DrizzleQueryError',
          sqlState,
        }),
        'warn'
      );
      const diagnostics = JSON.stringify(mocks.diagnostic.mock.calls);
      for (const detail of [error.message, cause.message, error.query, ...error.params]) {
        expect(diagnostics).not.toContain(detail);
      }
      expect(f.cleanup).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.getState().manifest.sessions).toHaveLength(1);
    }
  );

  it('uses only the authenticated text owner and interprets omitted organization as personal', async () => {
    const f = fixture();
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'complete',
    });
    expect(f.begin).toHaveBeenCalledWith({ worktreeId, kiloUserId: userId });
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('forwards the sole-session precondition to the ingest begin call', async () => {
    const f = fixture();
    await expect(
      f.caller.deleteWorktree({ worktreeId, onlyIfSoleSessionId: kiloId(0) })
    ).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'complete',
    });
    expect(f.begin).toHaveBeenCalledWith({
      worktreeId,
      kiloUserId: userId,
      onlyIfSoleSessionId: kiloId(0),
    });
  });

  it('only invokes the journal for a guarded personal request under the scoped owner', async () => {
    const f = fixture();
    const caller = router({ deleteWorktree }).createCaller({
      ...f.ctx,
      userId: '',
      authToken: '',
      utsSoleWorktreeDeleteUserId: userId,
    });
    await expect(caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.deleteWorktree({
        worktreeId,
        onlyIfSoleSessionId: kiloId(0),
        kilocodeOrganizationId: organizationId,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.begin).not.toHaveBeenCalled();

    const guarded = { worktreeId, onlyIfSoleSessionId: kiloId(0) };
    // Omitting the organization cannot authorize an organization or another owner's worktree.
    f.begin.mockRejectedValueOnce(new Error('worktree_access_denied'));
    await expect(caller.deleteWorktree(guarded)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.begin.mockRejectedValueOnce(new Error(WORKTREE_MEMBERSHIP_CHANGED));
    await expect(caller.deleteWorktree(guarded)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: WORKTREE_MEMBERSHIP_CHANGED,
    });
    expect(f.beginSession).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.deleteContent).not.toHaveBeenCalled();

    await expect(caller.deleteWorktree(guarded)).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'complete',
    });
    expect(f.begin).toHaveBeenLastCalledWith({
      ...guarded,
      kiloUserId: userId,
      requireSoleRootProof: true,
    });
  });

  it('rejects an unauthenticated request and a client-supplied owner', async () => {
    const f = fixture();
    const anonymous = router({ deleteWorktree }).createCaller({ ...f.ctx, userId: '' });
    await expect(anonymous.deleteWorktree({ worktreeId })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(
      f.caller.deleteWorktree({ worktreeId, kiloUserId: 'attacker' } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.begin).not.toHaveBeenCalled();
  });

  it('denies a wrong owner or exact-scope mismatch without touching runtime resources', async () => {
    const f = fixture();
    f.begin.mockRejectedValue(new Error('worktree_access_denied'));
    await expect(f.caller.deleteWorktree({ worktreeId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.beginSession).not.toHaveBeenCalled();
    expect(f.deleteContent).not.toHaveBeenCalled();
  });

  it('requires current non-deleted organization membership even when balance checks are skipped', async () => {
    const f = fixture();
    f.membership.mockResolvedValue([]);
    await expect(
      f.caller.deleteWorktree({ worktreeId, kilocodeOrganizationId: organizationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.begin).not.toHaveBeenCalled();
    expect(f.membershipSql()?.params).toEqual(expect.arrayContaining([userId, organizationId]));
    expect(f.membershipJoinSql()).toContain('"deleted_at" is null');
  });

  it('refuses an organization deletion the live SSO policy denies', async () => {
    const f = fixture();
    mocks.admitsInteractiveOrganizationCredential.mockResolvedValue(false);

    await expect(
      withInteractiveSessionSso({ amr: undefined }, () =>
        f.caller.deleteWorktree({ worktreeId, kilocodeOrganizationId: organizationId })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(f.begin).not.toHaveBeenCalled();
    expect(mocks.admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId,
      amr: undefined,
    });
  });

  it('cleans every root, including unopened roots beyond 200, and returns all descendants', async () => {
    const f = fixture(205, 15);
    const result = await f.caller.deleteWorktree({ worktreeId });
    expect(result.deletedSessionIds).toHaveLength(220);
    expect(new Set(result.deletedSessionIds).size).toBe(220);
    expect(result.cleanup).toBe('complete');
    expect(f.beginSession).toHaveBeenCalledTimes(205);
    expect(f.finishSession).toHaveBeenCalledTimes(205);
    expect(f.cleanup.mock.calls[0][0].sessionIds).toHaveLength(220);
    expect(f.deleteContent.mock.calls[0][0]).toEqual({ worktreeId, kiloUserId: userId });
    expect(f.complete.mock.invocationCallOrder[0]).toBeGreaterThan(
      f.finishSession.mock.invocationCallOrder.at(-1) ?? 0
    );
  });

  it('keeps discovery and retries after a partial runtime failure', async () => {
    const f = fixture(2, 2);
    f.cleanup.mockRejectedValueOnce(new Error('wrapper disconnected'));
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toMatchObject({
      success: true,
      cleanup: 'pending',
    });
    expect(f.finishSession).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.getState().runtimeLocations).toEqual([location]);
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toMatchObject({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1), kiloId(2), kiloId(3)],
      cleanup: 'complete',
    });
  });

  it('keeps completion retryable as pending after session metadata has already been erased', async () => {
    const f = fixture(1, 1);
    f.complete.mockRejectedValueOnce(new Error('R2 unavailable token=do-not-log'));
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1)],
      cleanup: 'pending',
    });
    expect(f.getState().completed).toBe(false);
    const completeDiagnostic = mocks.diagnostic.mock.calls.find(
      ([event, fields]) => event === 'worktree_deletion' && fields.phase === 'complete_pending'
    );
    expect(completeDiagnostic?.[1]).toMatchObject({ errorClass: 'Error' });
    expect(JSON.stringify(completeDiagnostic?.[1])).not.toContain('do-not-log');
    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1)],
      cleanup: 'complete',
    });
    expect(f.getState().completed).toBe(true);
  });

  it('returns pending when cleanup recording fails after content deletion', async () => {
    const f = fixture();
    const record = f.record.getMockImplementation();
    if (!record) throw new Error('Missing record fixture');
    let calls = 0;
    f.record.mockImplementation(async input => {
      calls += 1;
      if (calls === 2) throw new Error('worktree_cleanup_manifest_changed token=do-not-log');
      return record(input);
    });

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'pending',
    });
    expect(f.deleteContent).toHaveBeenCalledTimes(1);
    expect(f.finishSession).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.getState().completed).toBe(false);
    const recordDiagnostic = mocks.diagnostic.mock.calls.find(
      ([event, fields]) =>
        event === 'worktree_deletion' && fields.phase === 'record_cleanup_pending'
    );
    expect(recordDiagnostic?.[1]).toMatchObject({
      errorClass: 'Error',
      errorCode: 'worktree_cleanup_manifest_changed',
    });
    expect(JSON.stringify(recordDiagnostic?.[1])).not.toContain('do-not-log');
  });

  it('returns pending with a sanitized cause when a session finish fails', async () => {
    const f = fixture();
    f.finishSession.mockRejectedValueOnce(new Error('finish failed token=do-not-log'));

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0)],
      cleanup: 'pending',
    });
    expect(f.complete).not.toHaveBeenCalled();
    const finishDiagnostic = mocks.diagnostic.mock.calls.find(
      ([event, fields]) => event === 'worktree_deletion' && fields.phase === 'finish_pending'
    );
    expect(finishDiagnostic?.[1]).toMatchObject({ errorClass: 'Error' });
    expect(JSON.stringify(finishDiagnostic?.[1])).not.toContain('do-not-log');
  });

  it('reports sanitized causes for discovery and runtime cleanup failures', async () => {
    const f = fixture(2);
    f.beginSession.mockImplementation(async id =>
      id === workspaceId(0)
        ? Promise.reject(new Error('discovery failed token=do-not-log'))
        : location
    );
    f.cleanup.mockRejectedValueOnce(new Error('provider failed token=do-not-log'));

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toEqual({
      success: true,
      deletedSessionIds: [kiloId(0), kiloId(1)],
      cleanup: 'pending',
    });
    const discoveryDiagnostic = mocks.diagnostic.mock.calls.find(
      ([event, fields]) => event === 'worktree_deletion' && fields.phase === 'discovery_unavailable'
    );
    const cleanupDiagnostic = mocks.diagnostic.mock.calls.find(
      ([event, fields]) => event === 'worktree_cleanup_location' && fields.result === 'pending'
    );
    expect(discoveryDiagnostic?.[1]).toMatchObject({ errorClass: 'Error' });
    expect(cleanupDiagnostic?.[1]).toMatchObject({ errorClass: 'Error' });
    expect(JSON.stringify([discoveryDiagnostic?.[1], cleanupDiagnostic?.[1]])).not.toContain(
      'do-not-log'
    );
  });

  it('authorizes completed tombstones on retry without requiring surviving session rows', async () => {
    const f = fixture();
    await f.caller.deleteWorktree({ worktreeId, kilocodeOrganizationId: organizationId });
    const cleanupCalls = f.cleanup.mock.calls.length;
    await expect(
      f.caller.deleteWorktree({ worktreeId, kilocodeOrganizationId: organizationId })
    ).resolves.toMatchObject({ success: true, cleanup: 'complete' });
    expect(f.cleanup).toHaveBeenCalledTimes(cleanupCalls);
    f.membership.mockResolvedValue([]);
    await expect(
      f.caller.deleteWorktree({ worktreeId, kilocodeOrganizationId: organizationId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('records one manifest per phase regardless of the number of checkout directories', async () => {
    const f = fixture(17);
    mocks.getSession.mockImplementation((_env, ownerId: string, id: string) => {
      expect(ownerId).toBe(userId);
      return {
        beginWorktreeDeletion: async () => ({
          location: await f.beginSession(id),
          children: [],
          directory: `/workspace/${id}`,
        }),
        finishWorktreeDeletion: () => f.finishSession(id),
      };
    });

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toMatchObject({
      success: true,
      cleanup: 'complete',
    });
    expect(f.record).toHaveBeenCalledTimes(2);
    expect(f.record.mock.calls[0][0]).toEqual({
      worktreeId,
      kiloUserId: userId,
      runtimeLocations: [location],
    });
    expect(f.record.mock.calls[1][0]).toEqual({
      worktreeId,
      kiloUserId: userId,
      sessionIds: Array.from({ length: 17 }, (_, index) => kiloId(index)),
      completedRuntimeLocation: location,
    });
  });

  it('records cleanup exactly once for each runtime location', async () => {
    const f = fixture();
    const otherLocation = { sandboxId: 'usr-second-route', provider: 'vercel' as const };
    f.getState().runtimeLocations = [location, otherLocation];

    await expect(f.caller.deleteWorktree({ worktreeId })).resolves.toMatchObject({
      success: true,
      cleanup: 'complete',
    });
    expect(f.cleanup).toHaveBeenCalledTimes(2);
    expect(f.record).toHaveBeenCalledTimes(3);
    expect(f.record.mock.calls.slice(1).map(([input]) => input.completedRuntimeLocation)).toEqual([
      location,
      otherLocation,
    ]);
    expect(f.record.mock.calls.every(([input]) => !('directory' in input))).toBe(true);
  });
});
