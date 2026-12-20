/**
 * Preflight state for stacking a new session on an existing workspace. The
 * server resolves the parent branch and repository head; until that answer
 * says the base branch is pushed, Start must stay blocked.
 */

export type StackedWorkspaceSource = {
  worktreeId: string;
  repository: string;
  gitUrl: string;
  platform: 'github' | 'gitlab' | 'bitbucket' | 'git';
  branch: string;
  prNumber: number | null;
  basePushed: boolean;
  githubIntegrationId: string | null;
  providerInput: {
    githubRepo?: string;
    githubIntegrationId?: string | null;
    gitlabProject?: string;
    bitbucketRepo?: {
      fullName: string;
      workspaceUuid: string;
      repositoryUuid: string;
    };
    publicRepoUrl?: string;
  };
};

export type StackedWorkspacePreflight =
  | { status: 'idle' }
  | { status: 'checking'; worktreeId: string }
  | { status: 'ready'; worktreeId: string; source: StackedWorkspaceSource }
  | { status: 'unpushed'; worktreeId: string; source: StackedWorkspaceSource }
  | { status: 'refused'; worktreeId: string; message: string }
  | { status: 'error'; worktreeId: string; message: string };

type StackedWorkspaceBlockedReason =
  | { readonly kind: 'checking' }
  | { readonly kind: 'unpushed'; readonly branch: string }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

const USER_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
]);

function isUserRefusalCode(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && USER_REFUSAL_CODES.has(code);
}

export function resolveStackedWorkspacePreflight(input: {
  worktreeId: string | null;
  isPending: boolean;
  isError: boolean;
  errorMessage?: string | null;
  errorCode?: string | null;
  source?: StackedWorkspaceSource | null;
}): StackedWorkspacePreflight {
  const worktreeId = input.worktreeId;
  if (worktreeId === null || worktreeId.length === 0) {
    return { status: 'idle' };
  }
  if (input.isError) {
    const message = input.errorMessage ?? '';
    return isUserRefusalCode(input.errorCode)
      ? { status: 'refused', worktreeId, message }
      : { status: 'error', worktreeId, message };
  }
  const source = input.source ?? null;
  if (input.isPending || source === null || source.worktreeId !== worktreeId) {
    return { status: 'checking', worktreeId };
  }
  if (!source.basePushed) {
    return { status: 'unpushed', worktreeId, source };
  }
  return { status: 'ready', worktreeId, source };
}

/** Whether a stacked preflight allows Start: no selection, or a pushed base. */
export function canStartStackedWorkspaceSession(preflight: StackedWorkspacePreflight): boolean {
  return preflight.status === 'idle' || preflight.status === 'ready';
}

export function stackedWorkspaceBlockedReason(
  preflight: StackedWorkspacePreflight
): StackedWorkspaceBlockedReason | null {
  switch (preflight.status) {
    case 'idle':
    case 'ready': {
      return null;
    }
    case 'checking': {
      return { kind: 'checking' };
    }
    case 'unpushed': {
      return { kind: 'unpushed', branch: preflight.source.branch };
    }
    case 'refused': {
      return { kind: 'refused', message: preflight.message };
    }
    case 'error': {
      return { kind: 'error', message: preflight.message };
    }
    default: {
      return null;
    }
  }
}
