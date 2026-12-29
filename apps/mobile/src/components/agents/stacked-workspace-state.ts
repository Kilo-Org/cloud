import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';
import {
  type CloudAgentWorktreeId,
  cloudAgentWorktreeIdSchema,
} from '@kilocode/session-ingest-contracts';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type NewSessionRepository } from '@/components/agents/new-session-repository-state';
import { type StoredSession } from '@/lib/hooks/use-agent-sessions';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import {
  isRetryableTrpcError,
  isTrpcClientError,
  readTrpcErrorField,
  readTrpcServerMessage,
} from '@/lib/trpc-error';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
export type StackedWorkspaceSource = RouterOutputs['cloudAgentNext']['getStackedWorkspaceSource'];

type StackedWorkspaceSessionRow = Pick<
  StoredSession,
  'cloud_agent_worktree_id' | 'git_url' | 'git_branch' | 'title'
> & {
  associatedPr?: { number: number } | null;
};

export type StackedWorkspaceCandidate = {
  worktreeId: CloudAgentWorktreeId;
  repository: string;
  branch: string;
  title: string;
  prNumber: number | null;
};

type StackedWorkspacePreflightStatus = 'idle' | 'loading' | 'invalid' | 'error' | 'ready';

export type StackedWorkspacePreflight = {
  status: StackedWorkspacePreflightStatus;
  target: StackedWorkspaceCandidate | null;
  repository: NewSessionRepository | null;
  baseBranch: string | null;
  /** Inline refusal copy for an invalid, failed, or unsupported source. */
  message: string | null;
  /** Whether asking the preflight again can plausibly succeed. */
  retryable: boolean;
};

const GITHUB_IP_ALLOW_LIST_UPSTREAM_CODE = 'github_ip_allow_list';

/** Parse a worktree id from the recent-workspace or fixture input. */
export function parseStackedWorktreeId(
  value: string | null | undefined
): CloudAgentWorktreeId | null {
  if (value === null || value === undefined || value.length === 0) {
    return null;
  }
  const parsed = cloudAgentWorktreeIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Recent personal workspaces, newest first, derived from the session list: one
 * row per valid worktree id, with the branch and repository its most recent
 * session reported.
 */
export function buildStackedWorkspaceCandidates(
  rows: readonly StackedWorkspaceSessionRow[]
): StackedWorkspaceCandidate[] {
  const candidates: StackedWorkspaceCandidate[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const worktreeId = parseStackedWorktreeId(row.cloud_agent_worktree_id);
    if (worktreeId !== null && !seen.has(worktreeId)) {
      seen.add(worktreeId);
      const repository = row.git_url ? formatGitUrlProject(row.git_url) : '';
      const branch = sessionBranchLabel(row.git_branch) ?? '';
      candidates.push({
        worktreeId,
        repository,
        branch,
        title: (row.title ?? '').trim() || repository || branch || worktreeId,
        prNumber: row.associatedPr?.number ?? null,
      });
    }
  }
  return candidates;
}

/** The one label both the trigger and the picker rows show for a workspace. */
export function stackedWorkspaceDisplayLabel(workspace: {
  worktreeId: string;
  repository: string;
  branch: string;
  title: string;
}): string {
  const parts = [workspace.repository, workspace.branch].filter(part => part.length > 0);
  if (parts.length > 0) {
    return parts.join(' · ');
  }
  return workspace.title.length > 0 ? workspace.title : workspace.worktreeId;
}

/**
 * Map the preflight source onto the repository row the create body already
 * understands. Public git sources and Bitbucket sources without their uuids
 * cannot be represented by this form, so they stay unstackable here.
 */
export function stackedWorkspaceRepositoryFromSource(
  source: StackedWorkspaceSource
): NewSessionRepository | null {
  if (source.platform === 'github') {
    const fullName = (source.providerInput.githubRepo ?? source.repository).trim();
    return fullName.length > 0 ? { platform: 'github', fullName, isPrivate: false } : null;
  }
  if (source.platform === 'gitlab') {
    const fullName = (source.providerInput.gitlabProject ?? source.repository).trim();
    return fullName.length > 0 ? { platform: 'gitlab', fullName, isPrivate: false } : null;
  }
  if (source.platform === 'bitbucket') {
    const repository = source.providerInput.bitbucketRepo;
    if (repository === undefined) {
      return null;
    }
    const fullName = repository.fullName.trim();
    if (
      fullName.length === 0 ||
      repository.workspaceUuid.length === 0 ||
      repository.repositoryUuid.length === 0
    ) {
      return null;
    }
    return {
      platform: 'bitbucket',
      fullName,
      isPrivate: false,
      workspaceUuid: repository.workspaceUuid,
      repositoryUuid: repository.repositoryUuid,
    };
  }
  return null;
}

function stackedWorkspaceBaseBranch(
  source: StackedWorkspaceSource,
  targetBranch: string
): string | null {
  if (source.branch.length > 0) {
    return source.branch;
  }
  return targetBranch.length > 0 ? targetBranch : null;
}

type StackedWorkspacePreflightError = {
  ipAllowListMessage: string | null;
  refusalMessage: string | null;
  retryable: boolean;
};

/**
 * Classify the preflight query's failure: an upstream GitHub IP allow-list
 * refusal and an authored tRPC refusal each keep the server's sentence; every
 * other failure falls back to the caller's neutral copy and reports whether
 * retrying can succeed.
 */
export function classifyStackedWorkspacePreflightError(
  error: unknown
): StackedWorkspacePreflightError {
  if (!isTrpcClientError(error)) {
    return { ipAllowListMessage: null, refusalMessage: null, retryable: true };
  }
  const upstreamCode = readTrpcErrorField(error, 'upstreamCode');
  const message = readTrpcServerMessage(error) ?? null;
  return {
    ipAllowListMessage: upstreamCode === GITHUB_IP_ALLOW_LIST_UPSTREAM_CODE ? message : null,
    refusalMessage: message,
    retryable: isRetryableTrpcError(error),
  };
}

/**
 * The picker's one preflight state machine: no target, invalid target, loading,
 * refusal/error, or a ready source carrying the resolved repository and base
 * branch. Start is blocked for every state except ready.
 */
export function resolveStackedWorkspacePreflight(input: {
  target: StackedWorkspaceCandidate | null;
  parsedWorktreeId: CloudAgentWorktreeId | null;
  source: StackedWorkspaceSource | null;
  isLoading: boolean;
  isError: boolean;
  retryableError: boolean;
  ipAllowListMessage: string | null;
  refusalMessage: string | null;
  messages: {
    unavailable: string;
    unsupported: string;
    retryable: string;
    baseNotPushed: (branch: string) => string;
  };
}): StackedWorkspacePreflight {
  const { target, parsedWorktreeId, source, isLoading, isError, messages } = input;
  if (target === null) {
    return {
      status: 'idle',
      target: null,
      repository: null,
      baseBranch: null,
      message: null,
      retryable: false,
    };
  }
  if (parsedWorktreeId === null) {
    return {
      status: 'invalid',
      target,
      repository: null,
      baseBranch: null,
      message: messages.unavailable,
      retryable: false,
    };
  }
  if (isError) {
    const message =
      input.ipAllowListMessage ??
      input.refusalMessage ??
      (input.retryableError ? messages.retryable : messages.unavailable);
    return {
      status: 'error',
      target,
      repository: null,
      baseBranch: null,
      message,
      retryable: input.retryableError,
    };
  }
  if (isLoading) {
    return {
      status: 'loading',
      target,
      repository: null,
      baseBranch: null,
      message: null,
      retryable: false,
    };
  }
  if (source === null) {
    return {
      status: 'error',
      target,
      repository: null,
      baseBranch: null,
      message: messages.unavailable,
      retryable: false,
    };
  }
  const repository = stackedWorkspaceRepositoryFromSource(source);
  if (repository === null) {
    return {
      status: 'error',
      target,
      repository: null,
      baseBranch: null,
      message: messages.unsupported,
      retryable: false,
    };
  }
  const baseBranch = stackedWorkspaceBaseBranch(source, target.branch);
  if (baseBranch === null) {
    return {
      status: 'error',
      target,
      repository: null,
      baseBranch: null,
      message: messages.unavailable,
      retryable: false,
    };
  }
  if (!source.basePushed) {
    return {
      status: 'error',
      target,
      repository,
      baseBranch: null,
      message: messages.baseNotPushed(baseBranch),
      retryable: false,
    };
  }
  return { status: 'ready', target, repository, baseBranch, message: null, retryable: false };
}
