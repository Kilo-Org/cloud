import { readTrpcErrorEnvelopeField } from '@kilocode/app-shared/control-plane';
import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';
import {
  type CloudAgentWorktreeId,
  cloudAgentWorktreeIdSchema,
} from '@kilocode/session-ingest-contracts';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type ListedSessionRow =
  inferRouterOutputs<MobileRouter>['cliSessionsV2']['list']['cliSessions'][number];

/** The session-list fields a stacked-workspace candidate needs. */
type StackedWorkspaceSessionRow = Pick<
  ListedSessionRow,
  | 'session_id'
  | 'title'
  | 'organization_id'
  | 'cloud_agent_worktree_id'
  | 'git_branch'
  | 'git_url'
  | 'updated_at'
  | 'associatedPr'
>;

type StackedWorkspaceSourceOutput =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getStackedWorkspaceSource'];

/** The preflight fields the picker row and the prepare body read. */
export type StackedWorkspaceSourceSummary = Pick<
  StackedWorkspaceSourceOutput,
  | 'worktreeId'
  | 'repository'
  | 'platform'
  | 'branch'
  | 'prNumber'
  | 'basePushed'
  | 'githubIntegrationId'
>;

/** One recent personal workspace branch the person can stack a session on. */
export type StackedWorkspaceCandidate = {
  worktreeId: CloudAgentWorktreeId;
  sessionId: string;
  title: string | null;
  branch: string | null;
  repository: string | null;
  prNumber: number | null;
  updatedAt: string | null;
};

/** Why a stacked workspace cannot be used to start a session. */
type StackedWorkspaceErrorReason = 'unpushed' | 'ip-allow-list' | 'refused' | 'unavailable';

export type StackedWorkspaceErrorState = {
  status: 'error';
  candidate: StackedWorkspaceCandidate;
  reason: StackedWorkspaceErrorReason;
  /** The server's own sentence for a refusal, when it carried one. */
  message: string | null;
};

/**
 * One discriminated state for the stacked-workspace selection: nothing picked,
 * the preflight running, the resolved source ready to start from, or a refusal
 * the form shows and Start waits on.
 */
export type StackedWorkspaceSelectionState =
  | { status: 'idle' }
  | { status: 'loading'; candidate: StackedWorkspaceCandidate }
  | {
      status: 'ready';
      candidate: StackedWorkspaceCandidate;
      source: StackedWorkspaceSourceSummary;
    }
  | StackedWorkspaceErrorState;

const GITHUB_IP_ALLOW_LIST_ERROR = 'github_ip_allow_list';

const USER_REFUSAL_CODES: ReadonlySet<unknown> = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);

/**
 * The recoverable rows from the personal session list: only rows whose
 * `cloud_agent_worktree_id` is a real worktree id, deduplicated by worktree so
 * a workspace with several sessions is offered once (the newest row wins,
 * because the list is newest-first).
 */
export function buildStackedWorkspaceCandidates(
  rows: readonly StackedWorkspaceSessionRow[]
): StackedWorkspaceCandidate[] {
  const seen = new Set<CloudAgentWorktreeId>();
  const candidates: StackedWorkspaceCandidate[] = [];
  for (const row of rows) {
    if ((row.organization_id ?? null) === null) {
      const parsed = cloudAgentWorktreeIdSchema.safeParse(row.cloud_agent_worktree_id);
      if (parsed.success && !seen.has(parsed.data)) {
        seen.add(parsed.data);
        candidates.push({
          worktreeId: parsed.data,
          sessionId: row.session_id,
          title: row.title ?? null,
          branch: row.git_branch ?? null,
          repository: row.git_url ? formatGitUrlProject(row.git_url) : null,
          prNumber: row.associatedPr?.number ?? null,
          updatedAt: row.updated_at,
        });
      }
    }
  }
  return candidates;
}

/** Turn a preflight rejection into the refusal state the row renders. */
function classifyStackedWorkspaceError(
  error: unknown,
  candidate: StackedWorkspaceCandidate
): StackedWorkspaceErrorState {
  const upstreamCode = readTrpcErrorEnvelopeField(error, 'upstreamCode');
  const code = readTrpcErrorEnvelopeField(error, 'code');
  const message = error instanceof Error && error.message.trim().length > 0 ? error.message : null;
  if (upstreamCode === GITHUB_IP_ALLOW_LIST_ERROR) {
    return { status: 'error', candidate, reason: 'ip-allow-list', message };
  }
  if (USER_REFUSAL_CODES.has(code)) {
    return { status: 'error', candidate, reason: 'refused', message };
  }
  return { status: 'error', candidate, reason: 'unavailable', message: null };
}

/** Resolve the selection state from one preflight query's phase and result. */
export function resolveStackedWorkspaceSelectionState(params: {
  candidate: StackedWorkspaceCandidate | null;
  phase: 'loading' | 'success' | 'error';
  source?: StackedWorkspaceSourceSummary;
  error?: unknown;
}): StackedWorkspaceSelectionState {
  const { candidate } = params;
  if (candidate === null) {
    return { status: 'idle' };
  }
  if (params.phase === 'loading') {
    return { status: 'loading', candidate };
  }
  if (params.phase === 'error') {
    return classifyStackedWorkspaceError(params.error, candidate);
  }
  const source = params.source;
  if (source === undefined) {
    return { status: 'loading', candidate };
  }
  if (!source.basePushed) {
    return { status: 'error', candidate, reason: 'unpushed', message: null };
  }
  return { status: 'ready', candidate, source };
}

/** Whether the selection still needs resolving, which blocks Start. */
export function stackedWorkspaceBlocksStart(state: StackedWorkspaceSelectionState): boolean {
  return state.status === 'loading' || state.status === 'error';
}

/** The prepare-session fields a resolved stacked workspace contributes. */
export function stackedWorkspacePrepareInput(
  state: StackedWorkspaceSelectionState
): { worktreeId: CloudAgentWorktreeId; baseBranch: string } | null {
  if (state.status !== 'ready') {
    return null;
  }
  return { worktreeId: state.candidate.worktreeId, baseBranch: state.source.branch };
}

/** The row's primary label: the branch, else the session title or id. */
export function stackedWorkspaceCandidateLabel(candidate: StackedWorkspaceCandidate): string {
  return candidate.branch ?? candidate.title ?? candidate.sessionId;
}
