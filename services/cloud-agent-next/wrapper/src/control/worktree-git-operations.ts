import { access } from 'node:fs/promises';
import path from 'node:path';
import type {
  WorktreeBranchOperation,
  WorktreeBranchOperationRefusalReason,
  WorktreeBranchOperationResult,
} from '../../../src/shared/worktree-git-operations.js';
import { git, type ExecResult, type ProcessOptions } from '../utils.js';

const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DURABLE_REF_PREFIX = 'refs/kilo/last-known-remote/';
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const NETWORK_GIT_TIMEOUT_MS = 120_000;
const MISSING_REMOTE_REF =
  /(?:couldn't find remote ref|remote ref .* not found|no such remote ref|fatal: couldn't find remote ref)/i;

export const CHANGES_REMOTE_REFRESH_TTL_MS = 15_000;
export const CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES = 64;

type ChangesRemoteResolution = { kind: 'ok' } | { kind: 'fallback'; branch: string };

type ChangesRemoteCacheEntry = {
  directory: string;
  branch: string;
  resolution: ChangesRemoteResolution;
  expiresAt: number;
  generation: number;
};

type ChangesRemoteInFlight = {
  directory: string;
  branch: string;
  coalescable: boolean;
  invalidated: boolean;
  generation: number;
  branchInvalidationEpoch: number;
  resolution: Promise<ChangesRemoteResolution>;
};

const changesRemoteCache = new Map<string, ChangesRemoteCacheEntry>();
const changesRemoteInFlight = new Map<string, ChangesRemoteInFlight[]>();
let nextChangesRemoteGeneration = 0;
let changesRemoteBranchInvalidationEpoch = 0;

function canonicalDirectory(directory: string): string {
  return path.resolve(directory);
}

function changesRemoteCacheKey(directory: string, branch: string): string {
  return `${directory}\0${branch}`;
}

function addInFlightChangesRemote(key: string, entry: ChangesRemoteInFlight): void {
  const entries = changesRemoteInFlight.get(key);
  if (entries === undefined) {
    changesRemoteInFlight.set(key, [entry]);
    return;
  }
  entries.push(entry);
}

function removeInFlightChangesRemote(key: string, entry: ChangesRemoteInFlight): void {
  const entries = changesRemoteInFlight.get(key);
  if (entries === undefined) return;
  const index = entries.indexOf(entry);
  if (index === -1) return;
  entries.splice(index, 1);
  if (entries.length === 0) changesRemoteInFlight.delete(key);
}

function readChangesRemoteCache(key: string, now: number): ChangesRemoteResolution | undefined {
  const entry = changesRemoteCache.get(key);
  if (entry === undefined) return undefined;
  if (now >= entry.expiresAt) {
    changesRemoteCache.delete(key);
    return undefined;
  }
  // Refresh recency so the least recently used entry is evicted first.
  changesRemoteCache.delete(key);
  changesRemoteCache.set(key, entry);
  return entry.resolution;
}

function changesRemoteEntryMatches(
  directory: string,
  branch: string,
  resolution: ChangesRemoteResolution | undefined,
  targetDirectory: string | undefined,
  targetBranch: string | undefined
): boolean {
  if (targetDirectory !== undefined && directory !== targetDirectory) return false;
  if (targetBranch === undefined) return true;
  if (branch === targetBranch) return true;
  return resolution?.kind === 'fallback' && resolution.branch === targetBranch;
}

function writeChangesRemoteCache(
  directory: string,
  branch: string,
  key: string,
  resolution: ChangesRemoteResolution,
  now: number,
  generation: number
): void {
  const existing = changesRemoteCache.get(key);
  if (existing !== undefined) {
    if (now >= existing.expiresAt) changesRemoteCache.delete(key);
    else if (existing.generation > generation) return;
  }
  changesRemoteCache.delete(key);
  changesRemoteCache.set(key, {
    directory,
    branch,
    resolution,
    expiresAt: now + CHANGES_REMOTE_REFRESH_TTL_MS,
    generation,
  });
  if (changesRemoteCache.size <= CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES) return;
  for (const [entryKey, entry] of changesRemoteCache) {
    if (now >= entry.expiresAt) changesRemoteCache.delete(entryKey);
  }
  while (changesRemoteCache.size > CHANGES_REMOTE_REFRESH_CACHE_MAX_ENTRIES) {
    const oldest = changesRemoteCache.keys().next().value;
    if (oldest === undefined) break;
    changesRemoteCache.delete(oldest);
  }
}

/**
 * Evict cached base-refresh outcomes for a directory and/or branch, and fence
 * any matching in-flight fetch so it cannot repopulate stale cache entries or
 * coalesce with post-invalidation callers.
 */
export function invalidateChangesRemoteRefreshCache(directory?: string, branch?: string): void {
  const targetDirectory = directory === undefined ? undefined : canonicalDirectory(directory);
  if (branch !== undefined) changesRemoteBranchInvalidationEpoch += 1;
  for (const [key, entry] of changesRemoteCache) {
    if (
      changesRemoteEntryMatches(
        entry.directory,
        entry.branch,
        entry.resolution,
        targetDirectory,
        branch
      )
    ) {
      changesRemoteCache.delete(key);
    }
  }
  for (const [key, entries] of changesRemoteInFlight) {
    const first = entries[0];
    if (first === undefined) continue;
    if (
      !changesRemoteEntryMatches(first.directory, first.branch, undefined, targetDirectory, branch)
    ) {
      continue;
    }
    for (const entry of entries) entry.invalidated = true;
    changesRemoteInFlight.delete(key);
  }
}

export class WorktreeGitError extends Error {
  constructor(
    message: string,
    readonly code: 'git_network_failed' | 'git_failed' = 'git_failed',
    readonly retryable = true
  ) {
    super(message);
    this.name = 'WorktreeGitError';
  }
}

type RemoteFetch = { kind: 'ok' } | { kind: 'missing' } | { kind: 'failed'; message: string };

type SyncPrefetch = {
  branch: string;
  originalHead: string;
  previousDurable: string | null;
  remoteSha: string;
  remoteAncestorOfHead?: boolean;
  baseFetch?: RemoteFetch;
};

export type WorktreeGitOptions = {
  directory: string;
  /** The prepared per-worktree environment. Never the raw wrapper environment. */
  env?: NodeJS.ProcessEnv;
  /** Managed host arguments (GitHub `proactiveAuth`/redirect policy), prepended to every command. */
  configArgs?: readonly string[];
  runGit?: (args: string[], options?: ProcessOptions) => Promise<ExecResult>;
  signal?: AbortSignal;
  /** Clock used for bounded cache expiry; defaults to the current time. */
  now?: () => number;
};

export type WorktreeGitExecutor = ReturnType<typeof createWorktreeGitExecutor>;

function assertBranch(branch: string): void {
  if (
    branch.length === 0 ||
    branch.length > 256 ||
    branch.startsWith('-') ||
    /[\0\r\n]/.test(branch)
  ) {
    throw new WorktreeGitError('Invalid branch name', 'git_failed', false);
  }
}

export function lastKnownRemoteRef(branch: string): string {
  assertBranch(branch);
  return `${DURABLE_REF_PREFIX}${branch}`;
}

export function createWorktreeGitExecutor(options: WorktreeGitOptions) {
  const runGit = options.runGit ?? git;
  const prefix = ['--no-pager', '-c', 'color.ui=false', ...(options.configArgs ?? [])];
  const baseEnv = options.env;
  const directory = canonicalDirectory(options.directory);
  const now = options.now ?? (() => Date.now());

  async function exec(args: string[], limitMs = DEFAULT_GIT_TIMEOUT_MS): Promise<ExecResult> {
    return runGit([...prefix, ...args], {
      cwd: options.directory,
      ...(baseEnv === undefined ? {} : { env: baseEnv, inheritEnv: false }),
      timeoutMs: limitMs,
      signal: options.signal,
    });
  }

  async function text(args: string[], limitMs?: number): Promise<string> {
    const result = await exec(args, limitMs);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) {
      throw new WorktreeGitError(
        `git ${args[0] ?? ''} failed: ${result.stderr.trim() || result.stdout.trim()}`,
        'git_failed',
        false
      );
    }
    return result.stdout;
  }

  async function tryResolve(ref: string): Promise<string | null> {
    const result = await exec(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) return null;
    const value = result.stdout.trim();
    return COMMIT_PATTERN.test(value) ? value : null;
  }

  async function resolve(ref: string): Promise<string> {
    const value = await tryResolve(ref);
    if (value === null) throw new WorktreeGitError(`Unknown git revision ${ref}`);
    return value;
  }

  async function isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    const result = await exec(['merge-base', '--is-ancestor', ancestor, descendant]);
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new WorktreeGitError(
      `git merge-base failed: ${result.stderr.trim() || result.stdout.trim()}`
    );
  }

  async function mergeBase(left: string, right: string): Promise<string | null> {
    const result = await exec(['merge-base', left, right]);
    if (result.exitCode !== 0) return null;
    const value = result.stdout.trim();
    return COMMIT_PATTERN.test(value) ? value : null;
  }

  async function currentBranch(): Promise<string | null> {
    const result = await exec(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (result.exitCode !== 0) return null;
    const value = result.stdout.trim();
    return value.length === 0 ? null : value;
  }

  async function head(): Promise<string> {
    return resolve('HEAD');
  }

  async function isDirty(): Promise<boolean> {
    return (await text(['status', '--porcelain'])).trim().length > 0;
  }

  async function rebaseInProgress(): Promise<boolean> {
    const result = await exec([
      'rev-parse',
      '--git-path',
      'rebase-merge',
      '--git-path',
      'rebase-apply',
    ]);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) return false;
    const paths = result.stdout
      .split('\n')
      .map(value => value.trim())
      .filter(value => value.length > 0)
      .map(value => path.resolve(options.directory, value));
    const present = await Promise.all(
      paths.map(async gitPath => {
        try {
          await access(gitPath);
          return true;
        } catch {
          return false;
        }
      })
    );
    return present.some(Boolean);
  }

  async function conflictedFiles(): Promise<string[]> {
    const result = await exec([
      'diff',
      '--name-only',
      '--diff-filter=U',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
    ]);
    if (result.exitCode !== 0) return [];
    return result.stdout
      .split('\0')
      .map(value => value.trim())
      .filter(value => value.length > 0);
  }

  async function resolveLastKnownRemote(branch: string): Promise<string | null> {
    return tryResolve(lastKnownRemoteRef(branch));
  }

  async function writeLastKnownRemote(branch: string, sha: string): Promise<void> {
    if (!COMMIT_PATTERN.test(sha)) {
      throw new WorktreeGitError(
        'Refusing to record an invalid remote commit',
        'git_failed',
        false
      );
    }
    await text(['update-ref', lastKnownRemoteRef(branch), sha]);
  }

  async function deleteLastKnownRemote(branch: string): Promise<void> {
    await exec(['update-ref', '-d', lastKnownRemoteRef(branch)]);
  }

  async function fetchBranch(branch: string): Promise<RemoteFetch> {
    assertBranch(branch);
    const result = await exec(['fetch', '--no-tags', 'origin', branch], NETWORK_GIT_TIMEOUT_MS);
    if (result.exitCode === 0 && result.terminationReason === undefined) return { kind: 'ok' };
    const message = `${result.stderr}\n${result.stdout}`;
    if (MISSING_REMOTE_REF.test(message)) return { kind: 'missing' };
    return { kind: 'failed', message: result.stderr.trim() || result.stdout.trim() };
  }

  async function fetchBranches(branches: readonly string[]): Promise<Map<string, RemoteFetch>> {
    const unique = [...new Set(branches)];
    for (const branch of unique) assertBranch(branch);
    if (unique.length === 0) return new Map();
    if (unique.length === 1) {
      const branch = unique[0];
      return new Map([[branch, await fetchBranch(branch)]]);
    }
    const result = await exec(['fetch', '--no-tags', 'origin', ...unique], NETWORK_GIT_TIMEOUT_MS);
    if (result.exitCode === 0 && result.terminationReason === undefined) {
      return new Map(unique.map((branch): [string, RemoteFetch] => [branch, { kind: 'ok' }]));
    }
    const message = `${result.stderr}\n${result.stdout}`;
    if (!MISSING_REMOTE_REF.test(message)) {
      const failure: RemoteFetch = {
        kind: 'failed',
        message: result.stderr.trim() || result.stdout.trim(),
      };
      return new Map(unique.map((branch): [string, RemoteFetch] => [branch, failure]));
    }
    const outcomes = new Map<string, RemoteFetch>();
    for (const branch of unique) outcomes.set(branch, await fetchBranch(branch));
    return outcomes;
  }

  async function fetchAll(): Promise<void> {
    const result = await exec(['fetch', '--no-tags', 'origin'], NETWORK_GIT_TIMEOUT_MS);
    if (result.exitCode !== 0 || result.terminationReason !== undefined) {
      throw new WorktreeGitError(
        `git fetch origin failed: ${result.stderr.trim() || result.stdout.trim()}`,
        'git_network_failed',
        true
      );
    }
  }

  async function defaultRemoteBranch(): Promise<string | null> {
    const symbolic = await exec(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    if (symbolic.exitCode === 0) {
      const value = symbolic.stdout.trim();
      if (value.startsWith('refs/remotes/origin/'))
        return value.slice('refs/remotes/origin/'.length);
    }
    for (const candidate of ['main', 'master']) {
      if ((await tryResolve(`refs/remotes/origin/${candidate}`)) !== null) return candidate;
    }
    return null;
  }

  async function seedLastKnownRemoteFromOrigin(branch: string): Promise<string | null> {
    const existing = await resolveLastKnownRemote(branch);
    if (existing !== null) return existing;
    const remote = await tryResolve(`refs/remotes/origin/${branch}`);
    if (remote === null) return null;
    const local = await head();
    if (!(await isAncestor(remote, local))) return null;
    await writeLastKnownRemote(branch, remote);
    return remote;
  }

  /**
   * Record the remote commit a successful push published. Auto-commit uses this
   * so the next Sync knows which local commits were already published.
   */
  async function rememberPushedRemote(
    branch: string,
    remoteBranch = branch
  ): Promise<string | null> {
    try {
      const remote = await tryResolve(`refs/remotes/origin/${remoteBranch}`);
      const value = remote ?? (await head());
      await writeLastKnownRemote(branch, value);
      return value;
    } finally {
      // A stacked worktree compares against this branch from a different
      // directory, so evict every cached resolution for the branch even when
      // recording the durable ref fails.
      invalidateChangesRemoteRefreshCache(undefined, branch);
      if (remoteBranch !== branch) invalidateChangesRemoteRefreshCache(undefined, remoteBranch);
    }
  }

  return {
    exec,
    text,
    tryResolve,
    resolve,
    isAncestor,
    mergeBase,
    currentBranch,
    head,
    isDirty,
    rebaseInProgress,
    conflictedFiles,
    resolveLastKnownRemote,
    writeLastKnownRemote,
    deleteLastKnownRemote,
    fetchBranch,
    fetchBranches,
    fetchAll,
    defaultRemoteBranch,
    seedLastKnownRemoteFromOrigin,
    rememberPushedRemote,
    directory,
    signal: options.signal,
    now,
  };
}

export type WorktreeGitExecutorInternal = ReturnType<typeof createWorktreeGitExecutor>;

type WorktreePreflight = {
  branch: string | null;
  headSha: string | null;
  dirty: boolean;
  rebaseInProgress: boolean;
};

async function readPreflight(executor: WorktreeGitExecutorInternal): Promise<WorktreePreflight> {
  const [branch, headSha, dirty, rebaseInProgress] = await Promise.all([
    executor.currentBranch(),
    executor.tryResolve('HEAD'),
    executor.isDirty(),
    executor.rebaseInProgress(),
  ]);
  return { branch, headSha, dirty, rebaseInProgress };
}

/** Quote a ref for a shell command that the agent may run. Branch names can contain `$(...)`. */
function shellArg(value: string): string {
  return /^[\w./:@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

function filesForInstruction(files: readonly string[]): string {
  if (files.length === 0) return 'the conflicted files';
  const shown = files.slice(0, 20).join(', ');
  return files.length > 20 ? `${shown}, and ${files.length - 20} more` : shown;
}

function refused(
  operation: WorktreeBranchOperation,
  branch: string | null,
  reason: WorktreeBranchOperationRefusalReason,
  message: string,
  values: {
    baseBranch?: string | null;
    baseSha?: string | null;
    previousRemoteSha?: string | null;
    remoteSha?: string | null;
    headSha: string;
  }
): WorktreeBranchOperationResult {
  return {
    status: 'refused',
    operation,
    branch,
    reason,
    message,
    baseBranch: values.baseBranch ?? null,
    baseSha: values.baseSha ?? null,
    previousRemoteSha: values.previousRemoteSha ?? null,
    remoteSha: values.remoteSha ?? null,
    headSha: values.headSha,
  };
}

async function abortRebase(
  executor: WorktreeGitExecutorInternal,
  originalHead: string
): Promise<void> {
  if (await executor.rebaseInProgress()) {
    await executor.exec(['rebase', '--abort']);
  }
  const head = await executor.tryResolve('HEAD');
  if (head === originalHead) return;
  // The abort did not restore the branch; only a clean tree may be reset, and
  // the caller learns if even that failed.
  if (await executor.isDirty()) {
    throw new WorktreeGitError(
      'A branch rewrite could not be rolled back because the worktree is dirty',
      'git_failed',
      false
    );
  }
  await executor.exec(['reset', '--hard', originalHead]);
  if ((await executor.tryResolve('HEAD')) !== originalHead) {
    throw new WorktreeGitError('A branch rewrite could not be rolled back', 'git_failed', false);
  }
}

async function rollbackAfterPushFailure(
  executor: WorktreeGitExecutorInternal,
  originalHead: string,
  rebasedHead: string
): Promise<void> {
  if (await executor.rebaseInProgress()) {
    await executor.exec(['rebase', '--abort']);
  }
  const head = await executor.tryResolve('HEAD');
  if (head !== rebasedHead) {
    throw new WorktreeGitError(
      'Refusing to roll back a branch whose HEAD moved unexpectedly',
      'git_failed',
      false
    );
  }
  if (await executor.isDirty()) {
    throw new WorktreeGitError(
      'Refusing to roll back a dirty worktree after a failed push',
      'git_failed',
      false
    );
  }
  await executor.exec(['reset', '--hard', originalHead]);
  if ((await executor.tryResolve('HEAD')) !== originalHead) {
    throw new WorktreeGitError(
      'A failed push left the worktree at a rewritten commit that could not be rolled back',
      'git_failed',
      false
    );
  }
}

async function effectiveSyncBase(
  executor: WorktreeGitExecutorInternal,
  finalHead: string,
  baseBranch: string | null,
  upstreamSha: string | undefined
): Promise<{ baseBranch: string | null; baseSha: string | null }> {
  if (baseBranch === null) return { baseBranch: null, baseSha: null };
  const baseRef = await executor.tryResolve(`refs/remotes/origin/${baseBranch}`);
  if (baseRef === null) return { baseBranch: null, baseSha: null };
  const candidate = await executor.mergeBase(finalHead, baseRef);
  if (candidate === null) return { baseBranch: null, baseSha: null };
  if (upstreamSha === undefined) return { baseBranch, baseSha: candidate };
  const boundary = await executor.tryResolve(upstreamSha);
  if (boundary === null) return { baseBranch: null, baseSha: null };
  // A boundary that is no longer in HEAD means Sync accepted an own-remote
  // rewrite, so the new base is the only truthful one.
  if (!(await executor.isAncestor(boundary, finalHead))) {
    return { baseBranch, baseSha: candidate };
  }
  // Candidate must not regress behind the recorded parent boundary.
  if (await executor.isAncestor(boundary, candidate)) {
    return { baseBranch, baseSha: candidate };
  }
  return { baseBranch: null, baseSha: null };
}

export type SyncOptions = {
  /** The branch the route expects; HEAD must be on it. */
  expectedBranch?: string;
};

export async function runWorktreeSync(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: SyncOptions = {}
): Promise<WorktreeBranchOperationResult> {
  invalidateChangesRemoteRefreshCache(executor.directory);
  try {
    return await runWorktreeSyncBody(executor, request, options);
  } finally {
    invalidateChangesRemoteRefreshCache(executor.directory);
  }
}

async function runWorktreeSyncBody(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: SyncOptions = {},
  prefetched?: SyncPrefetch
): Promise<WorktreeBranchOperationResult> {
  let branch: string;
  let originalHead: string;
  let previousDurable: string | null;
  let remoteSha: string;
  let baseFetch: RemoteFetch | undefined;
  if (prefetched === undefined) {
    const preflight = await readPreflight(executor);
    if (preflight.branch === null) {
      return refused('sync', null, 'branch_mismatch', 'HEAD is detached', {
        headSha: preflight.headSha ?? '0'.repeat(40),
      });
    }
    branch = preflight.branch;
    if (preflight.headSha === null) {
      throw new WorktreeGitError('Unknown git revision HEAD');
    }
    originalHead = preflight.headSha;
    if (options.expectedBranch !== undefined && options.expectedBranch !== branch) {
      return refused(
        'sync',
        branch,
        'branch_mismatch',
        `The worktree is on ${branch}, not ${options.expectedBranch}`,
        { headSha: originalHead }
      );
    }
    if (preflight.dirty) {
      return refused(
        'sync',
        branch,
        'dirty_worktree',
        'Commit or discard the worktree changes before syncing the branch',
        { headSha: originalHead }
      );
    }
    if (preflight.rebaseInProgress) {
      return refused('sync', branch, 'rebase_in_progress', 'A rebase is already in progress', {
        headSha: originalHead,
      });
    }

    previousDurable = await executor.resolveLastKnownRemote(branch);
    const requestedBaseBranch = request.baseBranch ?? null;
    const fetches = await executor.fetchBranches(
      requestedBaseBranch === null ? [branch] : [branch, requestedBaseBranch]
    );
    const ownFetch = fetches.get(branch);
    if (ownFetch?.kind === 'missing') {
      return refused(
        'sync',
        branch,
        'remote_branch_missing',
        `The remote branch origin/${branch} does not exist`,
        { previousRemoteSha: previousDurable, headSha: originalHead }
      );
    }
    if (ownFetch?.kind === 'failed') {
      throw new WorktreeGitError(
        `git fetch origin ${branch} failed: ${ownFetch.message}`,
        'git_network_failed',
        true
      );
    }
    const resolvedRemote = await executor.tryResolve(`refs/remotes/origin/${branch}`);
    if (resolvedRemote === null) {
      return refused(
        'sync',
        branch,
        'remote_branch_missing',
        `The remote branch origin/${branch} does not exist`,
        { previousRemoteSha: previousDurable, headSha: originalHead }
      );
    }
    remoteSha = resolvedRemote;
    baseFetch = requestedBaseBranch === null ? undefined : fetches.get(requestedBaseBranch);
  } else {
    branch = prefetched.branch;
    originalHead = prefetched.originalHead;
    previousDurable = prefetched.previousDurable;
    remoteSha = prefetched.remoteSha;
    baseFetch = prefetched.baseFetch;
  }

  let previousRemoteSha = previousDurable;
  let remoteAncestorOfHead = prefetched?.remoteAncestorOfHead;
  if (remoteSha === originalHead) remoteAncestorOfHead = true;
  if (previousRemoteSha === null) {
    if (remoteAncestorOfHead === undefined) {
      remoteAncestorOfHead = await executor.isAncestor(remoteSha, originalHead);
    }
    if (remoteAncestorOfHead) {
      previousRemoteSha = remoteSha;
      await executor.writeLastKnownRemote(branch, remoteSha);
    }
  }

  let baseBranch: string | null = request.baseBranch ?? null;
  if (baseBranch !== null) {
    const resolvedBaseFetch = baseFetch ?? (await executor.fetchBranch(baseBranch));
    if (resolvedBaseFetch.kind === 'failed') {
      throw new WorktreeGitError(
        `git fetch origin ${baseBranch} failed: ${resolvedBaseFetch.message}`,
        'git_network_failed',
        true
      );
    }
    if (resolvedBaseFetch.kind === 'missing') {
      const fallback = await executor.defaultRemoteBranch();
      if (fallback === null) {
        throw new WorktreeGitError(
          `The base branch origin/${baseBranch} does not exist and there is no default branch`,
          'git_network_failed',
          true
        );
      }
      baseBranch = fallback;
    }
  }

  // The durable ref proves nothing after HEAD was rewound, so HEAD must also contain the remote tip.
  if (previousRemoteSha === remoteSha) {
    if (remoteAncestorOfHead === undefined) {
      remoteAncestorOfHead = await executor.isAncestor(remoteSha, originalHead);
    }
    if (remoteAncestorOfHead) {
      const effective = await effectiveSyncBase(
        executor,
        originalHead,
        baseBranch,
        request.upstreamSha
      );
      return {
        status: 'unchanged',
        operation: 'sync',
        branch,
        ...effective,
        previousRemoteSha,
        remoteSha,
        headSha: originalHead,
      };
    }
  }

  if (originalHead === remoteSha || (await executor.isAncestor(originalHead, remoteSha))) {
    const reset = await executor.exec(['reset', '--hard', remoteSha]);
    if (reset.exitCode !== 0 || reset.terminationReason !== undefined) {
      throw new WorktreeGitError(
        `git reset --hard failed: ${reset.stderr.trim() || reset.stdout.trim()}`,
        'git_failed',
        false
      );
    }
    const resetHead = await executor.head();
    await executor.writeLastKnownRemote(branch, remoteSha);
    const effective = await effectiveSyncBase(executor, resetHead, baseBranch, request.upstreamSha);
    return {
      status: 'changed',
      operation: 'sync',
      branch,
      ...effective,
      previousRemoteSha,
      remoteSha,
      headSha: resetHead,
    };
  }

  const rebaseBase = previousRemoteSha ?? (await executor.mergeBase(originalHead, remoteSha));
  if (rebaseBase === null) {
    return refused(
      'sync',
      branch,
      'missing_upstream_sha',
      'There is no common commit with the remote branch to rebase from',
      { previousRemoteSha, remoteSha, headSha: originalHead }
    );
  }
  if ((await executor.tryResolve(rebaseBase)) === null) {
    return refused(
      'sync',
      branch,
      'missing_upstream_sha',
      'The last known remote commit is no longer available',
      { previousRemoteSha, remoteSha, headSha: originalHead }
    );
  }

  const command = `git rebase --onto ${remoteSha} ${rebaseBase}`;
  const rebase = await executor.exec(['rebase', '--onto', remoteSha, rebaseBase]);
  if (rebase.exitCode !== 0 || rebase.terminationReason !== undefined) {
    const files = await executor.conflictedFiles();
    await abortRebase(executor, originalHead);
    const effective = await effectiveSyncBase(
      executor,
      originalHead,
      baseBranch,
      request.upstreamSha
    );
    return {
      status: 'conflict',
      operation: 'sync',
      branch,
      ...effective,
      previousRemoteSha,
      remoteSha,
      headSha: originalHead,
      files,
      command,
      instruction: [
        `Sync of ${branch} was aborted and the branch is unchanged at ${originalHead}.`,
        `Run \`${command}\`, resolve the conflicts in ${filesForInstruction(files)}, and run the tests.`,
        `Then push normally (no force push): \`git push origin ${shellArg(`HEAD:${branch}`)}\`.`,
      ].join(' '),
    };
  }

  const syncedHead = await executor.head();
  await executor.writeLastKnownRemote(branch, remoteSha);
  const effective = await effectiveSyncBase(executor, syncedHead, baseBranch, request.upstreamSha);
  return {
    status: 'changed',
    operation: 'sync',
    branch,
    ...effective,
    previousRemoteSha,
    remoteSha,
    headSha: syncedHead,
  };
}

export type RestackOptions = {
  expectedBranch?: string;
};

function leaseRejected(output: string): boolean {
  return /(?:stale info|\[rejected\]|\(fetch first\)|non-fast-forward)/i.test(output);
}

export async function runWorktreeRestack(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: RestackOptions = {}
): Promise<WorktreeBranchOperationResult> {
  invalidateChangesRemoteRefreshCache(executor.directory);
  try {
    return await runWorktreeRestackBody(executor, request, options);
  } finally {
    invalidateChangesRemoteRefreshCache(executor.directory);
  }
}

async function runWorktreeRestackBody(
  executor: WorktreeGitExecutorInternal,
  request: { baseBranch?: string; upstreamSha?: string },
  options: RestackOptions = {}
): Promise<WorktreeBranchOperationResult> {
  const preflight = await readPreflight(executor);
  if (preflight.branch === null) {
    return refused('restack', null, 'branch_mismatch', 'HEAD is detached', {
      headSha: preflight.headSha ?? '0'.repeat(40),
    });
  }
  const branch = preflight.branch;
  if (preflight.headSha === null) {
    throw new WorktreeGitError('Unknown git revision HEAD');
  }
  const originalHead = preflight.headSha;
  if (options.expectedBranch !== undefined && options.expectedBranch !== branch) {
    return refused(
      'restack',
      branch,
      'branch_mismatch',
      `The worktree is on ${branch}, not ${options.expectedBranch}`,
      { headSha: originalHead }
    );
  }
  if (preflight.dirty) {
    return refused(
      'restack',
      branch,
      'dirty_worktree',
      'Commit or discard the worktree changes before restacking the branch',
      { headSha: originalHead }
    );
  }
  if (preflight.rebaseInProgress) {
    return refused('restack', branch, 'rebase_in_progress', 'A rebase is already in progress', {
      headSha: originalHead,
    });
  }

  // Restack only needs the current branch and target base branch. Fall back to a
  // full fetch when no default branch can be resolved from local refs first.
  let baseBranch: string | null = request.baseBranch ?? null;
  let fetches: Map<string, RemoteFetch> | undefined;
  if (baseBranch === null) {
    const localDefault = await executor.defaultRemoteBranch();
    if (localDefault === null) {
      await executor.fetchAll();
      baseBranch = await executor.defaultRemoteBranch();
    } else {
      baseBranch = localDefault;
      fetches = await executor.fetchBranches([branch, baseBranch]);
    }
  } else {
    fetches = await executor.fetchBranches([branch, baseBranch]);
  }
  const ownFetch = fetches?.get(branch);
  const baseFetch =
    fetches === undefined || baseBranch === null ? undefined : fetches.get(baseBranch);
  if (ownFetch?.kind === 'failed') {
    throw new WorktreeGitError(
      `git fetch origin failed: ${ownFetch.message}`,
      'git_network_failed',
      true
    );
  }
  if (baseFetch?.kind === 'failed') {
    throw new WorktreeGitError(
      `git fetch origin failed: ${baseFetch.message}`,
      'git_network_failed',
      true
    );
  }
  if (ownFetch?.kind === 'missing') {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      `The remote branch origin/${branch} does not exist`,
      { headSha: originalHead }
    );
  }

  const remoteSha = await executor.tryResolve(`refs/remotes/origin/${branch}`);
  if (remoteSha === null) {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      `The remote branch origin/${branch} does not exist`,
      { headSha: originalHead }
    );
  }

  const previousDurable = await executor.resolveLastKnownRemote(branch);
  const unseen = await executor.exec(['rev-list', '--count', `HEAD..${remoteSha}`]);
  const unseenCount = unseen.exitCode === 0 ? Number(unseen.stdout.trim()) : Number.NaN;
  if (!Number.isSafeInteger(unseenCount) || unseenCount < 0) {
    throw new WorktreeGitError('Unable to compare the branch with origin');
  }
  if (unseenCount > 0) {
    // Bring in commits this worktree has not seen before ever force-pushing over
    // them. Sync is safe (no force push), and the caller must not claim the
    // branch was restacked onto the new base.
    invalidateChangesRemoteRefreshCache(executor.directory);
    try {
      const synced = await runWorktreeSyncBody(executor, request, options, {
        branch,
        originalHead,
        previousDurable,
        remoteSha,
        remoteAncestorOfHead: false,
        ...(request.baseBranch !== undefined && baseFetch !== undefined ? { baseFetch } : {}),
      });
      return { ...synced, operation: 'sync' };
    } finally {
      invalidateChangesRemoteRefreshCache(executor.directory);
    }
  }

  if (baseBranch === null) {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      'No base branch was provided and no default branch exists',
      { previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  if (baseFetch?.kind === 'missing') {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      `The base branch origin/${baseBranch} does not exist`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  const newBaseRef = `refs/remotes/origin/${baseBranch}`;
  const newBaseSha = await executor.tryResolve(newBaseRef);
  if (newBaseSha === null) {
    return refused(
      'restack',
      branch,
      'remote_branch_missing',
      `The base branch origin/${baseBranch} does not exist`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }

  if (request.upstreamSha === undefined) {
    return refused(
      'restack',
      branch,
      'missing_upstream_sha',
      'Restack requires the parent commit to replay from',
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  const upstreamSha = await executor.tryResolve(request.upstreamSha);
  if (upstreamSha === null) {
    return refused(
      'restack',
      branch,
      'missing_upstream_sha',
      `The upstream commit ${request.upstreamSha} is not available`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }
  if (!(await executor.isAncestor(upstreamSha, originalHead))) {
    return refused(
      'restack',
      branch,
      'missing_upstream_sha',
      `The upstream commit ${upstreamSha} is not an ancestor of ${branch}`,
      { baseBranch, previousRemoteSha: previousDurable, remoteSha, headSha: originalHead }
    );
  }

  if (previousDurable === null) {
    // This worktree has seen all remote commits (`unseenCount` is 0), so the
    // current remote tip is a safe last-reconciled baseline.
    await executor.writeLastKnownRemote(branch, remoteSha);
  }

  const command = `git rebase --onto ${shellArg(`origin/${baseBranch}`)} ${upstreamSha}`;
  const rebase = await executor.exec(['rebase', '--onto', newBaseSha, upstreamSha]);
  if (rebase.exitCode !== 0 || rebase.terminationReason !== undefined) {
    const files = await executor.conflictedFiles();
    await abortRebase(executor, originalHead);
    return {
      status: 'conflict',
      operation: 'restack',
      branch,
      baseBranch,
      baseSha: newBaseSha,
      previousRemoteSha: previousDurable ?? remoteSha,
      remoteSha,
      headSha: originalHead,
      files,
      command,
      instruction: [
        `Restack of ${branch} was aborted and the branch is unchanged at ${originalHead}.`,
        `Run \`${command}\`, resolve the conflicts in ${filesForInstruction(files)}, and run the tests.`,
        `Then force-push with the lease: \`git push ${shellArg(`--force-with-lease=refs/heads/${branch}:${remoteSha}`)} origin ${shellArg(`HEAD:refs/heads/${branch}`)}\`.`,
      ].join(' '),
    };
  }

  const rebasedHead = await executor.head();
  if (rebasedHead === originalHead) {
    const currentBase = await executor.mergeBase(rebasedHead, newBaseSha);
    return {
      status: 'unchanged',
      operation: 'restack',
      branch,
      baseBranch,
      baseSha: currentBase,
      previousRemoteSha: previousDurable ?? remoteSha,
      remoteSha,
      headSha: originalHead,
    };
  }

  // The lease is the freshly fetched remote tip. It is only used after proving
  // above that origin/<branch> had no commits this worktree had not seen.
  const destination = `refs/heads/${branch}`;
  const push = await executor.exec(
    ['push', `--force-with-lease=${destination}:${remoteSha}`, 'origin', `HEAD:${destination}`],
    NETWORK_GIT_TIMEOUT_MS
  );
  if (push.exitCode !== 0 || push.terminationReason !== undefined) {
    const output = `${push.stderr}\n${push.stdout}`;
    const lease = leaseRejected(output);
    await rollbackAfterPushFailure(executor, originalHead, rebasedHead);
    if (lease) {
      return refused(
        'restack',
        branch,
        'lease_rejected',
        `The remote branch ${branch} changed while restacking; the local branch was restored`,
        {
          baseBranch,
          baseSha: newBaseSha,
          previousRemoteSha: previousDurable ?? remoteSha,
          remoteSha,
          headSha: originalHead,
        }
      );
    }
    throw new WorktreeGitError(
      `git push --force-with-lease failed: ${push.stderr.trim() || push.stdout.trim()}`,
      'git_network_failed',
      true
    );
  }

  // The force-push replaced origin/<branch>; a stacked worktree compares
  // against it from a different directory, so evict it everywhere before the
  // durable-ref write can fail.
  invalidateChangesRemoteRefreshCache(undefined, branch);
  await executor.writeLastKnownRemote(branch, rebasedHead);
  return {
    status: 'changed',
    operation: 'restack',
    branch,
    baseBranch,
    baseSha: newBaseSha,
    previousRemoteSha: previousDurable ?? remoteSha,
    remoteSha: rebasedHead,
    headSha: rebasedHead,
  };
}

export type ChangesRemoteRefresh = {
  /** The request to capture, with `baseRef` pointing at the branch actually compared. */
  request: { baseRef?: string };
  baseRefFallback?: { requested: string; used: string };
};

function remoteBranchFromRef(ref: string): string | null {
  if (ref.startsWith('refs/remotes/origin/')) {
    return ref.slice('refs/remotes/origin/'.length);
  }
  if (ref.startsWith('origin/')) return ref.slice('origin/'.length);
  return null;
}

/**
 * Refresh the base branch the Changes panel compares. A missing base branch
 * falls back to the default branch; other fetch failures are retryable errors.
 */
async function resolveChangesRemoteRefresh(
  executor: WorktreeGitExecutorInternal,
  baseBranch: string
): Promise<ChangesRemoteResolution> {
  const base = await executor.fetchBranch(baseBranch);
  if (base.kind === 'failed') {
    throw new WorktreeGitError(
      `git fetch origin ${baseBranch} failed: ${base.message}`,
      'git_network_failed',
      true
    );
  }
  if (base.kind === 'missing') {
    const fallback = await executor.defaultRemoteBranch();
    if (fallback === null) {
      throw new WorktreeGitError(
        `The base branch origin/${baseBranch} does not exist and there is no default branch`,
        'git_network_failed',
        true
      );
    }
    return { kind: 'fallback', branch: fallback };
  }
  return { kind: 'ok' };
}

export async function refreshChangesRemotes(
  executor: WorktreeGitExecutorInternal,
  request: { baseRef?: string }
): Promise<ChangesRemoteRefresh> {
  if (request.baseRef === undefined) {
    return { request };
  }
  const baseBranch = remoteBranchFromRef(request.baseRef);
  if (baseBranch === null || baseBranch === 'HEAD') {
    return { request };
  }
  assertBranch(baseBranch);
  const directory = canonicalDirectory(executor.directory);
  const key = changesRemoteCacheKey(directory, baseBranch);
  const cached = readChangesRemoteCache(key, executor.now());
  let resolution: ChangesRemoteResolution;
  if (cached !== undefined) {
    resolution = cached;
  } else {
    const coalescable = executor.signal === undefined;
    const existing = coalescable ? changesRemoteInFlight.get(key) : undefined;
    // A branch-scoped invalidation may not know that this in-flight request
    // will fall back to the invalidated branch, so never coalesce post-invalidation
    // callers with a fetch that started before the invalidation.
    const inFlight = existing?.find(
      entry =>
        entry.coalescable &&
        !entry.invalidated &&
        entry.branchInvalidationEpoch === changesRemoteBranchInvalidationEpoch
    );
    if (inFlight !== undefined) {
      resolution = await inFlight.resolution;
    } else {
      const entry: ChangesRemoteInFlight = {
        directory,
        branch: baseBranch,
        coalescable,
        invalidated: false,
        generation: nextChangesRemoteGeneration++,
        branchInvalidationEpoch: changesRemoteBranchInvalidationEpoch,
        resolution: Promise.resolve({ kind: 'ok' }),
      };
      addInFlightChangesRemote(key, entry);
      entry.resolution = (async () => {
        try {
          const result = await resolveChangesRemoteRefresh(executor, baseBranch);
          const fallbackInvalidated =
            result.kind === 'fallback' &&
            entry.branchInvalidationEpoch !== changesRemoteBranchInvalidationEpoch;
          if (!entry.invalidated && !fallbackInvalidated) {
            writeChangesRemoteCache(
              directory,
              baseBranch,
              key,
              result,
              executor.now(),
              entry.generation
            );
          }
          return result;
        } finally {
          removeInFlightChangesRemote(key, entry);
        }
      })();
      resolution = await entry.resolution;
    }
  }
  if (resolution.kind === 'fallback') {
    const effectiveBaseRef = `refs/remotes/origin/${resolution.branch}`;
    return {
      request: { ...request, baseRef: effectiveBaseRef },
      baseRefFallback: { requested: request.baseRef, used: effectiveBaseRef },
    };
  }
  return { request: { ...request, baseRef: request.baseRef } };
}

/** Auto-commit's safe classification of a rejected push. */
export function pushFailureReason(output: string): 'remote_branch_changed' | null {
  return /(?:\[rejected\]|non-fast-forward|fetch first|updates were rejected|stale info)/i.test(
    output
  )
    ? 'remote_branch_changed'
    : null;
}
