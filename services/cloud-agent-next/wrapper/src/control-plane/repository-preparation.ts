import {
  CONTROL_PLANE_COMMAND_FAILURE_OUTPUT_MAX_LENGTH,
  CONTROL_PLANE_COMMAND_TEXT_MAX_LENGTH,
  CONTROL_PLANE_SETUP_EVENTS,
  CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH,
  type ControlPlaneCommandFailure,
  type ControlPlaneRouteSpec,
  type ControlPlaneSetupCommandKind,
  type ControlPlaneSetupEvent,
} from '../../../src/shared/control-plane-protocol.js';
import { parseControlPlaneCredential } from '../../../src/shared/control-plane-credential.js';
import type { WorkspaceFailureSubtype } from '../../../src/shared/wrapper-bootstrap.js';
import { WrapperBootstrapError } from '../bootstrap-error.js';
import { HARDENED_GIT_ENV } from '../hardened-git-env.js';
import { cleanTerminalOutput, gitOperationError, type GitRouteClass } from '../git-errors.js';
import { credentialFreeGitUrl } from '../control/git-credentials.js';
import { createOutputRedactor } from '../redact-output.js';
import { matchesProviderReviewRef } from '../../../src/shared/git-branch.js';
import { isSyntheticReviewRef } from '../git-review-ref.js';
import {
  SETUP_COMMAND_HARD_TIMEOUT_MS,
  SETUP_COMMAND_INACTIVITY_TIMEOUT_MS,
} from '../../../src/shared/setup-script.js';
import { isBloblessReviewCloneEligible, createGitProgressReporter } from '../session-bootstrap.js';
import {
  isTimeoutTermination,
  type ExecResult,
  type ProcessOptions,
  type ProcessOutputStream,
} from '../utils.js';

/**
 * Repository preparation shared by session preparation (`prepare.ts`) and the
 * environment builder: clone with bounded network retries, setup commands with
 * redacted, bounded output, and the commit a workspace ended at. Session
 * concerns (routes, stamps, adoption, Kilo) stay with the session caller; build
 * concerns (default-branch pinning, credential cleanup, capture) stay with the
 * builder.
 */

export const LOCAL_GIT_TIMEOUT_MS = 30_000;
export const BITMAP_CLONE_HISTORY_DEEPEN = 200;
/** Spec §7 "Clone or fetch": network errors get 3 attempts with backoff. */
const CLONE_RETRY_ATTEMPTS = 3;
const CLONE_RETRY_BACKOFF_MS = [1_000, 2_000];
/** Upper bound on one setup-output event so a chatty command cannot flood the wire. */
export const SETUP_OUTPUT_EVENT_LIMIT = CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH;
/** Coalescing window for streamed setup output. */
export const SETUP_OUTPUT_FLUSH_INTERVAL_MS = 250;
/** Per-command character budget for live-streamed setup output, including the final tail. */
export const SETUP_OUTPUT_COMMAND_MAX_CHARS = 64 * 1024;
/** Per-command event budget for live-streamed setup output, including the final tail. */
export const SETUP_OUTPUT_COMMAND_MAX_EVENTS = 64;
const SETUP_OUTPUT_TRUNCATION_NOTICE = '[setup output truncated]\n';

function appendBoundedSetupOutput(pending: string, chunk: string): string {
  const combined = `${pending}${chunk}`;
  if (combined.length <= SETUP_OUTPUT_EVENT_LIMIT) return combined;
  const tailLength = SETUP_OUTPUT_EVENT_LIMIT - SETUP_OUTPUT_TRUNCATION_NOTICE.length;
  return `${SETUP_OUTPUT_TRUNCATION_NOTICE}${combined.slice(-tailLength)}`;
}

function boundedSetupOutputEvent(output: string, withNotice: boolean): string {
  const needsNotice = withNotice && !output.startsWith(SETUP_OUTPUT_TRUNCATION_NOTICE);
  if (needsNotice || output.length > SETUP_OUTPUT_EVENT_LIMIT) {
    const tailLength = SETUP_OUTPUT_EVENT_LIMIT - SETUP_OUTPUT_TRUNCATION_NOTICE.length;
    output = `${SETUP_OUTPUT_TRUNCATION_NOTICE}${output.slice(-tailLength)}`;
  }
  if (!output.endsWith('\n')) {
    output =
      output.length < SETUP_OUTPUT_EVENT_LIMIT
        ? `${output}\n`
        : `${output.slice(0, SETUP_OUTPUT_EVENT_LIMIT - 1)}\n`;
  }
  return output;
}

export type RepositoryGit = NonNullable<ControlPlaneRouteSpec['git']>;

/**
 * Spec §7: eligible managed GitHub HTTPS preparation opts into the
 * two invocation-scoped native Git options together. `proactiveAuth=basic`
 * makes the first request carry the existing URL-bound control alias so
 * contained resolution, repository-authorized redemption and the bounded
 * Retry-After handler run instead of an anonymous first request;
 * `followRedirects=false` fails every redirect (including a same-origin one)
 * rather than letting Git reattach the alias to a redirected request. Never one
 * option without the other, and never on an ineligible command.
 */
const MANAGED_GITHUB_PREPARATION_GIT_CONFIG = [
  '-c',
  'http.https://github.com/.proactiveAuth=basic',
  '-c',
  'http.https://github.com/.followRedirects=false',
] as const;

/**
 * The single eligibility decision for the two invocation-scoped options. Both
 * options or neither: the command must clone, fetch, or check out a code review
 * that can lazily fetch blobs. The platform
 * must be managed GitHub, the token must parse as a `github` control alias, and
 * the URL must be the direct HTTPS default-port github.com URL. Callers judge
 * the route's git source, never the password parsed back out of the
 * authenticated URL.
 */
export function isSingleBranchCloneEligible(
  spec: Pick<ControlPlaneRouteSpec, 'createdOnPlatform' | 'git' | 'branch' | 'branchMode'>
): boolean {
  if (!spec.git) return false;
  const useBlobless = isBloblessReviewCloneEligible(
    spec.createdOnPlatform,
    spec.git.platform,
    spec.git.token
  );
  if (!useBlobless) return false;
  const noCheckout =
    spec.createdOnPlatform === 'code-review' &&
    spec.branch !== undefined &&
    isSyntheticReviewRef(spec.branch) &&
    spec.branchMode !== 'working';
  return (
    noCheckout ||
    spec.branch === undefined ||
    spec.branchMode === 'default' ||
    spec.branchMode === 'working' ||
    spec.branchMode === 'observed'
  );
}

export function managedGitHubPreparationGitArgs(
  spec: Pick<ControlPlaneRouteSpec, 'git' | 'createdOnPlatform'>,
  command: string
): string[] {
  if (
    command !== 'clone' &&
    command !== 'fetch' &&
    !(
      command === 'checkout' &&
      isBloblessReviewCloneEligible(spec.createdOnPlatform, spec.git?.platform, spec.git?.token)
    )
  )
    return [];
  const git = spec.git;
  if (!git || git.platform !== 'github') return [];
  if (!git.token || parseControlPlaneCredential(git.token)?.purpose !== 'github') return [];
  let url: URL;
  try {
    url = new URL(git.url);
  } catch {
    return [];
  }
  // WHATWG `URL.port` is '' for both `https://github.com/...` and an explicit
  // `:443`, so explicit 443 is eligible and only a non-empty port is excluded.
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '') return [];
  return [...MANAGED_GITHUB_PREPARATION_GIT_CONFIG];
}

const GIT_LFS_DISABLE_ENTRIES = [
  ['filter.lfs.smudge', ''],
  ['filter.lfs.clean', ''],
  ['filter.lfs.process', ''],
  ['filter.lfs.required', 'false'],
] as const;

/**
 * Return a copy of `env` that disables system/global git config and every
 * git-lfs filter, preserving existing enumerated `GIT_CONFIG_*` slots (the
 * platform credential helper, useHttpPath, and personal signing) at their
 * original indices. Re-running it on an environment that already disables
 * git-lfs is a no-op beyond the fixed keys.
 */
export function withGitLfsDisabledEnv(env: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {
    ...env,
    GIT_CONFIG_NOSYSTEM: HARDENED_GIT_ENV.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: HARDENED_GIT_ENV.GIT_CONFIG_GLOBAL,
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  const rawCount = env.GIT_CONFIG_COUNT;
  const parsedCount = rawCount !== undefined && /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
  const count = Number.isSafeInteger(parsedCount) ? parsedCount : 0;
  const effective = new Map<string, string>();
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    if (key !== undefined) effective.set(key, env[`GIT_CONFIG_VALUE_${index}`] ?? '');
  }
  const missing = GIT_LFS_DISABLE_ENTRIES.filter(([key, value]) => effective.get(key) !== value);
  if (missing.length === 0) return result;
  // Append at the active count so indices stay contiguous. Slots at or above
  // the count are inactive by Git's contract and can be safely reused instead
  // of resurrecting them by raising the count past a stale key.
  let next = count;
  for (const [key, value] of missing) {
    result[`GIT_CONFIG_KEY_${next}`] = key;
    result[`GIT_CONFIG_VALUE_${next}`] = value;
    next += 1;
  }
  result.GIT_CONFIG_COUNT = String(next);
  return result;
}

/**
 * The remote refusals a bounded retry can clear: a transport failure, a rate
 * limit, or a remote HTTP 5xx. Every other failure is a decision about access,
 * the repository or the branch, which the same request cannot change.
 */
function isRetryableRemoteFailure(
  subtype: WorkspaceFailureSubtype | undefined
): subtype is 'git_network_failed' | 'git_rate_limited' | 'git_remote_server_error' {
  return (
    subtype === 'git_network_failed' ||
    subtype === 'git_rate_limited' ||
    subtype === 'git_remote_server_error'
  );
}

/**
 * The git subcommand of a remote command, after any leading `-c key=value`
 * pairs. The callers build these argument lists, so the result is always a
 * command word; this keeps a retry diagnostic from naming `fetch` for an
 * `ls-remote` or a bare-repository `init`.
 */
function remoteGitOperation(args: string[]): string {
  let index = 0;
  while (index < args.length && args[index] === '-c') index += 2;
  return args[index] ?? 'remote';
}

export type RunSetupCommand = (
  command: string,
  directory: string,
  env: Record<string, string>,
  onOutput?: (stream: ProcessOutputStream, output: string) => void,
  signal?: AbortSignal
) => Promise<ExecResult>;

export type RepositoryPreparationDeps = {
  runGit: (args: string[], options?: ProcessOptions) => Promise<ExecResult>;
  runSetup: RunSetupCommand;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  mkdir: (directory: string) => Promise<void>;
  hasGit: (directory: string) => Promise<boolean>;
  log: (message: string) => void;
  /** Coalescing cadence for setup output; defaults to SETUP_OUTPUT_FLUSH_INTERVAL_MS. */
  setupOutputFlushIntervalMs?: number;
  /**
   * The subtype a timed-out `headCommit` reports. The session preparation
   * selects it from the launch gate; the environment builder omits it and keeps
   * the legacy `workspace_setup_unknown`.
   */
  headCommitTimeoutSubtype?: WorkspaceFailureSubtype;
  /**
   * Test-only opt-in for `file://` origins used by real-git fixtures. Production
   * callers never set it, so only `https:`, `http:`, and (in tests) `file:` URLs
   * can reach Git.
   */
  allowFileProtocolForTest?: boolean;
};

export type CloneInput = {
  sessionId?: string;
  createdOnPlatform?: string;
  branch?: string;
  branchMode?: ControlPlaneRouteSpec['branchMode'];
  baseSha?: string;
  reviewBaseBranch?: string;
  onCloneAttempt?: (scope: 'review_base' | 'default_branch' | 'all') => void;
  git: RepositoryGit | undefined;
  directory: string;
  cloneCwd?: string;
  env: Record<string, string>;
  redact: (text: string) => string;
  signal: AbortSignal;
  /** A display line for the clone step; `undefined` marks the step start. */
  onProgress: (detail?: string) => void;
};

/** Eligibility is the same for a new clone and an unstamped checkout retry. */
export function reviewCloneBase(
  spec: Pick<
    ControlPlaneRouteSpec,
    'createdOnPlatform' | 'git' | 'branch' | 'branchMode' | 'reviewBaseBranch'
  >
): string | undefined {
  return spec.createdOnPlatform === 'code-review' &&
    spec.branchMode === undefined &&
    spec.branch !== undefined &&
    matchesProviderReviewRef(spec.git?.platform, spec.branch)
    ? spec.reviewBaseBranch
    : undefined;
}

export type SetupCommandsInput = {
  commands: readonly string[];
  /** Which list these commands came from; reported on every setup event. */
  kind: ControlPlaneSetupCommandKind;
  directory: string;
  env: Record<string, string>;
  redact: (text: string) => string;
  signal: AbortSignal;
  /**
   * When true, a failing command is recorded and the next command runs; the
   * returned failures are reported non-fatally. When false (default), the first
   * failure throws and fails the caller, as an environment build requires.
   */
  continueOnFailure?: boolean;
  /** Receives each command's start, redacted output and end. */
  onEvent: (event: ControlPlaneSetupEvent) => void;
  /** Safe identifiers appended to the failure log line; never values. */
  logContext: string;
};

export type RepositoryPreparation = {
  /** Validate a raw clone URL before normalization or Git starts. */
  validateCloneUrl: (url: string) => void;
  runNetworkGit: (
    args: string[],
    options: ProcessOptions,
    redact: (text: string) => string,
    signal: AbortSignal
  ) => Promise<ExecResult>;
  cloneRepository: (input: CloneInput) => Promise<{ singleBranch: boolean }>;
  runSetupCommands: (
    input: SetupCommandsInput,
    execute?: RunSetupCommand
  ) => Promise<ControlPlaneCommandFailure[]>;
  headCommit: (
    directory: string,
    env: Record<string, string>,
    signal: AbortSignal,
    execute?: RepositoryPreparationDeps['runGit']
  ) => Promise<string>;
};

/**
 * Validate the raw repository URL before normalization or any git process
 * starts. The refusal deliberately omits the URL so no URL content reaches a
 * message or log line.
 */
function assertAllowedCloneUrl(url: string, allowFileProtocolForTest: boolean): void {
  const reject = (): never => {
    throw new WrapperBootstrapError({
      code: 'WORKSPACE_SETUP_FAILED',
      subtype: 'workspace_setup_unknown',
      message: 'Repository URL is not supported',
      retryable: false,
    });
  };
  if (url.length === 0 || url !== url.trim()) reject();
  for (let index = 0; index < url.length; index += 1) {
    const code = url.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) reject();
  }
  if (url.startsWith('-')) reject();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return reject();
  }
  const allowed =
    parsed.protocol === 'https:' ||
    parsed.protocol === 'http:' ||
    (allowFileProtocolForTest && parsed.protocol === 'file:');
  if (!allowed) reject();
}

const SETUP_COMMAND_LABEL: Record<ControlPlaneSetupCommandKind, string> = {
  build: 'Setup command',
  session_setup: 'Session setup command',
  start: 'Start command',
};

export function createRepositoryPreparation(
  deps: RepositoryPreparationDeps
): RepositoryPreparation {
  const { runGit, runSetup, sleep, mkdir, hasGit, log } = deps;
  const allowFileProtocolForTest = deps.allowFileProtocolForTest === true;
  const validateCloneUrl = (url: string): void => {
    assertAllowedCloneUrl(url, allowFileProtocolForTest);
  };
  const headCommitTimeoutSubtype = deps.headCommitTimeoutSubtype ?? 'workspace_setup_unknown';
  const setupOutputFlushIntervalMs =
    deps.setupOutputFlushIntervalMs ?? SETUP_OUTPUT_FLUSH_INTERVAL_MS;

  /**
   * The only evidence that a transient remote refusal recovered is the retry
   * itself, so name the operation, the attempt and the failure class. Every
   * value is bounded; no URL, ref, path or token enters the line.
   */
  function logRemoteRetry(
    operation: string,
    attempt: number,
    subtype: WorkspaceFailureSubtype
  ): void {
    log(
      `control-plane remote git retry operation=${operation} attempt=${attempt + 1} of=${CLONE_RETRY_ATTEMPTS} subtype=${subtype}`
    );
  }

  /** Runs a git command that talks to the remote; a retryable remote failure retries with backoff. */
  async function runNetworkGit(
    args: string[],
    options: ProcessOptions,
    redact: (text: string) => string,
    signal: AbortSignal
  ): Promise<ExecResult> {
    let last: ExecResult | undefined;
    for (let attempt = 1; attempt <= CLONE_RETRY_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted();
      last = await runGit(args, options);
      if (last.exitCode === 0) return last;
      const failure = gitOperationError(last, 'clone', redact);
      const { subtype } = failure;
      if (!isRetryableRemoteFailure(subtype) || attempt === CLONE_RETRY_ATTEMPTS) return last;
      logRemoteRetry(remoteGitOperation(args), attempt, subtype);
      await sleep(CLONE_RETRY_BACKOFF_MS[attempt - 1] ?? 0, signal);
    }
    return last as ExecResult;
  }

  async function cloneRepository(input: CloneInput): Promise<{ singleBranch: boolean }> {
    const { directory, env, redact, signal, onProgress } = input;
    const spec = input;
    onProgress();
    await mkdir(directory);
    if (!spec.git || (await hasGit(directory))) return { singleBranch: false };
    validateCloneUrl(spec.git.url);
    const gitEnv: Record<string, string> = {
      ...withGitLfsDisabledEnv(env),
      GIT_ALLOW_PROTOCOL: allowFileProtocolForTest ? 'https:http:file' : 'https:http',
    };
    const gitRoute: GitRouteClass = spec.git.token ? 'managed' : 'direct';
    const cloneUrl = credentialFreeGitUrl(spec.git.url);
    const gitConfigArgs = managedGitHubPreparationGitArgs(spec, 'clone');
    const useBlobless = isBloblessReviewCloneEligible(
      spec.createdOnPlatform,
      spec.git.platform,
      spec.git.token
    );
    const noCheckout =
      spec.createdOnPlatform === 'code-review' &&
      spec.branch !== undefined &&
      isSyntheticReviewRef(spec.branch) &&
      spec.branchMode !== 'working';
    const useSingleBranch = isSingleBranchCloneEligible(spec);
    // Two-step bitmap-backed blobless clone: cloning the tip with --depth=1 lets
    // GitHub/GitLab serve all working-tree blobs from a precomputed reachability
    // bitmap in one packfile instead of forcing checkout to issue a 20k+ individual
    // blob promisor fetch. Step 2 then deepens recent commit/tree metadata bloblessly
    // (--deepen=200, ~0.5s) while remote.origin.fetch is still single-branch, avoiding
    // full --unshallow tree walks across 18k+ commits that time out under concurrent load.
    const useBitmapBlobless = useBlobless && useSingleBranch && spec.baseSha === undefined;
    const isFilterRejectedOutput = (res: ExecResult): boolean =>
      res.exitCode !== 0 &&
      !res.terminationReason &&
      /(?:filter(?:ing)?[^\r\n]*(?:not supported|not recognized|rejected)|(?:does not support|unsupported|invalid)[^\r\n]*filter)/i.test(
        `${res.stderr}\n${res.stdout}`
      );
    // Clone the target; the provider's synthetic head (including forks) is
    // fetched separately, never by source branch.
    let reviewBase = useSingleBranch ? reviewCloneBase(spec) : undefined;
    const startedAt = Date.now();
    let cloneAttempts = 0;
    let filterRejected = false;
    const runClone = async (): Promise<ExecResult> => {
      signal.throwIfAborted();
      cloneAttempts += 1;
      input.onCloneAttempt?.(
        reviewBase ? 'review_base' : useSingleBranch ? 'default_branch' : 'all'
      );
      const cloned = await runGit(
        [
          ...gitConfigArgs,
          'clone',
          '--progress',
          ...(useBitmapBlobless
            ? ['--depth=1', '--single-branch', '--no-tags']
            : [
                ...(useBlobless && !filterRejected ? ['--filter=blob:none'] : []),
                ...(useSingleBranch ? ['--single-branch', '--no-tags'] : []),
              ]),
          ...(noCheckout ? ['--no-checkout'] : []),
          ...(reviewBase ? [`--branch=${reviewBase}`] : []),
          '--',
          cloneUrl,
          directory,
        ],
        {
          cwd: input.cloneCwd,
          env: gitEnv,
          inheritEnv: false,
          signal,
          onOutput: createGitProgressReporter(progressText =>
            onProgress(`Cloning repository... ${progressText}`)
          ),
        }
      );
      signal.throwIfAborted();
      return cloned;
    };
    let lastError: WrapperBootstrapError | undefined;
    for (let attempt = 1; attempt <= CLONE_RETRY_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted();
      if (attempt > 1) {
        onProgress(`Retrying clone (attempt ${attempt} of ${CLONE_RETRY_ATTEMPTS})`);
      }
      let cloned = await runClone();
      if (useBlobless && !useBitmapBlobless && !filterRejected && isFilterRejectedOutput(cloned)) {
        filterRejected = true;
        log(`control-plane blobless clone rejected; retrying full clone session=${spec.sessionId}`);
        cloned = await runClone();
      }
      if (cloned.exitCode === 0) {
        lastError = undefined;
        break;
      }
      // A base deleted since dispatch need not prevent fetching the review.
      // Spend a remaining attempt on the default branch, under the same deadline.
      if (
        reviewBase &&
        attempt < CLONE_RETRY_ATTEMPTS &&
        !cloned.terminationReason &&
        cloned.stderr.includes(`Remote branch ${reviewBase} not found in upstream`)
      ) {
        reviewBase = undefined;
        continue;
      }
      lastError = gitOperationError(cloned, 'clone', redact, gitRoute);
      const { subtype } = lastError;
      if (!isRetryableRemoteFailure(subtype) || attempt === CLONE_RETRY_ATTEMPTS) break;
      logRemoteRetry('clone', attempt, subtype);
      await sleep(CLONE_RETRY_BACKOFF_MS[attempt - 1] ?? 0, signal);
    }
    if (lastError) throw lastError;
    if (useBitmapBlobless) {
      const shallowCheck = await runGit(['rev-parse', '--is-shallow-repository'], {
        cwd: directory,
        env: gitEnv,
        inheritEnv: false,
        signal,
      });
      signal.throwIfAborted();
      if (shallowCheck.exitCode === 0 && shallowCheck.stdout.trim() === 'true') {
        const fetchConfigArgs = managedGitHubPreparationGitArgs(spec, 'fetch');
        const deepenArg = `--deepen=${BITMAP_CLONE_HISTORY_DEEPEN}`;
        let deepened = await runNetworkGit(
          [...fetchConfigArgs, 'fetch', '--no-tags', '--filter=blob:none', deepenArg, 'origin'],
          { cwd: directory, env: gitEnv, inheritEnv: false, signal },
          redact,
          signal
        );
        signal.throwIfAborted();
        if (isFilterRejectedOutput(deepened)) {
          filterRejected = true;
          log(
            `control-plane blobless deepen rejected; retrying full deepen session=${spec.sessionId}`
          );
          deepened = await runNetworkGit(
            [...fetchConfigArgs, 'fetch', '--no-tags', deepenArg, 'origin'],
            { cwd: directory, env: gitEnv, inheritEnv: false, signal },
            redact,
            signal
          );
          signal.throwIfAborted();
        }
        if (deepened.exitCode !== 0) {
          throw gitOperationError(deepened, 'clone', redact, gitRoute);
        }
      }
    }
    if (useSingleBranch) {
      // Restore normal fetch refspec and tag behavior after the narrowed clone and
      // single-branch deepen so in-session fetches, Sync/Restack, and tag lookups
      // work identically to a full-ref clone without downloading unrelated branches.
      const refspec = await runGit(
        ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
        { cwd: directory, env: gitEnv, inheritEnv: false, signal }
      );
      if (refspec.exitCode !== 0) {
        throw gitOperationError(refspec, 'clone', redact, gitRoute);
      }
      const tagOpt = await runGit(['config', '--unset', 'remote.origin.tagOpt'], {
        cwd: directory,
        env: gitEnv,
        inheritEnv: false,
        signal,
      });
      if (tagOpt.exitCode !== 0 && tagOpt.exitCode !== 5) {
        throw gitOperationError(tagOpt, 'clone', redact, gitRoute);
      }
    }
    let filterHonored = false;
    if (useBlobless && !filterRejected) {
      const promisor = await runGit(['config', '--get', 'remote.origin.promisor'], {
        cwd: directory,
        env: gitEnv,
        inheritEnv: false,
        signal,
      });
      filterHonored = promisor.exitCode === 0 && promisor.stdout.trim() === 'true';
    }
    const mode = filterRejected ? 'blobless_fallback' : filterHonored ? 'blobless' : 'full';
    log(
      `control-plane clone complete session=${spec.sessionId} mode=${mode} attempts=${cloneAttempts} durationMs=${Date.now() - startedAt}`
    );
    return { singleBranch: useSingleBranch };
  }

  async function runSetupCommands(
    input: SetupCommandsInput,
    execute = runSetup
  ): Promise<ControlPlaneCommandFailure[]> {
    const { commands, kind, directory, env, redact, signal, onEvent, logContext } = input;
    const label = SETUP_COMMAND_LABEL[kind];
    const failures: ControlPlaneCommandFailure[] = [];
    // Spec §9: a setup failure must show the command output, so each command's
    // start, output and end are reported, not only written to the wrapper log.
    for (const [index, command] of commands.entries()) {
      signal.throwIfAborted();
      const commandNumber = index + 1;
      const commandText = redact(command).slice(0, CONTROL_PLANE_COMMAND_TEXT_MAX_LENGTH);
      onEvent({
        type: CONTROL_PLANE_SETUP_EVENTS.started,
        properties: {
          command: commandNumber,
          commandCount: commands.length,
          kind,
          commandText,
        },
      });
      let outputTail = '';
      let outputLogged = false;
      let pendingOutput = '';
      let emittedOutputChars = 0;
      let emittedOutputEvents = 0;
      let outputStreamCapped = false;
      let flushTimer: ReturnType<typeof setTimeout> | undefined;

      const clearFlushTimer = (): void => {
        if (flushTimer === undefined) return;
        clearTimeout(flushTimer);
        flushTimer = undefined;
      };

      const emitOutput = (outputText: string): void => {
        if (signal.aborted || outputText.length === 0) return;
        onEvent({
          type: CONTROL_PLANE_SETUP_EVENTS.output,
          properties: {
            command: commandNumber,
            kind,
            output: outputText,
          },
        });
      };

      const flushPendingOutput = (): void => {
        clearFlushTimer();
        if (signal.aborted) {
          pendingOutput = '';
          return;
        }
        if (pendingOutput === '' || outputStreamCapped) return;
        const outputText = boundedSetupOutputEvent(pendingOutput, false);
        const nextChars = emittedOutputChars + outputText.length;
        const nextEvents = emittedOutputEvents + 1;
        // Reserve one event and SETUP_OUTPUT_EVENT_LIMIT characters for the final tail.
        if (
          nextChars > SETUP_OUTPUT_COMMAND_MAX_CHARS - SETUP_OUTPUT_EVENT_LIMIT ||
          nextEvents > SETUP_OUTPUT_COMMAND_MAX_EVENTS - 1
        ) {
          outputStreamCapped = true;
          return;
        }
        pendingOutput = '';
        emittedOutputChars = nextChars;
        emittedOutputEvents = nextEvents;
        emitOutput(outputText);
      };

      const flushFinalOutput = (): void => {
        clearFlushTimer();
        if (signal.aborted) {
          pendingOutput = '';
          return;
        }
        if (pendingOutput === '') return;
        const outputText = boundedSetupOutputEvent(pendingOutput, outputStreamCapped);
        pendingOutput = '';
        emitOutput(outputText);
      };

      const scheduleFlush = (): void => {
        if (flushTimer !== undefined || signal.aborted || outputStreamCapped) return;
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          flushPendingOutput();
        }, setupOutputFlushIntervalMs);
      };

      const onAbort = (): void => {
        clearFlushTimer();
        pendingOutput = '';
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const output = createOutputRedactor(
        text => redact(cleanTerminalOutput(text)),
        text => {
          if (signal.aborted) return;
          const cleaned = text.trim();
          if (!cleaned) return;
          if (!outputLogged) {
            outputLogged = true;
            log(`control-plane ${kind} command ${commandNumber} produced output`);
          }
          const chunk = `${cleaned.slice(0, SETUP_OUTPUT_EVENT_LIMIT - 1)}\n`;
          outputTail = `${outputTail}${chunk}`.slice(
            -CONTROL_PLANE_COMMAND_FAILURE_OUTPUT_MAX_LENGTH
          );
          pendingOutput = appendBoundedSetupOutput(pendingOutput, chunk);
          if (!outputStreamCapped) scheduleFlush();
        }
      );
      try {
        const startedAt = Date.now();
        const result = await execute(command, directory, env, output.onOutput, signal);
        signal.throwIfAborted();
        output.flush();
        signal.throwIfAborted();
        flushFinalOutput();
        const elapsedMs = result.elapsedMs ?? Date.now() - startedAt;
        if (result.exitCode !== 0) {
          const timedOut = result.terminationReason !== undefined;
          log(
            `control-plane ${kind} command failed ${logContext} index=${commandNumber} count=${commands.length} exitCode=${result.exitCode} terminationReason=${result.terminationReason ?? 'nonzero'} elapsedMs=${elapsedMs} inactivityTimeoutMs=${SETUP_COMMAND_INACTIVITY_TIMEOUT_MS} hardTimeoutMs=${SETUP_COMMAND_HARD_TIMEOUT_MS}`
          );
          const message = `${label} ${commandNumber} ${timedOut ? 'timed out' : 'failed'}`;
          onEvent({
            type: CONTROL_PLANE_SETUP_EVENTS.finished,
            properties: {
              command: commandNumber,
              kind,
              exitCode: result.exitCode,
              ...(result.terminationReason === undefined
                ? {}
                : { terminationReason: result.terminationReason }),
              safeError: message,
            },
          });
          const failure: ControlPlaneCommandFailure = {
            kind,
            index: commandNumber,
            commandText,
            exitCode: result.exitCode,
            ...(result.terminationReason === undefined
              ? {}
              : { terminationReason: result.terminationReason }),
            elapsedMs,
            ...(outputTail === '' ? {} : { outputTail }),
          };
          if (input.continueOnFailure === true) {
            failures.push(failure);
            continue;
          }
          throw new WrapperBootstrapError({
            code: 'WORKSPACE_SETUP_FAILED',
            subtype: timedOut ? 'setup_command_timeout' : 'setup_command_failed',
            message,
            retryable: true,
          });
        }
        onEvent({
          type: CONTROL_PLANE_SETUP_EVENTS.finished,
          properties: { command: commandNumber, kind, exitCode: 0 },
        });
      } finally {
        clearFlushTimer();
        pendingOutput = '';
        signal.removeEventListener('abort', onAbort);
      }
    }
    return failures;
  }

  async function headCommit(
    directory: string,
    env: Record<string, string>,
    signal: AbortSignal,
    execute = runGit
  ): Promise<string> {
    signal.throwIfAborted();
    const result = await execute(['rev-parse', 'HEAD'], {
      cwd: directory,
      env,
      inheritEnv: false,
      timeoutMs: LOCAL_GIT_TIMEOUT_MS,
      signal,
    });
    signal.throwIfAborted();
    if (isTimeoutTermination(result)) {
      throw new WrapperBootstrapError({
        code: 'WORKSPACE_SETUP_FAILED',
        subtype: headCommitTimeoutSubtype,
        message: 'Reading the repository commit timed out',
        retryable: true,
      });
    }
    return result.exitCode === 0 ? result.stdout.trim() : '';
  }

  return { validateCloneUrl, runNetworkGit, cloneRepository, runSetupCommands, headCommit };
}
