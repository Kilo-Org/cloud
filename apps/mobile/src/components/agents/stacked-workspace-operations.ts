/**
 * Pure branch-operation ordering and retry rules shared by the stacked
 * workspace sheet and its tests. The server owns the actual git work; this
 * module decides which layers run, when a stack stops, and what the conflict
 * follow-up prompt says.
 */

export type WorktreeBranchOperation = 'sync' | 'restack';

type WorktreeBranchOperationRefusalReason =
  | 'turn_running'
  | 'dirty_worktree'
  | 'branch_owned_by_sibling'
  | 'remote_branch_missing'
  | 'branch_mismatch'
  | 'missing_upstream_sha'
  | 'rebase_in_progress'
  | 'lease_rejected'
  | 'remote_branch_not_changed';

type BranchOperationBase = {
  operation: WorktreeBranchOperation;
  baseBranch: string | null;
  baseSha: string | null;
  previousRemoteSha: string | null;
  remoteSha: string | null;
  headSha: string;
};

type WorktreeBranchOperationChangedResult = BranchOperationBase & {
  status: 'changed' | 'unchanged';
  branch: string;
};

type WorktreeBranchOperationConflictResult = BranchOperationBase & {
  status: 'conflict';
  branch: string;
  files: string[];
  command: string;
  instruction: string;
};

type WorktreeBranchOperationRefusedResult = Omit<BranchOperationBase, 'headSha'> & {
  status: 'refused';
  branch: string | null;
  headSha: string | null;
  reason: WorktreeBranchOperationRefusalReason;
  message: string;
};

export type WorktreeBranchOperationResult =
  | WorktreeBranchOperationChangedResult
  | WorktreeBranchOperationConflictResult
  | WorktreeBranchOperationRefusedResult;

export type WorktreeBranchOperationTarget = {
  worktreeId: string;
  cloudAgentSessionId: string;
  branch: string | null;
  baseBranch: string | null;
  label: string;
  prNumber: number | null;
  prState: string | null;
  prUrl: string | null;
  stackNumber: number | null;
  stackPosition: number | null;
  isRoot: boolean;
};

type RestackStackStep = {
  target: WorktreeBranchOperationTarget;
  result: WorktreeBranchOperationResult;
};

export type RestackStackResult = {
  results: RestackStackStep[];
  stopped: RestackStackStep | null;
};

export type StackedWorkspaceActionsState =
  | { status: 'loading' }
  | { status: 'empty' }
  | { status: 'error'; message: string }
  | {
      status: 'ready';
      worktreeId: string;
      cloudAgentSessionId: string;
      branch: string | null;
      baseBranch: string | null;
      stack: readonly WorktreeBranchOperationTarget[];
      currentWorktreeId: string;
    };

export type StackedWorkspaceConflictState = {
  target: WorktreeBranchOperationTarget | null;
  instruction: string;
  files: readonly string[];
};

type WorkspaceSummaryInputRow = {
  worktreeId: string;
  name?: string | null;
  defaultTitle?: string | null;
  branch?: string | null;
  baseBranch?: string | null;
  parentWorktreeId?: string | null;
  cloudAgentSessionId?: string | null;
  latestOpenSessionId?: string | null;
  pr?: {
    number?: number | null;
    url?: string | null;
    state?: string | null;
    stackNumber?: number | null;
    stackPosition?: number | null;
  } | null;
};

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function compareRows(a: WorkspaceSummaryInputRow, b: WorkspaceSummaryInputRow): number {
  const aPosition = a.pr?.stackPosition ?? Number.POSITIVE_INFINITY;
  const bPosition = b.pr?.stackPosition ?? Number.POSITIVE_INFINITY;
  if (aPosition !== bPosition) {
    return aPosition - bPosition;
  }
  return compareText(a.branch ?? '', b.branch ?? '') || compareText(a.worktreeId, b.worktreeId);
}

function rowLabel(row: WorkspaceSummaryInputRow): string {
  return row.name ?? row.defaultTitle ?? row.branch ?? row.worktreeId;
}

/**
 * Turn a workspace detail read into ordered branch-operation targets. The
 * current worktree's session id always wins for the current row so an
 * operation targets the chat the person is looking at; other layers use the
 * session id the summary reports.
 */
export function buildWorkspaceOperationTargets(
  rows: readonly WorkspaceSummaryInputRow[],
  options: { currentWorktreeId: string; currentCloudAgentSessionId: string | null }
): WorktreeBranchOperationTarget[] {
  const byId = new Map(rows.map(row => [row.worktreeId, row]));
  const ordered: WorkspaceSummaryInputRow[] = [];
  const seen = new Set<string>();
  const children = new Map<string, WorkspaceSummaryInputRow[]>();
  for (const row of rows) {
    if (row.parentWorktreeId) {
      const list = children.get(row.parentWorktreeId) ?? [];
      list.push(row);
      children.set(row.parentWorktreeId, list);
    }
  }
  for (const list of children.values()) {
    list.sort(compareRows);
  }

  // Walk up from the current worktree to the root so the stack starts at its
  // root even when the server returned the rows in another order.
  const path: WorkspaceSummaryInputRow[] = [];
  const guard = new Set<string>();
  let cursor = byId.get(options.currentWorktreeId);
  while (cursor && !guard.has(cursor.worktreeId)) {
    guard.add(cursor.worktreeId);
    path.unshift(cursor);
    cursor = cursor.parentWorktreeId ? byId.get(cursor.parentWorktreeId) : undefined;
  }
  const root = path[0];
  const visit = (row: WorkspaceSummaryInputRow): void => {
    if (seen.has(row.worktreeId)) {
      return;
    }
    seen.add(row.worktreeId);
    ordered.push(row);
    for (const child of children.get(row.worktreeId) ?? []) {
      visit(child);
    }
  };
  if (root) {
    visit(root);
  }
  for (const row of [...rows].sort(compareRows)) {
    visit(row);
  }

  const targets = ordered.map((row, index) => {
    const cloudAgentSessionId =
      row.worktreeId === options.currentWorktreeId
        ? (options.currentCloudAgentSessionId ??
          row.cloudAgentSessionId ??
          row.latestOpenSessionId ??
          '')
        : (row.cloudAgentSessionId ?? row.latestOpenSessionId ?? '');
    return {
      worktreeId: row.worktreeId,
      cloudAgentSessionId,
      branch: row.branch ?? null,
      baseBranch: row.baseBranch ?? null,
      label: rowLabel(row),
      prNumber: row.pr?.number ?? null,
      prState: row.pr?.state ?? null,
      prUrl: row.pr?.url ?? null,
      stackNumber: row.pr?.stackNumber ?? null,
      stackPosition: row.pr?.stackPosition ?? index,
      isRoot: index === 0,
    } satisfies WorktreeBranchOperationTarget;
  });
  return targets;
}

/** Restack layers under the root, top-down, skipping rows with no live session. */
export function orderRestackTargets(
  targets: readonly WorktreeBranchOperationTarget[]
): WorktreeBranchOperationTarget[] {
  return targets.filter(target => !target.isRoot && Boolean(target.cloudAgentSessionId));
}

export function isCompletedBranchOperation(result: WorktreeBranchOperationResult): boolean {
  return result.status === 'changed' || result.status === 'unchanged';
}

const completed = isCompletedBranchOperation;

export function createRefusedBranchOperationResult(
  operation: WorktreeBranchOperation,
  reason: WorktreeBranchOperationRefusalReason,
  message: string
): WorktreeBranchOperationRefusedResult {
  return {
    status: 'refused',
    operation,
    branch: null,
    baseBranch: null,
    baseSha: null,
    previousRemoteSha: null,
    remoteSha: null,
    headSha: null,
    reason,
    message,
  };
}

/**
 * Restack every layer in order, stopping at the first conflict or refusal. A
 * restack layer that settles as a sync is retried once so the server has a
 * chance to apply the actual rebase; a second non-restack answer stops the
 * stack and reports that layer.
 */
export function restackStackTargets(
  targets: readonly WorktreeBranchOperationTarget[],
  restack: (target: WorktreeBranchOperationTarget) => Promise<WorktreeBranchOperationResult>
): Promise<RestackStackResult> {
  const results: RestackStackStep[] = [];
  const pending = orderRestackTargets(targets);
  const runFrom = async (index: number): Promise<RestackStackResult> => {
    const target = pending[index];
    if (target === undefined) {
      return { results, stopped: null };
    }
    let result = await restack(target);
    if (completed(result) && result.operation === 'sync') {
      result = await restack(target);
      if (!completed(result) || result.operation !== 'restack') {
        return { results, stopped: { target, result } };
      }
    }
    results.push({ target, result });
    if (!completed(result)) {
      return { results, stopped: { target, result } };
    }
    return runFrom(index + 1);
  };
  return runFrom(0);
}

/** Build the prompt that hands a conflicted restack to the workspace's agent. */
export function buildBranchConflictInstruction(
  target: Pick<WorktreeBranchOperationTarget, 'label' | 'branch' | 'baseBranch'>,
  result: WorktreeBranchOperationResult
): string {
  if (result.status === 'conflict' && result.instruction.trim().length > 0) {
    return result.instruction;
  }
  const resultBranch = 'branch' in result ? result.branch : null;
  const branch = resultBranch ?? target.branch ?? 'the current branch';
  const base = target.baseBranch ? `origin/${target.baseBranch}` : 'the new base';
  const command = result.status === 'conflict' ? result.command : `git rebase --onto ${base}`;
  const files =
    result.status === 'conflict' && result.files.length > 0
      ? `Resolve the conflicts in ${result.files.join(', ')}.`
      : 'Resolve the conflicts.';
  return [
    `Restack \`${branch}\` in ${target.label} with \`${command}\`.`,
    files,
    'Run the relevant tests, then push with `--force-with-lease` only for this worktree’s own branch.',
    'message' in result && result.message ? `The branch operation reported: ${result.message}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}
