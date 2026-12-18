import fs from 'node:fs/promises';
import path from 'node:path';
import { workspaceBootstrapError } from '../bootstrap-error.js';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { gitOperationError, type GitRouteClass } from '../git-errors.js';
import { isSyntheticReviewRef } from '../git-review-ref.js';
import type { ExecResult } from '../utils.js';

/** Runs one git command in the workspace; network commands retry inside it. */
export type WorkspaceGit = (args: string[], options?: { network?: true }) => Promise<ExecResult>;

type Redact = (text: string) => string;

export async function refreshAdoptedRepository(input: {
  git: WorkspaceGit;
  remoteUrl: string;
  route: GitRouteClass;
  redact: Redact;
  branch?: string;
  branchMode?: ControlPlaneRouteSpec['branchMode'];
  baseBranch?: string;
}): Promise<string | undefined> {
  const { git, remoteUrl, redact } = input;
  const originHead = 'refs/remotes/origin/HEAD';
  const originPrefix = 'refs/remotes/origin/';
  const invalidRefPattern = /Not a valid ref/i;
  const operationError = (result: ExecResult, operation: string) => {
    const error = gitOperationError(result, 'clone', redact, input.route);
    error.message = `${error.message} (git ${operation})`;
    return error;
  };
  async function checked(args: string[], options?: { network?: true }): Promise<ExecResult> {
    const result = await git(args, options);
    if (result.exitCode === 0) return result;
    const operation = args[0] === 'remote' ? `remote ${args[1]}` : args[0];
    throw operationError(result, operation ?? 'git');
  }
  const missingRemoteRef = (result: ExecResult): boolean =>
    /couldn't find remote ref|remote ref does not exist|could not find remote ref/i.test(
      `${result.stderr}\n${result.stdout}`
    );
  async function fetchTarget(args: string[]): Promise<ExecResult> {
    const result = await git(args, { network: true });
    if (result.exitCode === 0 || missingRemoteRef(result)) return result;
    throw operationError(result, 'fetch');
  }
  const resolveDefaultBranch = async (): Promise<string> => {
    // Resolve the remote default branch through origin/HEAD without transferring
    // every remote branch and tag. `set-head --auto` cannot resolve a renamed
    // default branch until its tracking ref exists, so that case falls back to
    // a full fetch below.
    const head = await git(['remote', 'set-head', 'origin', '--auto'], { network: true });
    const unresolvedHead =
      head.exitCode !== 0 && invalidRefPattern.test(`${head.stderr}\n${head.stdout}`);
    if (head.exitCode !== 0 && !unresolvedHead) {
      throw operationError(head, 'remote set-head');
    }
    if (head.exitCode === 0) {
      const resolved = await git(['symbolic-ref', '--quiet', originHead]);
      if (resolved.exitCode === 0) {
        const name = resolved.stdout.trim();
        if (name.startsWith(originPrefix) && name.length > originPrefix.length) {
          const branch = name.slice(originPrefix.length);
          await checked(['fetch', '--no-tags', 'origin', `refs/heads/${branch}`], {
            network: true,
          });
          return originHead;
        }
      } else if (resolved.exitCode !== 1) {
        throw operationError(resolved, 'symbolic-ref');
      }
    }
    await checked(['fetch', '--prune', 'origin'], { network: true });
    await checked(['remote', 'set-head', 'origin', '--auto'], { network: true });
    return originHead;
  };

  await checked(['remote', 'set-url', 'origin', remoteUrl]);
  const stackedWithoutFetch = input.baseBranch !== undefined && input.branchMode !== 'default';
  if (input.branch) {
    if (isSyntheticReviewRef(input.branch) && input.branchMode !== 'working') return undefined;
    // A branch the agent switched to may have local-only commits even when it
    // also exists remotely. The snapshot's local ref is the only one that holds
    // them, so an observed checkout prefers it; `-B` keeps it instead of
    // resetting to the remote tip. Every other mode stays remote-first.
    if (input.branchMode === 'observed') {
      const localRef = `refs/heads/${input.branch}`;
      const local = await git(['show-ref', '--verify', '--quiet', localRef]);
      if (local.exitCode === 0) return localRef;
      if (local.exitCode !== 1) throw gitOperationError(local, 'checkout', redact, input.route);
    }
    const remoteRef = `${originPrefix}${input.branch}`;
    const fetched = await fetchTarget([
      'fetch',
      '--no-tags',
      'origin',
      `refs/heads/${input.branch}`,
    ]);
    if (fetched.exitCode === 0) return remoteRef;
    if (input.branchMode !== 'working' && input.branchMode !== 'observed') {
      throw workspaceBootstrapError(
        'git_branch_missing',
        'Requested repository branch was not found',
        undefined,
        false
      );
    }
    // The snapshot's stale tracking ref could hold a commit the remote no
    // longer serves, so remove it before falling back to the default branch.
    const removed = await git(['update-ref', '-d', remoteRef]);
    if (removed.exitCode !== 0) throw gitOperationError(removed, 'checkout', redact, input.route);
    if (stackedWithoutFetch) {
      // The caller fetches the stacked base branch itself.
      return originHead;
    }
  }
  return resolveDefaultBranch();
}

/**
 * Leave no credential in `.git` before an environment build captures it:
 * `origin` is set to the bare URL and the reflogs and `FETCH_HEAD`, which can
 * record the URL a command ran with, are cleared. Returns false when any of that
 * fails, in which case the workspace must not be captured.
 */
export async function stripGitCredentials(input: {
  git: WorkspaceGit;
  directory: string;
  bareUrl: string;
}): Promise<boolean> {
  const { git, directory, bareUrl } = input;
  const bare = await git(['remote', 'set-url', 'origin', bareUrl]);
  if (bare.exitCode !== 0) return false;
  const expired = await git(['reflog', 'expire', '--expire=now', '--all']);
  if (expired.exitCode !== 0) return false;
  try {
    await fs.rm(path.join(directory, '.git', 'FETCH_HEAD'), { force: true });
  } catch {
    return false;
  }
  return true;
}

/**
 * Empty a log so a snapshot does not carry this allocation's lines into a
 * restored container, where they would be uploaded with the next session's logs.
 * The log is appended to per line, so truncating in place is safe.
 */
export async function truncateWrapperLog(logPath: string | undefined): Promise<void> {
  if (logPath === undefined || logPath.length === 0) return;
  await fs.truncate(logPath, 0).catch(() => undefined);
}
