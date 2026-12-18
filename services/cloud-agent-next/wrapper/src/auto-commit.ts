import { randomUUID } from 'node:crypto';
import type { IngestEvent } from '../../src/shared/protocol.js';
import { FULL_COMMIT_HASH, immutableGit, readCommitObject } from './commit-objects.js';
import type { WrapperCommitCoAuthor } from '../../src/shared/wrapper-bootstrap.js';
import type { WrapperKiloClient } from './kilo-api.js';
import { git, getCurrentBranch, hasGitUpstream, logToFile as writeLog } from './utils.js';
import { createWorktreeGitExecutor, pushFailureReason } from './control/worktree-git-operations.js';
import { gitSigningEnvironmentActive } from '../../src/shared/runtime-environment.js';
import { createSecretRedactor } from './redact-output.js';
import { publishSignedCommit } from './github-signed-commit.js';

/** Timeout for local git operations (status, add, commit) */
const GIT_LOCAL_TIMEOUT_MS = 30_000;
/** Timeout for git push (network-bound) */
const GIT_PUSH_TIMEOUT_MS = 60_000;
/** Timeout for commit message generation API call */
const COMMIT_MESSAGE_TIMEOUT_MS = 30_000;
const worktreeAutoCommits = new Map<string, Promise<void>>();
const COMMIT_EVIDENCE_TIMEOUT_MS = 5_000;

/** The shim marks every refusal with this prefix, so a signing failure stays identifiable. */
const GIT_SIGN_SHIM_DENIAL_MARKER = 'kilo-git-sign:';

function isGitSigningDenial(stderr: string): boolean {
  return stderr.includes(GIT_SIGN_SHIM_DENIAL_MARKER);
}

const INVALID_BRANCH_NAME_CHARACTERS = /[\x00-\x20\x7f~^:?*\[\\]/;

/**
 * Rejects branch names that git would treat as an option or that would inject
 * a second refspec (or otherwise fail check-ref-format). Branch names are used
 * as git arguments and as refspec components, so they must never be trusted
 * from repository state alone.
 */
function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.startsWith('-') || name === '@' || name === 'HEAD') return false;
  if (INVALID_BRANCH_NAME_CHARACTERS.test(name)) return false;
  if (name.includes('..') || name.includes('@{')) return false;
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return false;
  if (name.endsWith('.')) return false;
  return !name.split('/').some(part => part.endsWith('.lock'));
}

function isProtectedBranchName(name: string): boolean {
  return name === 'main' || name === 'master';
}

/**
 * The push Git runs for an auto-commit. The remote, the refspec and the
 * non-force mode are explicit: a checkout can carry a push remote, a push
 * refspec or a force setting that the origin check does not see.
 */
function pinnedPushArgs(branch: string, targetBranch: string, setUpstream: boolean): string[] {
  const refspec = `refs/heads/${branch}:refs/heads/${targetBranch}`;
  return ['push', '--no-force', ...(setUpstream ? ['-u'] : []), '--', 'origin', refspec];
}

type CommitEvidence = {
  commitHash: string;
  commitMessage?: string;
  committedAt?: string;
  commitMessageTruncated?: true;
};
type PushStatus = 'failed' | 'not_attempted' | 'unknown';

function appendCommitCoAuthor(
  commitMessage: string,
  commitCoAuthor: WrapperCommitCoAuthor | undefined
): string {
  if (!commitCoAuthor) return commitMessage;
  if (
    /[\r\n<>]/.test(commitCoAuthor.name) ||
    /[\r\n<>]/.test(commitCoAuthor.email) ||
    commitCoAuthor.email.trim() !== commitCoAuthor.email
  ) {
    writeLog('auto-commit: ignoring invalid commit co-author identity');
    return commitMessage;
  }
  const trailer = `Co-authored-by: ${commitCoAuthor.name} <${commitCoAuthor.email}>`;
  if (commitMessage.includes(trailer)) return commitMessage;
  return `${commitMessage.trimEnd()}\n\n${trailer}`;
}

export type AutoCommitResult = {
  success: boolean;
  skipped?: boolean;
  error?: string;
};

export type AutoCommitOptions = {
  workspacePath: string;
  onEvent: (event: IngestEvent) => void;
  kiloClient: Pick<WrapperKiloClient, 'generateCommitMessage'>;
  /** The assistant message ID this autocommit is associated with (for per-message UI rendering) */
  messageId?: string;
  userMessageId?: string;
  /** If the user explicitly provided an upstream branch via API, pass it here to allow
   *  committing to that branch even if it is main/master. Protection is only bypassed
   *  when the current branch matches this value exactly. */
  upstreamBranch?: string;
  commitCoAuthor?: WrapperCommitCoAuthor;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Env key names whose values must be redacted even when the name is not secret-like. */
  secretEnvKeys?: readonly string[];
};

function emitStarted(
  onEvent: AutoCommitOptions['onEvent'],
  message: string,
  messageId?: string
): void {
  onEvent({
    streamEventType: 'autocommit_started',
    data: { message, messageId },
    timestamp: new Date().toISOString(),
  });
}

function emitCompleted(
  onEvent: AutoCommitOptions['onEvent'],
  result: {
    success: boolean;
    message: string;
    skipped?: boolean;
    commitHash?: string;
    commitMessage?: string;
    committedAt?: string;
    userMessageId?: string;
    pushStatus?: PushStatus;
    pushFailure?: 'remote_branch_changed';
    commitMessageTruncated?: true;
  },
  messageId?: string
): void {
  onEvent({
    streamEventType: 'autocommit_completed',
    data: { ...result, messageId },
    timestamp: new Date().toISOString(),
  });
}

export async function runAutoCommit(opts: AutoCommitOptions): Promise<AutoCommitResult> {
  const { workspacePath, onEvent, kiloClient, messageId, userMessageId, signal, env } = opts;
  // The environment the wrapper pins for the runtime; personal signing is on
  // only when it carries the facade endpoint.
  const personalSigning = gitSigningEnvironmentActive(env ?? process.env);
  let locallyCommitted = false;
  let evidence: CommitEvidence | undefined;
  let pushStatus: PushStatus = 'not_attempted';
  const redact = createSecretRedactor(process.env, env ? [env] : [], opts.secretEnvKeys ?? []);
  const logToFile = (message: string): void => writeLog(redact(message));
  const released = Promise.withResolvers<void>();
  const previous = worktreeAutoCommits.get(workspacePath) ?? Promise.resolve();
  const current = previous
    .then(() => released.promise)
    .finally(() => {
      if (worktreeAutoCommits.get(workspacePath) === current)
        worktreeAutoCommits.delete(workspacePath);
    });
  worktreeAutoCommits.set(workspacePath, current);

  logToFile(`auto-commit: starting workspacePath=${workspacePath}`);

  async function commit(args: string[]) {
    const action = `kilo-autocommit-${randomUUID()}`;
    try {
      const result = await git(args, {
        cwd: workspacePath,
        env: { ...(env ?? process.env), GIT_REFLOG_ACTION: action },
        inheritEnv: false,
        timeoutMs: GIT_LOCAL_TIMEOUT_MS,
        signal,
      });
      locallyCommitted ||= result.exitCode === 0;
      return result;
    } finally {
      await captureEvidence(action);
    }
  }

  async function captureEvidence(action: string): Promise<void> {
    const deadline = Date.now() + COMMIT_EVIDENCE_TIMEOUT_MS;
    try {
      const result = await immutableGit(
        workspacePath,
        [
          'reflog',
          'show',
          '--format=%H',
          `--grep-reflog=^${action}: `,
          '--max-count=2',
          'HEAD',
          '--',
        ],
        { timeoutMs: COMMIT_EVIDENCE_TIMEOUT_MS, maxOutputBytes: 256 }
      );
      const hashes = result.stdoutBytes?.toString('utf8').trim().split('\n');
      if (
        result.exitCode !== 0 ||
        result.terminationReason ||
        result.stdoutTruncated ||
        hashes?.length !== 1 ||
        !FULL_COMMIT_HASH.test(hashes[0])
      )
        return;
      evidence = { commitHash: hashes[0] };
      locallyCommitted = true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const metadata = await readCommitObject(workspacePath, evidence.commitHash, {
        timeoutMs: remaining,
      });
      evidence = {
        ...evidence,
        commitMessage: metadata.commitMessage,
        committedAt: metadata.committedAt,
        ...(metadata.commitMessageTruncated ? { commitMessageTruncated: true } : {}),
      };
    } catch {
      logToFile('auto-commit: commit metadata unavailable');
    }
  }

  function completeLocalCommit(
    message: string,
    pushFailure?: 'remote_branch_changed'
  ): AutoCommitResult {
    emitCompleted(
      onEvent,
      {
        success: true,
        message,
        ...evidence,
        userMessageId,
        pushStatus,
        ...(pushFailure === undefined ? {} : { pushFailure }),
      },
      messageId
    );
    return { success: true };
  }

  /** Replaces local evidence with the signed commit GitHub created. */
  async function adoptPublishedCommit(commitOid: string, message: string): Promise<void> {
    try {
      const metadata = await readCommitObject(workspacePath, commitOid, {
        timeoutMs: COMMIT_EVIDENCE_TIMEOUT_MS,
      });
      evidence = {
        commitHash: commitOid,
        commitMessage: metadata.commitMessage,
        committedAt: metadata.committedAt,
        ...(metadata.commitMessageTruncated === true ? { commitMessageTruncated: true } : {}),
      };
    } catch {
      evidence = {
        commitHash: commitOid,
        ...(message === '' ? {} : { commitMessage: message }),
      };
    }
    locallyCommitted = true;
  }

  async function rememberPushedRemote(branch: string, trackingUpstream: boolean): Promise<void> {
    try {
      const executor = createWorktreeGitExecutor({
        directory: workspacePath,
        ...(env ? { env } : {}),
      });
      let remoteBranch = branch;
      if (trackingUpstream) {
        const upstream = await executor.exec([
          'rev-parse',
          '--abbrev-ref',
          '--symbolic-full-name',
          '@{u}',
        ]);
        const name = upstream.exitCode === 0 ? upstream.stdout.trim() : '';
        if (!name.startsWith('origin/')) return;
        remoteBranch = name.slice('origin/'.length);
      }
      await executor.rememberPushedRemote(branch, remoteBranch);
      logToFile(`auto-commit: recorded last known remote for ${branch}`);
    } catch {
      // The push succeeded; a missing durable ref only makes the next Sync
      // fall back to a merge-base, so this stays best-effort.
      logToFile('auto-commit: could not record the last known remote');
    }
  }

  try {
    signal?.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([previous, cancelled.promise]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.throwIfAborted();
    // Check current branch (agent may have switched branches during execution)
    const branch = await getCurrentBranch(workspacePath, GIT_LOCAL_TIMEOUT_MS, signal, env);
    logToFile(`auto-commit: branch=${branch || '(detached HEAD)'}`);
    if (!branch) {
      logToFile('auto-commit: skipping - detached HEAD state');
      emitCompleted(
        onEvent,
        {
          success: true,
          message: 'Skipped: detached HEAD state',
          skipped: true,
        },
        messageId
      );
      return { success: true, skipped: true };
    }

    if (!isValidBranchName(branch)) {
      logToFile('auto-commit: skipping - invalid branch name');
      emitCompleted(
        onEvent,
        {
          success: true,
          message: 'Skipped: invalid branch name',
          skipped: true,
        },
        messageId
      );
      return { success: true, skipped: true };
    }

    // Branch protection: block auto-commit to main/master unless the user
    // explicitly targeted this exact branch via the upstreamBranch API param.
    if (isProtectedBranchName(branch)) {
      if (opts.upstreamBranch !== branch) {
        logToFile(`auto-commit: skipping - protected branch ${branch}`);
        emitCompleted(
          onEvent,
          {
            success: true,
            message: `Skipped: cannot commit to ${branch}`,
            skipped: true,
          },
          messageId
        );
        return { success: true, skipped: true };
      }
      logToFile(
        `auto-commit: allowing commit to ${branch} (explicit upstreamBranch=${opts.upstreamBranch})`
      );
    }

    // Check actual git upstream (not stale config) to decide push strategy
    const trackingUpstream = await hasGitUpstream(workspacePath, GIT_LOCAL_TIMEOUT_MS, signal, env);
    logToFile(`auto-commit: hasGitUpstream=${trackingUpstream}`);

    const resolveUpstreamBranch = async (): Promise<string | undefined> => {
      const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
        cwd: workspacePath,
        ...(env ? { env, inheritEnv: false } : {}),
        timeoutMs: GIT_LOCAL_TIMEOUT_MS,
        signal,
      });
      if (upstream.exitCode !== 0) return undefined;
      return upstream.stdout.trim() || undefined;
    };

    if (trackingUpstream) {
      const upstreamName = await resolveUpstreamBranch();
      if (upstreamName === undefined) {
        logToFile('auto-commit: could not resolve upstream tracking branch');
      } else if (upstreamName.startsWith('origin/')) {
        const upstreamBranch = upstreamName.slice('origin/'.length);
        if (!isValidBranchName(upstreamBranch)) {
          logToFile('auto-commit: skipping - invalid upstream branch name');
          emitCompleted(
            onEvent,
            {
              success: true,
              message: 'Skipped: invalid upstream branch name',
              skipped: true,
            },
            messageId
          );
          return { success: true, skipped: true };
        }
        if (isProtectedBranchName(upstreamBranch) && opts.upstreamBranch !== upstreamBranch) {
          logToFile(`auto-commit: skipping - protected upstream branch ${upstreamName}`);
          emitCompleted(
            onEvent,
            {
              success: true,
              message: `Skipped: cannot commit to ${upstreamName}`,
              skipped: true,
            },
            messageId
          );
          return { success: true, skipped: true };
        }
      }
    }

    // Check for uncommitted changes
    const status = await git(['status', '--porcelain'], {
      cwd: workspacePath,
      ...(env ? { env, inheritEnv: false } : {}),
      timeoutMs: GIT_LOCAL_TIMEOUT_MS,
      signal,
    });
    if (status.terminationReason === 'abort') {
      const msg = 'git status aborted';
      logToFile(`auto-commit: ${msg} (exit 124)`);
      emitCompleted(onEvent, { success: false, message: msg }, messageId);
      return { success: false, error: msg };
    }
    if (status.exitCode === 124) {
      const msg = 'git status timed out';
      logToFile(`auto-commit: ${msg} (exit 124)`);
      emitCompleted(onEvent, { success: false, message: msg }, messageId);
      return { success: false, error: msg };
    }
    logToFile(`auto-commit: git status exitCode=${status.exitCode}`);
    if (!status.stdout.trim()) {
      logToFile('auto-commit: skipping - no uncommitted changes');
      emitCompleted(
        onEvent,
        { success: true, message: 'No uncommitted changes', skipped: true },
        messageId
      );
      return { success: true, skipped: true };
    }

    emitStarted(onEvent, 'Generating commit message...', messageId);

    // Generate commit message via kilo server API, falling back to a generic message on failure
    logToFile('auto-commit: generating commit message');
    const generationController = new AbortController();
    const generationTimeout = setTimeout(
      () => generationController.abort(new Error('Commit message generation timed out')),
      COMMIT_MESSAGE_TIMEOUT_MS
    );
    let commitMessage: string;
    try {
      const result = await kiloClient.generateCommitMessage({
        path: workspacePath,
        signal: signal
          ? AbortSignal.any([signal, generationController.signal])
          : generationController.signal,
      });
      commitMessage = result.message.trim() || 'wip';
      logToFile(`auto-commit: generated commit message: ${commitMessage}`);
    } catch (err) {
      signal?.throwIfAborted();
      const msg = err instanceof Error ? err.message : String(err);
      logToFile(`auto-commit: commit message generation failed, using fallback: ${msg}`);
      commitMessage = 'wip';
    } finally {
      clearTimeout(generationTimeout);
    }
    signal?.throwIfAborted();
    commitMessage = appendCommitCoAuthor(commitMessage, opts.commitCoAuthor);

    emitStarted(onEvent, 'Committing changes...', messageId);

    // Stage all changes
    logToFile('auto-commit: staging changes');
    const addResult = await git(['add', '-A'], {
      cwd: workspacePath,
      ...(env ? { env, inheritEnv: false } : {}),
      timeoutMs: GIT_LOCAL_TIMEOUT_MS,
      signal,
    });
    if (addResult.exitCode !== 0) {
      const msg = `git add failed: ${redact(addResult.stderr.trim())}`;
      logToFile(`auto-commit: ${msg}`);
      emitCompleted(onEvent, { success: false, message: msg }, messageId);
      return { success: false, error: msg };
    }

    // Commit — retry with --no-verify if a pre-commit hook fails. A definitive
    // personal signing denial is not retried: skipping hooks cannot sign it.
    logToFile('auto-commit: committing');
    let commitResult = await commit(['commit', '-m', commitMessage]);
    if (
      !locallyCommitted &&
      personalSigning &&
      isGitSigningDenial(`${commitResult.stderr}\n${commitResult.stdout}`)
    ) {
      const msg = `git commit failed: ${redact(commitResult.stderr.trim())}`;
      logToFile(`auto-commit: personal commit signing denied; ${msg}`);
      emitCompleted(onEvent, { success: false, message: msg }, messageId);
      return { success: false, error: msg };
    }
    if (!locallyCommitted) {
      logToFile('auto-commit: commit failed, retrying with --no-verify');
      commitResult = await commit(['commit', '--no-verify', '-m', commitMessage]);
      if (!locallyCommitted) {
        const msg = `git commit failed: ${redact(commitResult.stderr.trim())}`;
        logToFile(`auto-commit: ${msg}`);
        emitCompleted(onEvent, { success: false, message: msg }, messageId);
        return { success: false, error: msg };
      }
    }
    logToFile(`auto-commit: commit succeeded: ${commitResult.stdout.trim()}`);

    if (signal?.aborted || commitResult.terminationReason) {
      return completeLocalCommit('Changes committed (push not attempted)');
    }

    // Publish. Only Kilo-Org requires signed commits, so only there does the
    // wrapper ask GitHub to create the commit; every other repository keeps the
    // plain Git push it always had. A personally signed commit is already
    // signed locally, so the GraphQL replay would replace it with a locally
    // unsigned commit; it is pushed directly instead. That push also sends any
    // earlier unpushed commit, and a signature-required branch rejects the
    // whole push when one of them is unsigned; the failure is reported and the
    // local history is never rewritten.
    pushStatus = 'unknown';
    // Re-check the branch and its tracking target after the commit: local git
    // config may have changed while the commit was being created.
    if (isProtectedBranchName(branch) && opts.upstreamBranch !== branch) {
      const msg = `Changes committed (push failed: protected branch ${branch})`;
      logToFile(`auto-commit: ${msg}`);
      pushStatus = 'failed';
      return completeLocalCommit(msg);
    }
    let pushTarget = branch;
    if (trackingUpstream) {
      const upstreamName = await resolveUpstreamBranch();
      if (upstreamName === undefined) {
        const msg = 'Changes committed (push failed: could not resolve upstream branch on origin)';
        logToFile(`auto-commit: ${msg}`);
        pushStatus = 'failed';
        return completeLocalCommit(msg);
      }
      if (!upstreamName.startsWith('origin/')) {
        const msg = 'Changes committed (push failed: the branch tracks a remote other than origin)';
        logToFile(`auto-commit: ${msg}`);
        pushStatus = 'failed';
        return completeLocalCommit(msg);
      }
      const upstreamBranch = upstreamName.slice('origin/'.length);
      if (!isValidBranchName(upstreamBranch)) {
        const msg = 'Changes committed (push failed: invalid upstream branch name)';
        logToFile(`auto-commit: ${msg}`);
        pushStatus = 'failed';
        return completeLocalCommit(msg);
      }
      if (isProtectedBranchName(upstreamBranch) && opts.upstreamBranch !== upstreamBranch) {
        const msg = `Changes committed (push failed: protected branch ${upstreamBranch})`;
        logToFile(`auto-commit: ${msg}`);
        pushStatus = 'failed';
        return completeLocalCommit(msg);
      }
      pushTarget = upstreamBranch;
    }
    if (personalSigning) {
      logToFile('auto-commit: personal signing is active; pushing the signed commit');
    } else {
      const publication = await publishSignedCommit({
        workspacePath,
        branch,
        trackingUpstream,
        ...(env === undefined ? {} : { env }),
        ...(signal === undefined ? {} : { signal }),
        log: logToFile,
      });
      if (publication.kind === 'committed') {
        logToFile(`auto-commit: published signed commit ${publication.commitOid}`);
        await adoptPublishedCommit(publication.commitOid, publication.commitMessage);
        await rememberPushedRemote(branch, trackingUpstream);
        logToFile('auto-commit: push command completed');
        logToFile('auto-commit: completed successfully');
        return completeLocalCommit('Changes committed; push command completed');
      }
      if (publication.kind === 'not_required') {
        logToFile('auto-commit: repository does not require signed commits; pushing with git');
      } else {
        // Kilo-Org blocks an unsigned commit, so a Git push would only produce a
        // rejection loop. Report the failure and keep the local commit.
        const publicationError = redact(publication.reason);
        logToFile(`auto-commit: signed commit unavailable: ${publicationError}`);
        pushStatus = publication.kind === 'failed' && publication.unknown ? 'unknown' : 'failed';
        return completeLocalCommit(
          `Changes committed (push failed: ${publicationError})`,
          publication.kind === 'failed' && publication.remoteBranchChanged
            ? 'remote_branch_changed'
            : undefined
        );
      }
    }

    // Push. Every push uses the destination that was just checked, with an
    // explicit refspec and without force, so local push settings cannot
    // redirect it or overwrite another branch.
    const pushArgs = pinnedPushArgs(branch, pushTarget, !trackingUpstream);
    logToFile(`auto-commit: pushing with args: git ${pushArgs.join(' ')}`);
    const pushResult = await git(pushArgs, {
      cwd: workspacePath,
      ...(env ? { env, inheritEnv: false } : {}),
      timeoutMs: GIT_PUSH_TIMEOUT_MS,
      signal,
    });
    if (pushResult.exitCode !== 0) {
      // Push failure is non-fatal — changes are committed locally
      const sanitizedPushError = redact(pushResult.stderr.trim());
      const failure = pushFailureReason(`${pushResult.stderr}\n${pushResult.stdout}`);
      const msg = `git push failed: ${sanitizedPushError}`;
      logToFile(`auto-commit: ${msg}${failure ? ` (${failure})` : ''}`);
      pushStatus =
        pushResult.terminationReason || pushResult.exitCode === 124 ? 'unknown' : 'failed';
      return completeLocalCommit(
        `Changes committed (push failed: ${sanitizedPushError})`,
        failure ?? undefined
      );
    }

    await rememberPushedRemote(branch, trackingUpstream);
    logToFile('auto-commit: push command completed');
    logToFile('auto-commit: completed successfully');
    return completeLocalCommit('Changes committed; push command completed');
  } catch (error) {
    const errorMsg = redact(error instanceof Error ? error.message : String(error));
    logToFile(`auto-commit: error - ${errorMsg}`);
    if (locallyCommitted) return completeLocalCommit(`Changes committed (${errorMsg})`);
    emitCompleted(
      onEvent,
      { success: false, message: `Auto-commit failed: ${errorMsg}` },
      messageId
    );
    return { success: false, error: errorMsg };
  } finally {
    released.resolve();
  }
}
