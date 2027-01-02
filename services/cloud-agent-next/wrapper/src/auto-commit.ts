import { randomUUID } from 'node:crypto';
import type { AutoCommitPushStatus, IngestEvent } from '../../src/shared/protocol.js';
import { FULL_COMMIT_HASH, immutableGit, readCommitObject } from './commit-objects.js';
import type { WrapperCommitCoAuthor } from '../../src/shared/wrapper-bootstrap.js';
import type { WrapperKiloClient } from './kilo-api.js';
import {
  hardenedWorkloadGitOptions,
  withWrapperNetwork,
  type WorkloadIdentity,
} from './control-plane/workload-identity.js';
import { getCurrentBranch, git, logToFile as writeLog } from './utils.js';
import { createWorktreeGitExecutor, pushFailureReason } from './control/worktree-git-operations.js';
import { gitSigningEnvironmentActive } from '../../src/shared/runtime-environment.js';
import { createSecretRedactor } from './redact-output.js';
import { publishSignedCommit } from './github-signed-commit.js';
import { credentialFreeGitUrl } from './control/git-credentials.js';
import {
  assertDirectoryActive,
  runDirectoryAutoCommit,
  WorktreeDeletingError,
} from './control/worktree-operations.js';

/** Timeout for local git operations (status, add, commit) */
const GIT_LOCAL_TIMEOUT_MS = 30_000;
/** Timeout for git push (network-bound) */
const GIT_PUSH_TIMEOUT_MS = 60_000;
/** Timeout for commit message generation API call */
const COMMIT_MESSAGE_TIMEOUT_MS = 30_000;
const COMMIT_EVIDENCE_TIMEOUT_MS = 5_000;

/** The shim marks every refusal with this prefix, so a signing failure stays identifiable. */
const GIT_SIGN_SHIM_DENIAL_MARKER = 'kilo-git-sign:';

function isGitSigningDenial(stderr: string): boolean {
  return stderr.includes(GIT_SIGN_SHIM_DENIAL_MARKER);
}

const INVALID_BRANCH_NAME_CHARACTERS = new Set(['~', '^', ':', '?', '*', '[', '\\']);

function hasInvalidBranchNameCharacter(name: string): boolean {
  for (const character of name) {
    const code = character.charCodeAt(0);
    if (code <= 32 || code === 127 || INVALID_BRANCH_NAME_CHARACTERS.has(character)) {
      return true;
    }
  }
  return false;
}

function hasUnsafeUrlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Rejects branch names that git would treat as an option or that would inject
 * a second refspec (or otherwise fail check-ref-format). Branch names are used
 * as git arguments and as refspec components, so they must never be trusted
 * from repository state alone.
 */
function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.startsWith('-') || name === '@' || name === 'HEAD') return false;
  if (hasInvalidBranchNameCharacter(name)) return false;
  if (name.includes('..') || name.includes('@{')) return false;
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return false;
  if (name.endsWith('.')) return false;
  return !name.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'));
}

function isProtectedBranchName(name: string): boolean {
  return name === 'main' || name === 'master';
}

type BranchStatus = { branch: string; dirty: boolean; upstream: string | undefined };

/**
 * Reads the checked-out branch, worktree state, and tracking target from a
 * single `git status --porcelain=v2 --branch` invocation. A missing header or
 * `(detached)` represents detached HEAD; callers must treat a missing header
 * as ambiguous when the status output was truncated, since the tail-only
 * bounded output drops leading headers.
 */
function parseBranchStatus(stdout: string): BranchStatus {
  let branch = '';
  let upstream: string | undefined;
  let dirty = false;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim();
      if (value !== '' && value !== '(detached)') branch = value;
    } else if (line.startsWith('# branch.upstream ')) {
      const value = line.slice('# branch.upstream '.length).trim();
      if (value !== '') upstream = value;
    } else if (line !== '' && !line.startsWith('# ')) {
      dirty = true;
    }
  }
  return { branch, dirty, upstream };
}

function allowsProtectedBranch(
  target: string,
  currentBranch: string,
  requestedBranch: string | undefined
): boolean {
  return (
    isProtectedBranchName(target) && requestedBranch === currentBranch && currentBranch === target
  );
}

/**
 * The push Git runs for an auto-commit. The explicit URL, source commit,
 * target refspec and non-force mode are pinned: a checkout can carry a push
 * remote, a push URL, a URL rewrite, a push refspec or a force setting that the
 * origin check does not see.
 */
function pinnedPushArgs(
  url: string,
  sourceCommit: string,
  targetBranch: string,
  setUpstream: boolean
): string[] {
  const refspec = `${sourceCommit}:refs/heads/${targetBranch}`;
  return ['push', '--no-force', ...(setUpstream ? ['-u'] : []), '--', url, refspec];
}

type PushDestination = { url: string } | { aborted: true } | { error: string };

type ConfigEntry = { key: string; value: string };
type ScopedConfigEntry = ConfigEntry & { scope: string };

const PUSH_CONFIG_KEY_PATTERN =
  '^(remote\\..*|credential\\..*|core\\.(gitproxy|askpass)|push\\..*|gpg\\..*|url\\..*\\.(push)?insteadof|http\\.(.+\\.)?(proxy.*|ssl.*|schannel.*|extraheader|cookiefile|savecookies|followredirects|proactiveauth|curloptresolve|pinnedpubkey|emptyauth|delegation))$';
const PUSH_CONFIG_KEY_RE = new RegExp(PUSH_CONFIG_KEY_PATTERN, 'i');
const SENSITIVE_PUSH_CONFIG_KEY_RE =
  /^(?:http\.|credential\.(?:.+\.)?helper$|core\.|push\.(?:followtags|gpgsign|pushoption|recursesubmodules|useforceifincludes)$|gpg\.(?:program|ssh\.(?:defaultkeycommand|program))$)/i;

function parseScopedNullConfigEntries(output: string): ScopedConfigEntry[] | undefined {
  if (output === '') return [];
  if (!output.endsWith('\0')) return undefined;
  const tokens = output.slice(0, -1).split('\0');
  if (tokens.length % 2 !== 0) return undefined;
  const entries: ScopedConfigEntry[] = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const scope = tokens[index];
    const raw = tokens[index + 1];
    if (scope === '' || raw === '') return undefined;
    const separator = raw.indexOf('\n');
    const key = separator < 0 ? raw : raw.slice(0, separator);
    const value = separator < 0 ? '' : raw.slice(separator + 1);
    if (key === '' || !PUSH_CONFIG_KEY_RE.test(key)) return undefined;
    entries.push({ scope, key, value });
  }
  return entries;
}

function commandScopeGitConfigEntries(env: NodeJS.ProcessEnv): ConfigEntry[] {
  const rawCount = env.GIT_CONFIG_COUNT;
  const parsedCount = rawCount !== undefined && /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
  const count = Number.isSafeInteger(parsedCount) ? parsedCount : 0;
  const entries: ConfigEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    if (key === undefined) continue;
    entries.push({
      key: key.toLowerCase(),
      value: env[`GIT_CONFIG_VALUE_${index}`] ?? '',
    });
  }
  return entries;
}

function pushHardeningConfigArgs(env: NodeJS.ProcessEnv): string[] {
  const commandEntries = commandScopeGitConfigEntries(env);
  const args = [
    '-c',
    'http.sslVerify=true',
    '-c',
    'http.extraHeader=',
    '-c',
    'http.cookieFile=',
    '-c',
    'http.saveCookies=false',
    '-c',
    'core.gitProxy=',
    '-c',
    'core.askPass=',
    '-c',
    'credential.helper=',
    '-c',
    'push.followTags=false',
    '-c',
    'push.gpgSign=false',
    '-c',
    'push.useForceIfIncludes=false',
    '-c',
    'push.pushOption=',
    '-c',
    'push.recurseSubmodules=no',
    '-c',
    'gpg.program=',
    '-c',
    'gpg.ssh.program=',
    '-c',
    'gpg.ssh.defaultKeyCommand=',
  ];
  for (const entry of commandEntries) {
    if (entry.key === 'credential.helper') {
      args.push('-c', `credential.helper=${entry.value}`);
    }
  }
  const hasCommandProxy = commandEntries.some(entry => entry.key === 'http.proxy');
  const hasProxyEnv = Object.entries(env).some(
    ([key, value]) =>
      ['http_proxy', 'https_proxy', 'all_proxy'].includes(key.toLowerCase()) &&
      typeof value === 'string' &&
      value !== ''
  );
  if (!hasCommandProxy && !hasProxyEnv) args.push('-c', 'http.proxy=');
  return args;
}

/**
 * Resolves the destination for the auto-commit push and rejects any configured
 * URL rewrite that would send the trusted origin URL somewhere else. The push
 * passes the URL explicitly, so `remote.origin.url` and `remote.origin.pushurl`
 * cannot redirect it.
 */
function configRemoteShadowsUrl(url: string, entries: readonly ConfigEntry[]): boolean {
  for (const { key } of entries) {
    if (!key.startsWith('remote.')) continue;
    const nameAndVariable = key.slice('remote.'.length);
    const separator = nameAndVariable.lastIndexOf('.');
    if (separator <= 0) continue;
    if (nameAndVariable.slice(0, separator) === url) return true;
  }
  return false;
}

function rewriteRedirectsUrl(url: string, entries: readonly ConfigEntry[]): boolean {
  for (const { key, value } of entries) {
    if (!key.startsWith('url.')) continue;
    const lowerKey = key.toLowerCase();
    const suffix = lowerKey.endsWith('.pushinsteadof')
      ? '.pushinsteadof'
      : lowerKey.endsWith('.insteadof')
        ? '.insteadof'
        : undefined;
    if (suffix === undefined) continue;
    const base = key.slice('url.'.length, key.length - suffix.length);
    if (value !== '' && !url.startsWith(value)) continue;
    if (`${base}${url.slice(value.length)}` !== url) return true;
  }
  return false;
}

type CommitEvidence = {
  commitHash: string;
  commitMessage?: string;
  committedAt?: string;
  commitMessageTruncated?: true;
};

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
  /** The trusted clone URL of this workspace root, used as the auto-commit push
   *  destination instead of the agent-writable repository remote configuration. */
  remoteUrl?: string;
  commitCoAuthor?: WrapperCommitCoAuthor;
  signal?: AbortSignal;
  /**
   * Final authorization before staging, committing, and pushing. Runs after the
   * read-only preparation (branch/status reads and commit-message generation), so
   * preparation can overlap other finalization I/O and is discarded if the turn
   * has been superseded.
   */
  beforeCommit?: (signal: AbortSignal | undefined) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  /** The wrapper's launch proxy and CA trust, for git that keeps the wrapper's identity. */
  wrapperNetwork?: Record<string, string>;
  /** Unprivileged workload identity to drop privileges to when invoking git. */
  workload?: WorkloadIdentity;
  /** Optional git runner seam for unit tests. */
  runGit?: typeof git;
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
    pushStatus?: AutoCommitPushStatus;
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

export function runAutoCommit(opts: AutoCommitOptions): Promise<AutoCommitResult> {
  return runDirectoryAutoCommit(opts.workspacePath, previous =>
    runAutoCommitInDirectory(opts, previous)
  );
}

async function runAutoCommitInDirectory(
  opts: AutoCommitOptions,
  previous: Promise<void>
): Promise<AutoCommitResult> {
  const { workspacePath, onEvent, kiloClient, messageId, userMessageId, signal, env } = opts;
  const runGitImpl = opts.runGit ?? git;
  const {
    workload,
    configArgs: gitConfigArgs,
    spawn: workloadSpawn,
    env: baseHardenedEnv,
  } = hardenedWorkloadGitOptions(env, opts.workload);
  const hardenedBaseEnv: NodeJS.ProcessEnv = {
    ...baseHardenedEnv,
    GIT_CONFIG: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
  };
  const wrapperGitEnv: NodeJS.ProcessEnv = {
    ...withWrapperNetwork(hardenedBaseEnv, opts.wrapperNetwork, workload),
    GIT_CONFIG: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
  };
  const commitConfigArgs = gitConfigArgs.filter(
    (arg, index) =>
      arg !== 'core.hooksPath=/dev/null' &&
      !(arg === '-c' && gitConfigArgs[index + 1] === 'core.hooksPath=/dev/null')
  );
  const canRunRepoCommitHooks = workload !== undefined || process.getuid?.() !== 0;
  const runAutoGit = (
    args: string[],
    timeoutMs: number,
    extraEnv?: NodeJS.ProcessEnv,
    allowRepoHooks = false,
    extraConfigArgs: readonly string[] = []
  ) => {
    // Repository commit hooks are agent code, so they never see the wrapper's proxy.
    const baseEnv = allowRepoHooks ? hardenedBaseEnv : wrapperGitEnv;
    const configArgs = allowRepoHooks && canRunRepoCommitHooks ? commitConfigArgs : gitConfigArgs;
    return runGitImpl(args, {
      cwd: workspacePath,
      configArgs: extraConfigArgs.length === 0 ? configArgs : [...configArgs, ...extraConfigArgs],
      ...(workloadSpawn === undefined ? {} : { spawn: workloadSpawn }),
      env: extraEnv === undefined ? baseEnv : { ...baseEnv, ...extraEnv },
      inheritEnv: false,
      timeoutMs,
      signal,
    });
  };
  const readCurrentBranch = async (): Promise<string> => {
    if (opts.runGit !== undefined) {
      const result = await runAutoGit(['branch', '--show-current'], GIT_LOCAL_TIMEOUT_MS);
      if (result.terminationReason === 'abort') throw new Error('git branch aborted');
      if (result.terminationReason === 'timeout') throw new Error('git branch timed out');
      return result.exitCode === 0 ? result.stdout.trim() : '';
    }
    return getCurrentBranch(workspacePath, GIT_LOCAL_TIMEOUT_MS, signal, hardenedBaseEnv, {
      configArgs: gitConfigArgs,
      ...(workloadSpawn === undefined ? {} : { spawn: workloadSpawn }),
    });
  };
  // The environment the wrapper pins for the runtime; personal signing is on
  // only when it carries the facade endpoint.
  const personalSigning = gitSigningEnvironmentActive(env ?? process.env);
  let locallyCommitted = false;
  let evidence: CommitEvidence | undefined;
  let pushStatus: AutoCommitPushStatus = 'not_attempted';
  const redact = createSecretRedactor(process.env, env ? [env] : [], opts.secretEnvKeys ?? []);
  const logToFile = (message: string): void => writeLog(redact(message));

  logToFile(`auto-commit: starting workspacePath=${workspacePath}`);

  async function commit(args: string[]) {
    const action = `kilo-autocommit-${randomUUID()}`;
    try {
      const result = await runAutoGit(
        args,
        GIT_LOCAL_TIMEOUT_MS,
        { GIT_REFLOG_ACTION: action },
        true
      );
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
        {
          timeoutMs: COMMIT_EVIDENCE_TIMEOUT_MS,
          maxOutputBytes: 256,
          ...(workload === undefined ? {} : { workload }),
        },
        runGitImpl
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
      const metadata = await readCommitObject(
        workspacePath,
        evidence.commitHash,
        {
          timeoutMs: remaining,
          ...(workload === undefined ? {} : { workload }),
        },
        runGitImpl
      );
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
      const metadata = await readCommitObject(
        workspacePath,
        commitOid,
        {
          timeoutMs: COMMIT_EVIDENCE_TIMEOUT_MS,
          ...(workload === undefined ? {} : { workload }),
        },
        runGitImpl
      );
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

  async function resolvePushDestination(): Promise<PushDestination> {
    if (signal?.aborted) return { aborted: true };
    let rawUrl: string;
    if (opts.remoteUrl !== undefined) {
      rawUrl = opts.remoteUrl.trim();
    } else {
      const origin = await runAutoGit(
        ['config', '--get-all', 'remote.origin.url'],
        GIT_LOCAL_TIMEOUT_MS
      );
      if (origin.terminationReason === 'abort' || signal?.aborted) return { aborted: true };
      if (origin.exitCode !== 0 || origin.terminationReason || origin.stdoutTruncated) {
        return { error: 'could not resolve the origin remote URL' };
      }
      const urls = origin.stdout
        .split('\n')
        .map(line => line.trim())
        .filter(line => line !== '');
      if (urls.length !== 1) {
        return { error: 'could not resolve the origin remote URL' };
      }
      rawUrl = urls[0];
    }
    const url = credentialFreeGitUrl(rawUrl);
    if (url === '' || url.startsWith('-') || hasUnsafeUrlCharacter(url)) {
      return { error: 'the origin remote URL is not valid' };
    }
    const rewrites = await runAutoGit(
      ['config', '--show-scope', '--null', '--get-regexp', PUSH_CONFIG_KEY_PATTERN],
      GIT_LOCAL_TIMEOUT_MS
    );
    if (rewrites.terminationReason === 'abort' || signal?.aborted) return { aborted: true };
    if (
      rewrites.terminationReason ||
      rewrites.stdoutTruncated ||
      (rewrites.exitCode !== 0 && rewrites.exitCode !== 1)
    ) {
      return { error: 'could not check the origin push URL' };
    }
    if (rewrites.exitCode === 0) {
      const entries = parseScopedNullConfigEntries(rewrites.stdout);
      if (entries === undefined) {
        return { error: 'could not check the origin push URL' };
      }
      if (configRemoteShadowsUrl(url, entries) || rewriteRedirectsUrl(url, entries)) {
        return { error: 'the origin push URL is redirected by local configuration' };
      }
      if (
        entries.some(
          entry => entry.scope !== 'command' && SENSITIVE_PUSH_CONFIG_KEY_RE.test(entry.key)
        )
      ) {
        return { error: 'the local repository configuration is not safe for pushing' };
      }
    }
    return { url };
  }

  async function recordPushTracking(
    sourceBranch: string,
    targetBranch: string,
    setUpstream: boolean,
    pushedCommit: string
  ): Promise<void> {
    try {
      const update = await runAutoGit(
        ['update-ref', `refs/remotes/origin/${targetBranch}`, pushedCommit],
        GIT_LOCAL_TIMEOUT_MS
      );
      if (update.exitCode !== 0 || update.terminationReason) {
        logToFile('auto-commit: could not update the origin tracking ref');
      }
      if (setUpstream) {
        const upstream = await runAutoGit(
          ['branch', `--set-upstream-to=origin/${targetBranch}`, '--', sourceBranch],
          GIT_LOCAL_TIMEOUT_MS
        );
        if (upstream.exitCode !== 0 || upstream.terminationReason) {
          logToFile('auto-commit: could not record the origin upstream');
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logToFile(`auto-commit: could not record the pushed branch tracking: ${message}`);
    }
  }

  async function rememberPushedRemote(branch: string, remoteBranch: string): Promise<void> {
    try {
      const executor = createWorktreeGitExecutor({
        directory: workspacePath,
        ...(env ? { env } : {}),
        ...(workload === undefined ? {} : { workload }),
        ...(opts.runGit === undefined ? {} : { runGit: opts.runGit }),
      });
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
    assertDirectoryActive(workspacePath);
    // Read branch, worktree state, and tracking target in a single call: a
    // clean worktree needs no separate branch lookup and skips after one Git
    // subprocess.
    const status = await runAutoGit(['status', '--porcelain=v2', '--branch'], GIT_LOCAL_TIMEOUT_MS);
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
    const branchStatus = parseBranchStatus(status.stdout);
    let branch = branchStatus.branch;
    if (!branch && status.stdoutTruncated === true) {
      // Large dirty worktrees exceed the output cap and keep only the status
      // tail, dropping the leading `# branch.head` header. Fall back to a
      // separate branch lookup instead of misclassifying the worktree as
      // detached HEAD.
      branch = await readCurrentBranch();
    }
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
      if (!allowsProtectedBranch(branch, branch, opts.upstreamBranch)) {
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

    if (!branchStatus.dirty) {
      logToFile('auto-commit: skipping - no uncommitted changes');
      emitCompleted(
        onEvent,
        { success: true, message: 'No uncommitted changes', skipped: true },
        messageId
      );
      return { success: true, skipped: true };
    }

    type UpstreamResolution =
      | { kind: 'resolved'; upstream: string }
      | { kind: 'none' }
      | { kind: 'aborted' }
      | { kind: 'failed' };

    const resolveUpstreamBranch = async (): Promise<UpstreamResolution> => {
      const upstream = await runAutoGit(
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
        GIT_LOCAL_TIMEOUT_MS
      );
      if (upstream.terminationReason === 'abort' || signal?.aborted) return { kind: 'aborted' };
      if (upstream.terminationReason !== undefined || upstream.exitCode === 124) {
        logToFile(
          `auto-commit: could not determine the upstream branch (exit=${upstream.exitCode}, reason=${upstream.terminationReason ?? 'none'})`
        );
        return { kind: 'failed' };
      }
      if (upstream.exitCode !== 0) return { kind: 'none' };
      const name = upstream.stdout.trim();
      return name ? { kind: 'resolved', upstream: name } : { kind: 'none' };
    };

    // Check actual git upstream (not stale config) to decide push strategy.
    const upstreamName = branchStatus.upstream;
    let trackingUpstream = upstreamName !== undefined;
    logToFile(`auto-commit: hasGitUpstream=${trackingUpstream}`);
    if (upstreamName !== undefined && upstreamName.startsWith('origin/')) {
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
      if (
        isProtectedBranchName(upstreamBranch) &&
        !allowsProtectedBranch(upstreamBranch, branch, opts.upstreamBranch)
      ) {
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

    if (opts.beforeCommit !== undefined) {
      const proceed = await opts.beforeCommit(signal);
      if (!proceed) {
        logToFile('auto-commit: skipped - commit authorization was withdrawn');
        emitCompleted(
          onEvent,
          { success: true, message: 'Auto-commit skipped', skipped: true },
          messageId
        );
        return { success: true, skipped: true };
      }
      signal?.throwIfAborted();
    }

    emitStarted(onEvent, 'Committing changes...', messageId);

    // Stage all changes
    logToFile('auto-commit: staging changes');
    const addResult = await runAutoGit(['add', '-A'], GIT_LOCAL_TIMEOUT_MS);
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
    // Re-check the branch and its tracking target after the commit: a hook or
    // local git config may have changed them while the commit was being created.
    const currentBranch = await readCurrentBranch();
    if (!currentBranch || !isValidBranchName(currentBranch)) {
      const msg = 'Changes committed (push failed: current branch is no longer valid)';
      logToFile(`auto-commit: ${msg}`);
      pushStatus = 'failed';
      return completeLocalCommit(msg);
    }
    if (isProtectedBranchName(currentBranch) && opts.upstreamBranch !== currentBranch) {
      const msg = `Changes committed (push failed: protected branch ${currentBranch})`;
      logToFile(`auto-commit: ${msg}`);
      pushStatus = 'failed';
      return completeLocalCommit(msg);
    }
    if (currentBranch !== branch) {
      const msg = 'Changes committed (push failed: current branch changed before push)';
      logToFile(`auto-commit: ${msg}`);
      pushStatus = 'failed';
      return completeLocalCommit(msg);
    }
    const upstreamResolution = await resolveUpstreamBranch();
    if (upstreamResolution.kind === 'aborted') {
      return completeLocalCommit('Changes committed (push not attempted)');
    }
    if (upstreamResolution.kind === 'failed') {
      const msg = 'Changes committed (push failed: could not determine the upstream branch)';
      logToFile(`auto-commit: ${msg}`);
      pushStatus = 'failed';
      return completeLocalCommit(msg);
    }
    const committedUpstreamName =
      upstreamResolution.kind === 'resolved' ? upstreamResolution.upstream : undefined;
    trackingUpstream = committedUpstreamName !== undefined;
    logToFile(`auto-commit: hasGitUpstream=${trackingUpstream} after commit`);
    let pushTarget = currentBranch;
    if (committedUpstreamName !== undefined) {
      const upstreamName = committedUpstreamName;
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
      if (
        isProtectedBranchName(upstreamBranch) &&
        !allowsProtectedBranch(upstreamBranch, currentBranch, opts.upstreamBranch)
      ) {
        const msg = `Changes committed (push failed: protected branch ${upstreamBranch})`;
        logToFile(`auto-commit: ${msg}`);
        pushStatus = 'failed';
        return completeLocalCommit(msg);
      }
      pushTarget = upstreamBranch;
    }

    // Resolve the trusted destination before publication: the signed-commit
    // path also reads from and publishes to this URL, never to the repository's
    // mutable remote configuration.
    if (signal?.aborted) return completeLocalCommit('Changes committed (push not attempted)');
    const destination = await resolvePushDestination();
    if ('aborted' in destination) {
      return completeLocalCommit('Changes committed (push not attempted)');
    }
    if ('error' in destination) {
      const msg = `Changes committed (push failed: ${destination.error})`;
      logToFile(`auto-commit: ${msg}`);
      pushStatus = 'failed';
      return completeLocalCommit(msg);
    }

    if (personalSigning) {
      logToFile('auto-commit: personal signing is active; pushing the signed commit');
    } else {
      const publication = await publishSignedCommit({
        workspacePath,
        remoteUrl: destination.url,
        branch,
        upstream: committedUpstreamName,
        ...(env === undefined ? {} : { env: hardenedBaseEnv }),
        ...(workload === undefined ? {} : { workload }),
        ...(signal === undefined ? {} : { signal }),
        log: logToFile,
      });
      if (publication.kind === 'committed') {
        logToFile(`auto-commit: published signed commit ${publication.commitOid}`);
        await adoptPublishedCommit(publication.commitOid, publication.commitMessage);
        await rememberPushedRemote(branch, pushTarget);
        pushStatus = 'pushed';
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

    // Push. Every push uses the resolved origin URL as an explicit destination,
    // pinned to the exact commit and target refspec, without force, so local
    // push settings cannot redirect it or overwrite another branch.
    let sourceCommit = evidence?.commitHash;
    if (sourceCommit === undefined) {
      const tip = await runAutoGit(
        ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
        GIT_LOCAL_TIMEOUT_MS
      );
      if (tip.terminationReason === 'abort' || signal?.aborted) {
        return completeLocalCommit('Changes committed (push not attempted)');
      }
      const value = tip.exitCode === 0 ? tip.stdout.trim() : '';
      if (!tip.terminationReason && !tip.stdoutTruncated && FULL_COMMIT_HASH.test(value)) {
        sourceCommit = value;
      }
    }
    if (sourceCommit === undefined) {
      const msg = 'Changes committed (push failed: could not resolve the commit to push)';
      logToFile(`auto-commit: ${msg}`);
      pushStatus = 'failed';
      return completeLocalCommit(msg);
    }
    const pushArgs = pinnedPushArgs(destination.url, sourceCommit, pushTarget, !trackingUpstream);
    logToFile(`auto-commit: pushing with args: git ${pushArgs.join(' ')}`);
    const pushResult = await runAutoGit(
      pushArgs,
      GIT_PUSH_TIMEOUT_MS,
      undefined,
      false,
      pushHardeningConfigArgs(wrapperGitEnv)
    );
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

    await recordPushTracking(branch, pushTarget, !trackingUpstream, sourceCommit);
    await rememberPushedRemote(branch, pushTarget);
    pushStatus = 'pushed';
    logToFile('auto-commit: push command completed');
    logToFile('auto-commit: completed successfully');
    return completeLocalCommit('Changes committed; push command completed');
  } catch (error) {
    if (error instanceof WorktreeDeletingError) throw error;
    const errorMsg = redact(error instanceof Error ? error.message : String(error));
    logToFile(`auto-commit: error - ${errorMsg}`);
    if (locallyCommitted) return completeLocalCommit(`Changes committed (${errorMsg})`);
    emitCompleted(
      onEvent,
      { success: false, message: `Auto-commit failed: ${errorMsg}` },
      messageId
    );
    return { success: false, error: errorMsg };
  }
}
