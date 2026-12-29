import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  getWorktreeChangesOutputSchema,
  worktreeFileIdentity,
  type GetWorktreeChangesOutput,
  type RefreshWorktreeChangesOutput,
  type WorktreeChangesSnapshot,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';

export type WorktreeChangesViewMode = 'flat' | 'tree';

export type WorktreeChangesFile = WorktreeChangesSnapshot['files'][number];

export const WORKTREE_CHANGES_OPENING_REFRESH_MAX_AGE_MS = 30_000;

export type WorktreeChangesRefreshSignal = {
  cloudSessionId: string;
  revision?: number;
};

/**
 * Whether opening the Changes panel must request a fresh capture instead of
 * reusing the saved snapshot. Fresh snapshots avoid a sandbox capture and a
 * Durable Object snapshot rewrite on every panel open, while a failed read,
 * stale capture, or newer announced revision still refreshes automatically.
 */
export function shouldRefreshWorktreeChangesOnOpen({
  snapshot,
  savedReadFailed,
  refreshSignal,
  cloudAgentSessionId,
  now = Date.now(),
  maxAgeMs = WORKTREE_CHANGES_OPENING_REFRESH_MAX_AGE_MS,
}: {
  snapshot: WorktreeChangesSnapshot | null | undefined;
  savedReadFailed: boolean;
  refreshSignal?: WorktreeChangesRefreshSignal | null;
  cloudAgentSessionId: string;
  now?: number;
  maxAgeMs?: number;
}): boolean {
  if (savedReadFailed) return true;
  if (!snapshot) return true;
  if (
    refreshSignal?.cloudSessionId === cloudAgentSessionId &&
    refreshSignal.revision !== undefined &&
    refreshSignal.revision > snapshot.revision
  ) {
    return true;
  }
  const capturedAt = Date.parse(snapshot.capturedAt);
  if (!Number.isFinite(capturedAt)) return true;
  return Math.abs(now - capturedAt) >= maxAgeMs;
}

type WorktreeChangesScope = {
  /** The signed-in user: another account's snapshot is never served from here. */
  userId: string;
  cloudAgentSessionId: string;
  organizationId?: string;
  worktreeId?: string;
};

export function getWorktreeChangesQueryKey({
  userId,
  cloudAgentSessionId,
  organizationId,
  worktreeId,
}: WorktreeChangesScope) {
  return [
    'worktree-changes',
    userId,
    organizationId ?? null,
    worktreeId === undefined ? ['session', cloudAgentSessionId] : ['worktree', worktreeId],
  ] as const;
}

export function matchesWorktreeChangesQueryKey(
  queryKey: QueryKey,
  { worktreeId }: { worktreeId?: string } = {}
): boolean {
  if (queryKey[0] !== 'worktree-changes' || queryKey.length !== 4) return false;
  const scope = queryKey[3];
  return Array.isArray(scope) && scope[0] === 'worktree' && scope[1] === worktreeId;
}

export function getWorktreeFileQueryKey({
  path,
  scope: fileScope,
  expectedRevision,
  ...scope
}: WorktreeChangesScope & {
  path: string;
  scope?: WorktreeChangesFile['scope'];
  expectedRevision: number;
}) {
  return [
    ...getWorktreeChangesQueryKey(scope),
    'file',
    fileScope ?? null,
    path,
    expectedRevision,
  ] as const;
}

export type WorktreeChangesTreeNode =
  | {
      kind: 'directory';
      name: string;
      path: string;
      children: WorktreeChangesTreeNode[];
    }
  | {
      kind: 'file';
      name: string;
      path: string;
      file: WorktreeChangesFile;
    };

export function getWorktreeChangesTotals(
  snapshot: WorktreeChangesSnapshot | null | undefined
): { fileCount: number; additions: number; deletions: number; countsComplete: boolean } | null {
  if (!snapshot) return null;

  let additions = 0;
  let deletions = 0;
  let countsComplete = !snapshot.truncated;

  for (const file of snapshot.files) {
    if (file.binary) continue;
    additions += file.additions;
    deletions += file.deletions;
    countsComplete = countsComplete && file.countsComplete;
  }

  return {
    fileCount: new Set(snapshot.files.map(file => file.path)).size,
    additions,
    deletions,
    countsComplete,
  };
}

export const getWorktreeChangesFileKey = worktreeFileIdentity;

export function groupWorktreeChangesByScope(files: readonly WorktreeChangesFile[]) {
  const sections = [
    {
      label: 'Uncommitted',
      scope: 'uncommitted' as const,
      files: files.filter(file => file.scope === 'uncommitted'),
    },
    {
      label: 'Against base branch',
      scope: 'against-base-branch' as const,
      files: files.filter(file => file.scope === 'against-base-branch'),
    },
  ];
  const legacy = files.filter(file => file.scope === undefined);
  return legacy.length > 0
    ? [...sections, { label: 'Saved changes', scope: undefined, files: legacy }]
    : sections;
}

export type WorktreeChangesRepositoryGroup = {
  repoFullName: string;
  baseRef: string;
  truncated: boolean;
  files: WorktreeChangesFile[];
};

/**
 * `files` of a multi-repository snapshot, grouped by repository. A file
 * belongs to the repository with the longest `path` that prefixes it, and a
 * repository without files is left out. Returns null when the snapshot has
 * fewer than two repositories (V1 or a single V2 repository) or a file belongs
 * to none, so the caller shows the plain list.
 */
export function groupWorktreeChangesByRepository(
  snapshot: WorktreeChangesSnapshot | null | undefined,
  files: readonly WorktreeChangesFile[]
): WorktreeChangesRepositoryGroup[] | null {
  const repositories = snapshot?.repositories;
  if (!snapshot || !repositories || repositories.length < 2) return null;

  const byLongestPath = [...repositories].sort((a, b) => b.path.length - a.path.length);
  const groups = new Map<string, WorktreeChangesRepositoryGroup>(
    repositories.map(repository => [
      repository.path,
      {
        repoFullName: repository.repoFullName,
        baseRef: repository.comparison.baseRef,
        truncated: repository.truncated,
        files: [],
      },
    ])
  );
  for (const file of files) {
    const owner = byLongestPath.find(
      repository => repository.path === '' || file.path.startsWith(`${repository.path}/`)
    );
    if (!owner) return null;
    groups.get(owner.path)?.files.push(file);
  }
  return [...groups.values()].filter(group => group.files.length > 0);
}

export function deserializeWorktreeChangesViewMode(value: string): WorktreeChangesViewMode {
  try {
    const mode: unknown = JSON.parse(value);
    return mode === 'flat' || mode === 'tree' ? mode : 'flat';
  } catch {
    return 'flat';
  }
}

export function groupWorktreeChangesByDirectory(
  files: readonly WorktreeChangesFile[]
): { directory: string; files: WorktreeChangesFile[] }[] {
  const directories = new Map<string, WorktreeChangesFile[]>();

  for (const file of files) {
    const separator = file.path.lastIndexOf('/');
    const directory = separator === -1 ? '' : file.path.slice(0, separator);
    const group = directories.get(directory);
    if (group) group.push(file);
    else directories.set(directory, [file]);
  }

  return Array.from(directories, ([directory, files]) => ({
    directory,
    files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  })).sort((a, b) => (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0));
}

export function resolveWorktreeChangesSelection(
  selectedPath: string | null,
  files: readonly WorktreeChangesFile[]
): string | null {
  let selectedFound = false;
  let bestRank = Infinity;
  let bestDirectory: string | undefined;
  let bestPath = '';
  let bestKey: string | null = null;

  for (const file of files) {
    const scope = file.scope;
    const path = file.path;
    const key = worktreeFileIdentity({ path, scope });
    if (selectedPath !== null && key === selectedPath) selectedFound = true;

    let rank: number;
    if (scope === 'uncommitted') rank = 0;
    else if (scope === 'against-base-branch') rank = 1;
    else if (scope === undefined) rank = 2;
    else continue;

    if (rank > bestRank) continue;
    const separator = path.lastIndexOf('/');
    const directory = separator === -1 ? '' : path.slice(0, separator);
    if (
      rank < bestRank ||
      bestDirectory === undefined ||
      directory < bestDirectory ||
      (directory === bestDirectory && path < bestPath)
    ) {
      bestRank = rank;
      bestDirectory = directory;
      bestPath = path;
      bestKey = key;
    }
  }

  if (selectedPath && selectedFound) return selectedPath;
  return bestKey;
}

export function formatWorktreeChangesBaseBranch(baseRef: string): string {
  return baseRef.replace(/^refs\/remotes\/[^/]+\//, '');
}

export function buildWorktreeChangesTree(
  files: readonly WorktreeChangesFile[]
): WorktreeChangesTreeNode[] {
  const tree: WorktreeChangesTreeNode[] = [];
  const directories = new Map<string, Extract<WorktreeChangesTreeNode, { kind: 'directory' }>>();

  for (const file of files) {
    const parts = file.path.split('/');
    let siblings = tree;
    let path = '';

    for (const [index, name] of parts.entries()) {
      if (index === parts.length - 1) {
        siblings.push({ kind: 'file', name, path: file.path, file });
        break;
      }

      path = index === 0 ? name : `${path}/${name}`;
      let directory = directories.get(path);
      if (!directory) {
        directory = { kind: 'directory', name, path, children: [] };
        directories.set(path, directory);
        siblings.push(directory);
      }
      siblings = directory.children;
    }
  }

  const compareNodes = (a: WorktreeChangesTreeNode, b: WorktreeChangesTreeNode): number => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  };

  tree.sort(compareNodes);
  for (const directory of directories.values()) {
    directory.children.sort(compareNodes);
  }
  return tree;
}

/** Saved-changes requires a control-plane `workspace_*` id; retired `agent_*` ids are rejected. */
export function canOpenWorktreeChanges(
  cloudAgentSessionId: string | null | undefined,
  isReadOnly: boolean
): boolean {
  return !isReadOnly && cloudAgentSessionId != null && isControlPlaneSessionId(cloudAgentSessionId);
}

/**
 * Validated cached snapshots by reference. Structural sharing sees the same
 * `previous` object across updates, so validating each distinct object once
 * keeps the full shape check without re-parsing the cached snapshot every time.
 * Normalized legacy outputs are also registered under their own reference so a
 * subsequent comparison does not re-validate them. Entries are reclaimed with
 * their keys.
 */
const validatedWorktreeChanges = new WeakMap<object, GetWorktreeChangesOutput | null>();

function validateWorktreeChanges(value: unknown): GetWorktreeChangesOutput {
  if (value && typeof value === 'object') {
    const cached = validatedWorktreeChanges.get(value);
    if (cached) return cached;
    if (cached === null) return getWorktreeChangesOutputSchema.parse(value);
  }
  const parsed = getWorktreeChangesOutputSchema.safeParse(value);
  if (!parsed.success) {
    if (value && typeof value === 'object') validatedWorktreeChanges.set(value, null);
    throw parsed.error;
  }
  const snapshot = (value as { snapshot: unknown }).snapshot;
  const isCurrentSnapshot =
    snapshot === null ||
    (typeof snapshot === 'object' &&
      snapshot !== null &&
      (snapshot as { schemaVersion?: unknown }).schemaVersion === WORKTREE_CHANGES_SCHEMA_VERSION);
  const result = isCurrentSnapshot ? (value as GetWorktreeChangesOutput) : parsed.data;
  if (value && typeof value === 'object') validatedWorktreeChanges.set(value, result);
  validatedWorktreeChanges.set(result, result);
  return result;
}

export function validateWorktreeChangesOutput(value: unknown): GetWorktreeChangesOutput {
  return validateWorktreeChanges(value);
}

function parseCachedWorktreeChanges(value: unknown): GetWorktreeChangesOutput | null {
  if (!value || typeof value !== 'object') return null;
  const cached = validatedWorktreeChanges.get(value);
  if (cached !== undefined) return cached;
  try {
    return validateWorktreeChanges(value);
  } catch {
    return null;
  }
}

export function preserveNewerWorktreeChanges(
  previous: unknown,
  incoming: unknown
): GetWorktreeChangesOutput {
  const next = validateWorktreeChanges(incoming);
  const current = parseCachedWorktreeChanges(previous);
  if (
    current?.snapshot &&
    (!next.snapshot || current.snapshot.revision >= next.snapshot.revision)
  ) {
    return current;
  }
  return next;
}

export function createWorktreeChangesRefresher(queryClient: QueryClient, queryKey: QueryKey) {
  const filters = { queryKey, exact: true };
  let pending: { revision: number; force: boolean } | undefined;
  let inFlight: Promise<void> | undefined;
  let activeRevision: number | undefined;
  let disposed = false;

  async function drain(): Promise<void> {
    try {
      await queryClient.cancelQueries(filters, { silent: true, revert: false });
      while (!disposed && pending) {
        const request = pending;
        pending = undefined;
        const cached = queryClient.getQueryData<GetWorktreeChangesOutput>(queryKey);
        if (!request.force && (cached?.snapshot?.revision ?? 0) >= request.revision) continue;
        activeRevision = request.revision;
        await queryClient.invalidateQueries(
          { ...filters, refetchType: 'active' },
          { cancelRefetch: false }
        );
        activeRevision = undefined;
      }
    } finally {
      activeRevision = undefined;
      inFlight = undefined;
    }
  }

  return {
    request(request: { revision: number; force: boolean }): Promise<void> {
      if (disposed) return Promise.resolve();
      pending = {
        revision: Math.max(pending?.revision ?? 0, request.revision),
        force: pending?.force === true || request.force,
      };
      if (activeRevision === 0 && request.revision > 0) {
        activeRevision = undefined;
        void queryClient.cancelQueries(filters, { silent: true, revert: false });
      }
      inFlight ??= drain();
      return inFlight;
    },
    dispose(): void {
      disposed = true;
      pending = undefined;
    },
  };
}

export function worktreeChangesMessages({
  snapshot,
  savedReadPending,
  savedReadFailed,
  refreshPending,
  refreshFailed,
  refreshStatus,
}: {
  snapshot: WorktreeChangesSnapshot | null | undefined;
  savedReadPending: boolean;
  savedReadFailed: boolean;
  refreshPending: boolean;
  refreshFailed: boolean;
  refreshStatus: RefreshWorktreeChangesOutput['status'] | undefined;
}): { notice: string | null; empty: string | null } {
  let notice: string | null = null;
  if (refreshPending) {
    notice = 'Refreshing…';
  } else if (refreshFailed || refreshStatus === 'failed') {
    notice = snapshot ? 'Refresh failed · showing saved changes.' : 'Refresh failed.';
  } else if (refreshStatus === 'offline') {
    notice = snapshot ? 'Offline · showing saved changes.' : 'Sandbox offline.';
  }

  if (snapshot) {
    return {
      notice: notice ?? (savedReadFailed ? 'Load failed · showing saved changes.' : null),
      empty: snapshot.files.length === 0 && !snapshot.truncated ? 'No changes.' : null,
    };
  }

  return {
    notice,
    empty: savedReadPending
      ? 'Loading saved changes…'
      : savedReadFailed
        ? 'Could not load saved changes.'
        : 'No saved changes yet.',
  };
}
