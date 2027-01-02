import type {
  CloudAgentWorkspaceSummary,
  CloudAgentWorktreeId,
} from '@kilocode/session-ingest-contracts';
import {
  getWorktreeFileOutputSchema,
  refreshWorktreeChangesOutputSchema,
  worktreeFileIdentity,
  type GetWorktreeFileOutput,
  type RefreshWorktreeChangesOutput,
  type WorktreeChangesSnapshot,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorktreeChangesRefreshResult } from '../../control-plane/session/worktree-changes.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import {
  getHostedWorkspaceChangeFileInput,
  getHostedWorkspaceChangeFileOutput,
  getHostedWorkspaceChangesInput,
  getHostedWorkspaceChangesOutput,
  hostedWorkspaceChangeStatesSchema,
  refreshHostedWorkspaceChangesOutput,
  type HostedWorkspaceChangeComparison,
  type HostedWorkspaceChangeFile,
  type HostedWorkspaceChangeState,
} from '../../shared/hosted-workspace-changes.js';
import type { TRPCContext } from '../../types.js';
import { protectedProcedure } from '../auth.js';
import { getAuthorizedHostedWorkspace } from './hosted-workspace-access.js';

type WorkspaceRootSession = CloudAgentWorkspaceSummary['sessions'][number];
type SnapshotFile = WorktreeChangesSnapshot['files'][number];

type WorkspaceChangeStates = {
  snapshot: WorktreeChangesSnapshot | null;
  states: HostedWorkspaceChangeState[];
};

function sessionStub(
  ctx: Pick<TRPCContext, 'env'>,
  workspace: CloudAgentWorkspaceSummary,
  session: WorkspaceRootSession
) {
  return getSandboxSessionStub(ctx.env, workspace.userId, session.cloudAgentSessionId);
}

async function readSessionChangeStates(
  ctx: Pick<TRPCContext, 'env'>,
  workspace: CloudAgentWorkspaceSummary,
  session: WorkspaceRootSession
): Promise<WorkspaceChangeStates> {
  return await sessionStub(ctx, workspace, session).getWorktreeChangeStates();
}

async function parseSessionRefresh(
  result: Promise<WorktreeChangesRefreshResult>
): Promise<WorktreeChangesRefreshResult> {
  const raw = await result;
  const { states, ...refresh } = raw;
  const parsed = refreshWorktreeChangesOutputSchema.parse(refresh);
  const bundled =
    states === undefined ? undefined : hostedWorkspaceChangeStatesSchema.safeParse(states);
  return bundled?.success ? { ...parsed, states: bundled.data } : parsed;
}

function statesMatchSnapshot(
  snapshot: WorktreeChangesSnapshot,
  states: readonly HostedWorkspaceChangeState[]
): boolean {
  if (states.length !== snapshot.files.length) return false;
  return snapshot.files.every((file, index) => {
    const state = states[index];
    return (
      state !== undefined &&
      state.path === file.path &&
      state.scope === file.scope &&
      state.revision === file.revision
    );
  });
}

const SIBLING_PROBE_BATCH_SIZE = 6;

type SessionHit<T> =
  | { found: true; session: WorkspaceRootSession; value: T }
  | { found: false; session: null; value: null };

/**
 * Probes the first session alone so the common single-hit case stays at one
 * RPC, then fills the remaining sessions in bounded concurrent batches. Within
 * a batch the first hit in session order wins without waiting for later
 * siblings, and later batches are not dispatched. Errors are ignored when
 * another session yields a hit, but propagated when no session does.
 */
async function findSession<T>(
  sessions: readonly WorkspaceRootSession[],
  probe: (session: WorkspaceRootSession) => Promise<T | null>,
  fastPathFirst = true
): Promise<SessionHit<T>> {
  let remaining = sessions;
  let lastError: unknown;
  let hasError = false;

  if (fastPathFirst) {
    const [first, ...siblings] = sessions;
    if (first === undefined) return { found: false, session: null, value: null };
    try {
      const value = await probe(first);
      if (value !== null) return { found: true, session: first, value };
    } catch (error) {
      lastError = error;
      hasError = true;
    }
    remaining = siblings;
  }

  for (let index = 0; index < remaining.length; index += SIBLING_PROBE_BATCH_SIZE) {
    const batch = remaining.slice(index, index + SIBLING_PROBE_BATCH_SIZE);
    const outcomes = batch.map(session =>
      probe(session).then(
        value => ({ status: 'fulfilled' as const, value }),
        (reason: unknown) => ({ status: 'rejected' as const, reason })
      )
    );
    for (let offset = 0; offset < outcomes.length; offset += 1) {
      const session = batch[offset];
      const outcome = await outcomes[offset];
      if (session === undefined || outcome === undefined) continue;
      if (outcome.status === 'fulfilled') {
        if (outcome.value !== null) {
          return { found: true, session, value: outcome.value };
        }
      } else {
        lastError = outcome.reason;
        hasError = true;
      }
    }
  }

  if (hasError) throw lastError;
  return { found: false, session: null, value: null };
}

/**
 * The workspace's shared checkout is stored once per `worktreeId`, so every
 * root session reads the same durable snapshot. Any root with a saved capture
 * is therefore canonical; a sibling that has not reported yet is skipped
 * rather than treated as an empty workspace. The first session is the
 * refresh target when no root has a snapshot.
 */
async function resolveWorkspaceChangeStates(
  ctx: Pick<TRPCContext, 'env'>,
  workspace: CloudAgentWorkspaceSummary
): Promise<{ session: WorkspaceRootSession; result: WorkspaceChangeStates | null } | null> {
  const found = await findSession(workspace.sessions, async session => {
    const result = await readSessionChangeStates(ctx, workspace, session);
    return result.snapshot ? result : null;
  });
  if (found.found) return { session: found.session, result: found.value };
  const [session] = workspace.sessions;
  return session === undefined ? null : { session, result: null };
}

function repositoryIdentity(
  repository: NonNullable<WorktreeChangesSnapshot['repositories']>[number]
) {
  return { path: repository.path, repoFullName: repository.repoFullName };
}

function projectFile(
  file: SnapshotFile,
  state: HostedWorkspaceChangeState | undefined,
  repository: HostedWorkspaceChangeComparison['repository']
): HostedWorkspaceChangeFile {
  return {
    path: file.path,
    status: file.status,
    ...(file.scope === undefined ? {} : { scope: file.scope }),
    additions: file.additions,
    deletions: file.deletions,
    tracked: file.tracked,
    binary: file.binary,
    countsComplete: file.countsComplete,
    revision: file.revision,
    repository,
    diff: state?.diff ?? { status: 'omitted', reason: 'inconsistent' },
    content: state?.content ?? { status: 'unavailable', reason: 'inconsistent' },
  };
}

function comparisonFiles(
  snapshot: WorktreeChangesSnapshot,
  states: ReadonlyMap<string, HostedWorkspaceChangeState>
): HostedWorkspaceChangeFile[] {
  return snapshot.files.map(file =>
    projectFile(file, states.get(worktreeFileIdentity(file)), null)
  );
}

function buildComparisons(
  snapshot: WorktreeChangesSnapshot,
  states: HostedWorkspaceChangeState[]
): HostedWorkspaceChangeComparison[] | null {
  const byIdentity = new Map(states.map(state => [worktreeFileIdentity(state), state]));
  if (snapshot.repositories === undefined) {
    return [
      {
        repository: null,
        comparison: snapshot.comparison,
        truncated: snapshot.truncated,
        files: comparisonFiles(snapshot, byIdentity),
      },
    ];
  }
  const groups = snapshot.repositories.map(repository => ({
    repository,
    identity: repositoryIdentity(repository),
    prefix: repository.path === '' ? '' : `${repository.path}/`,
    files: [] as SnapshotFile[],
  }));
  const matchers = groups
    .slice()
    .sort((a, b) => b.repository.path.length - a.repository.path.length);
  for (const file of snapshot.files) {
    const group = matchers.find(candidate => file.path.startsWith(candidate.prefix));
    if (group === undefined) return null;
    group.files.push(file);
  }
  return groups.map(({ repository, identity, files }) => ({
    repository: identity,
    comparison: repository.comparison,
    truncated: snapshot.truncated || repository.truncated,
    files: files.map(file =>
      projectFile(file, byIdentity.get(worktreeFileIdentity(file)), identity)
    ),
  }));
}

function emptyChanges(workspaceId: CloudAgentWorktreeId, status: 'not_captured' | 'inconsistent') {
  return {
    status,
    workspaceId,
    revision: null,
    capturedAt: null,
    truncated: false,
    comparisons: null,
  };
}

function buildChanges(workspaceId: CloudAgentWorktreeId, result: WorkspaceChangeStates | null) {
  if (result?.snapshot == null) return emptyChanges(workspaceId, 'not_captured');
  const comparisons = buildComparisons(result.snapshot, result.states);
  if (comparisons === null) return emptyChanges(workspaceId, 'inconsistent');
  return {
    status: 'captured' as const,
    workspaceId,
    revision: result.snapshot.revision,
    capturedAt: result.snapshot.capturedAt,
    truncated: result.snapshot.truncated || comparisons.some(comparison => comparison.truncated),
    comparisons,
  };
}

async function readWorkspaceChanges(
  ctx: Pick<TRPCContext, 'env'>,
  workspace: CloudAgentWorkspaceSummary
) {
  const resolved = await resolveWorkspaceChangeStates(ctx, workspace);
  return buildChanges(workspace.workspaceId, resolved?.result ?? null);
}

function projectFileResult(result: GetWorktreeFileOutput) {
  switch (result.status) {
    case 'available':
    case 'omitted':
      return {
        status: result.status,
        file: result.file,
        capturedAt: result.capturedAt,
        comparison: result.comparison,
        currentRevision: null,
      };
    case 'not_captured':
      return {
        status: result.status,
        file: null,
        capturedAt: null,
        comparison: null,
        currentRevision: null,
      };
    case 'no_longer_listed':
    case 'stale':
      return {
        status: result.status,
        file: null,
        capturedAt: null,
        comparison: null,
        currentRevision: result.currentRevision,
      };
  }
}

export const getHostedWorkspaceChanges = protectedProcedure
  .input(getHostedWorkspaceChangesInput)
  .output(getHostedWorkspaceChangesOutput)
  .query(async ({ input, ctx }) => {
    const workspace = await getAuthorizedHostedWorkspace(ctx, input);
    return await readWorkspaceChanges(ctx, workspace);
  });

export const getHostedWorkspaceChangeFile = protectedProcedure
  .input(getHostedWorkspaceChangeFileInput)
  .output(getHostedWorkspaceChangeFileOutput)
  .query(async ({ input, ctx }) => {
    const workspace = await getAuthorizedHostedWorkspace(ctx, input);
    const found = await findSession(workspace.sessions, async session => {
      const result = getWorktreeFileOutputSchema.parse(
        await sessionStub(ctx, workspace, session).getWorktreeFile({
          path: input.path,
          ...(input.scope === undefined ? {} : { scope: input.scope }),
          expectedRevision: input.expectedRevision,
        })
      );
      return result.status === 'not_captured' ? null : result;
    });
    if (!found.found) {
      return projectFileResult({ status: 'not_captured' });
    }
    return projectFileResult(found.value);
  });

async function finishRefresh(
  ctx: Pick<TRPCContext, 'env'>,
  workspace: CloudAgentWorkspaceSummary,
  session: WorkspaceRootSession,
  refresh: WorktreeChangesRefreshResult,
  probed?: WorkspaceChangeStates
) {
  if (refresh.snapshot === null) {
    return {
      status: refresh.status,
      changes: buildChanges(workspace.workspaceId, null),
    };
  }
  if (refresh.snapshot.files.length === 0) {
    return {
      status: refresh.status,
      changes: buildChanges(workspace.workspaceId, { snapshot: refresh.snapshot, states: [] }),
    };
  }
  let states: WorkspaceChangeStates;
  if (refresh.states !== undefined && statesMatchSnapshot(refresh.snapshot, refresh.states)) {
    states = { snapshot: refresh.snapshot, states: refresh.states };
  } else if (
    probed?.snapshot != null &&
    refresh.status !== 'refreshed' &&
    probed.snapshot.revision === refresh.snapshot.revision &&
    probed.snapshot.capturedAt === refresh.snapshot.capturedAt
  ) {
    states = { snapshot: refresh.snapshot, states: probed.states };
  } else {
    states = await readSessionChangeStates(ctx, workspace, session);
  }
  return {
    status: refresh.status,
    changes: buildChanges(workspace.workspaceId, states),
  };
}

async function refreshSibling(
  ctx: Pick<TRPCContext, 'env'>,
  workspace: CloudAgentWorkspaceSummary,
  siblings: readonly WorkspaceRootSession[],
  firstFailure: { error: unknown } | null,
  fallbackStatus: RefreshWorktreeChangesOutput['status'] | null
) {
  const found = await findSession(
    siblings,
    async session => {
      const result = await readSessionChangeStates(ctx, workspace, session);
      return result.snapshot ? result : null;
    },
    false
  );
  if (!found.found) {
    if (firstFailure !== null) throw firstFailure.error;
    return {
      status: fallbackStatus ?? 'failed',
      changes: emptyChanges(workspace.workspaceId, 'not_captured'),
    };
  }
  const refresh = await parseSessionRefresh(
    sessionStub(ctx, workspace, found.session).refreshWorktreeChanges({
      includeChangeStates: true,
    })
  );
  return await finishRefresh(ctx, workspace, found.session, refresh, found.value);
}

export const refreshHostedWorkspaceChanges = protectedProcedure
  .input(getHostedWorkspaceChangesInput)
  .output(refreshHostedWorkspaceChangesOutput)
  .mutation(async ({ input, ctx }) => {
    const workspace = await getAuthorizedHostedWorkspace(ctx, input);
    const [first, ...siblings] = workspace.sessions;
    if (first === undefined) {
      return {
        status: 'failed' as const,
        changes: emptyChanges(workspace.workspaceId, 'not_captured'),
      };
    }
    let refresh: WorktreeChangesRefreshResult;
    try {
      refresh = await parseSessionRefresh(
        sessionStub(ctx, workspace, first).refreshWorktreeChanges({
          includeChangeStates: true,
        })
      );
    } catch (error) {
      if (siblings.length === 0) throw error;
      return await refreshSibling(ctx, workspace, siblings, { error }, null);
    }
    if (refresh.status !== 'refreshed' && refresh.snapshot === null && siblings.length > 0) {
      return await refreshSibling(ctx, workspace, siblings, null, refresh.status);
    }
    return await finishRefresh(ctx, workspace, first, refresh);
  });
